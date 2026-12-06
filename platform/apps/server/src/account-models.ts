/**
 * 账号模型映射（登记 + 定向探活 + 勾选/取消 + 网关解析）。
 *
 * 用户在账号页勾选「哪些账号为哪个模型服务」。网关上保留原模型名（`pool/<模型>`），
 * Agent2API 里由一个内部路由组承载：组成员 = 勾选的账号（按提供商分组，成员用
 * 提供商自己的模型 id）。网关把原模型名改写成内部映射名再转给引擎；Magpie 没有
 * 引擎侧对象，直接用原模型名。
 *
 * 口径纪律：
 * - 勾选必须先定向推理实测成功，再写引擎映射组，最后用映射名真实转发一次；任一步
 *   失败都回滚引擎并保持登记不变（HTTP 200 + error）。
 * - 取消勾选只动这个账号自己的成员；引擎没改成功就不改登记。
 * - registry 里 enabled=false 是 tombstone（保留 lastProbe），不是删除。
 * - 只动本模块自己建的路由组，别人的配置一律不碰。
 * - store 真实签名是 kvGet/kvSet（不是 getKv/setKv）。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  Agent2ApiError,
  type Agent2ApiRoutingCatalogEntry,
  type Agent2ApiRoutingGroup,
  type EngineModel,
} from "@coding-hub/engines";
import {
  buildCatalog,
  lookupAccount,
  groupIdFor,
  isWorkboardOnlyNote,
  isValidAlias,
  WorkboardModelError,
  type AccountLookup,
  type WorkboardModelAccount,
  type WorkboardModelOption,
  type WorkboardModelService,
} from "./workboard-models.js";
import type { MeshSnapshot } from "./mesh.js";

// ── 契约 ────────────────────────────────────────────────────────────────────

export type AccountModelEngine = "agent2api" | "magpie";

/**
 * registry 里的一条发布记录（enabled=false 是 tombstone，保留 lastProbe）。
 *
 * scope 三种：
 * - `model`（现行方案）：一条记录 = 「这个账号被勾选为该模型服务」。同一模型的
 *   所有勾选账号合成一条映射，网关上保留原模型名。
 * - `account` / `provider`（旧方案遗留）：每个账号一个独立别名。只为继续拒绝
 *   旧名字而保留，不再新建。
 */
export interface Publication {
  id: string;
  engine: AccountModelEngine;
  accountId: string;
  provider: string;
  accountName: string;
  model: string;
  alias: string;
  gatewayModel: string;
  scope: "account" | "provider" | "model";
  enabled: boolean;
  verifiedAt: number | null;
  lastProbe: ProbeResult | null;
}

/** 一次定向探活的结果。 */
export interface ProbeResult {
  ok: boolean;
  status: number | null;
  ms: number;
  checkedAt: number;
  message: string;
  preview?: string;
}

export interface AccountModelState {
  publications: Publication[];
  managedOnly: boolean;
}

/** registry 的存储 key（集成测试用它 seed fixture）。 */
export const ACCOUNT_MODELS_STATE_KEY = "account-models:publications";
export const ACCOUNT_MODELS_SETTINGS_KEY = "account-models:settings";

// ── service 依赖 ────────────────────────────────────────────────────────────

/**
 * 本模块用到的 service 能力（在 workboard 的 service 上多两块：探活与
 * registry 存储）。写成结构化类型，测试用假实现跑全部路径。
 */
export interface AccountModelService extends WorkboardModelService {
  adapters: WorkboardModelService["adapters"] & {
    agent2api: WorkboardModelService["adapters"]["agent2api"] & {
      /** 真实调一次模型（Agent2API `POST /api/models/test`，固定账号；不走引擎限制器）。 */
      testModel(input: {
        provider: string;
        model: string;
        accountId?: string;
        prompt?: string;
      }): Promise<Record<string, unknown>>;
      /** 引擎转发某个模型时真正会看的候选队列（`ordered` 可用 / `blocked` 被拦及原因）。 */
      routingQueue(model: string): Promise<Record<string, unknown>>;
      /** 用发布名真实非流式转发一次：走引擎限制器与路由，是「发布名现在能用」的唯一证据。 */
      forwardCheck(
        model: string,
        prompt: string,
      ): Promise<{ ok: boolean; status: number | null; message: string; preview?: string }>;
    };
    magpie: WorkboardModelService["adapters"]["magpie"] & {
      /** Magpie 网关地址（不含 /v1，chat 端点要拼上）。 */
      gatewayBase: string;
    };
  };
  engineKeys: { magpieWebKey: string };
  store: WorkboardModelService["store"] & {
    kvGet(key: string): string | null;
    kvSet(key: string, value: string): void;
    deleteRoute(id: string): void;
  };
}

/** registry 存储容错读取：测试假 service 没有 kvGet 时按空处理。 */
export type AccountModelStore = Pick<AccountModelService["store"], "kvGet" | "kvSet"> | {
  kvGet?(key: string): string | null;
  kvSet?(key: string, value: string): void;
};

// ── 常量 ────────────────────────────────────────────────────────────────────

/** 探活提示词（中文短问，两个字就够）。 */
const PROBE_PROMPT = "只回复两个字：可用";
/** 探活输出上限与超时。 */
const PROBE_MAX_TOKENS = 1024;
const PROBE_TIMEOUT_MS = 60_000;
/** 写操作串行锁；探活最多 2 个并发。 */
const MAX_PROBE_CONCURRENCY = 2;

// ── 工具 ────────────────────────────────────────────────────────────────────

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function modelSlug(model: string): string {
  return model.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "model";
}

/** 旧方案的别名：`account-<hash>-<modelslug>`（每个账号一个独立名字）。仅供识别遗留记录。 */
export function accountModelAlias(engine: AccountModelEngine, accountId: string, model: string): string {
  const triple = stableHash(`${engine}|${accountId}|${model}`).slice(0, 8);
  return `account-${triple}-${modelSlug(model)}`;
}

/** 现行方案的网关名：保留原模型名（`pool/<模型>` / `magpie/<模型>`）。 */
export function mappingGatewayModel(engine: AccountModelEngine, model: string): string {
  return engine === "agent2api" ? `pool/${model}` : `magpie/${model}`;
}

/**
 * 现行方案在 Agent2API 里的内部映射名（路由组的对外名）。
 *
 * 网关把 `pool/<模型>` 改写成这个名字再转给引擎，引擎按路由组成员（勾选的账号）
 * 选账号。它不能与任何模型、映射或路由重名（引擎会直接拒收），所以用保留前缀
 * `account-map-` 加模型哈希；Magpie 没有引擎侧对象，直接用原模型名。
 */
export function mappingAlias(engine: AccountModelEngine, model: string): string {
  if (engine === "magpie") return model;
  return `account-map-${stableHash(`map|${model.toLowerCase()}`).slice(0, 8)}-${modelSlug(model).slice(0, 40)}`;
}

/** 内部映射名前缀：这些名字只给网关内部改写用，不对外列出、也不接受直接调用。 */
export const INTERNAL_MAPPING_PREFIX = "account-map-";

export function isInternalMappingName(model: string): boolean {
  return model.startsWith(INTERNAL_MAPPING_PREFIX);
}

/** 稳定 publication id。 */
export function publicationIdFor(engine: AccountModelEngine, accountId: string, model: string): string {
  return `acct-${stableHash(`pub|${engine}|${accountId}|${model}`).slice(0, 12)}`;
}

/** FNV-1a 32 位哈希（稳定、不依赖 crypto）。 */
function stableHash(input: string): string {
  let hash = 2166136261;
  for (const char of input) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function parseBody(request: FastifyRequest): Record<string, unknown> {
  const raw = (request as unknown as { rawBody?: Buffer }).rawBody;
  if (!raw || !raw.length) return {};
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function engineError(reply: FastifyReply, error: unknown, status = 502): void {
  const message = error instanceof Error ? error.message : String(error);
  reply.code(status).send({ error: message });
}

/**
 * 是否只是聊天模型。媒体模型（生图/视频/语音）不能走 chat 探活与发布。
 *
 * kind 缺失时按输出模态推导；两者都没有时保守地按聊天处理（引擎目录大多数
 * 条目就是聊天），但只要明确声明了媒体模态就拒绝。
 */
function isChatOnly(model: { kind?: string; outputModalities?: string[]; supportsImageGeneration?: boolean } | undefined): boolean {
  if (model?.supportsImageGeneration === true) return false;
  const kind = str(model?.kind).toLowerCase();
  if (kind && kind !== "chat") return false;
  const outputs = (model?.outputModalities ?? []).map((item) => str(item).toLowerCase());
  if (outputs.some((item) => item === "image" || item === "video" || item === "audio")) return false;
  return true;
}

// ── registry（store kvGet/kvSet） ───────────────────────────────────────────

/**
 * 读 registry。
 *
 * - store 没有 kvGet（测试假实现）：返回空默认，不抛。
 * - 真实 store 解析损坏：fail closed —— 返回空 publications（宁可当没有，
 *   也不能把坏 JSON 当成数据放行），managedOnly 默认 false。
 */
export function readAccountModelState(store: AccountModelStore): AccountModelState {
  const read = (key: string): unknown => {
    if (typeof store.kvGet !== "function") return undefined;
    const raw = store.kvGet(key);
    if (raw == null) return undefined;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  };

  const rawPublications = read(ACCOUNT_MODELS_STATE_KEY);
  const publications: Publication[] = Array.isArray(rawPublications)
    ? rawPublications.filter(isPublicationShape).map(normalizePublication)
    : [];

  // settings 读取要区分「库全新（key 不存在）」与「值坏了」：
  // - key 不存在（全新库）→ 默认 false；
  // - 合法 JSON 且 managedOnly 是 boolean → 按值；
  // - 值非 null 但坏 JSON / 字段不是 boolean → true（fail closed，手工全模型白名单）。
  // 否则写入 managedOnly:false 后重读会永远 true，UI 无法关闭托管模式。
  const rawSettings = typeof store.kvGet === "function" ? store.kvGet(ACCOUNT_MODELS_SETTINGS_KEY) : null;
  let managedOnly = false;
  if (rawSettings != null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawSettings) as unknown;
    } catch {
      parsed = undefined; // 坏 JSON → invalid
    }
    if (parsed && typeof parsed === "object" && (parsed as { managedOnly?: unknown }).managedOnly === true) {
      managedOnly = true;
    } else if (parsed && typeof parsed === "object" && (parsed as { managedOnly?: unknown }).managedOnly === false) {
      managedOnly = false;
    } else {
      managedOnly = true; // 字段非 boolean / 坏 JSON：fail closed
    }
  }

  return { publications, managedOnly };
}

function isPublicationShape(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    (row.engine === "agent2api" || row.engine === "magpie") &&
    typeof row.accountId === "string" &&
    typeof row.model === "string" &&
    typeof row.alias === "string" &&
    // enabled 缺失/非 boolean 的失效记录不丢弃，交给 normalizePublication 按禁用处理。
    true
  );
}

function normalizePublication(row: Record<string, unknown>): Publication {
  // enabled 必须是真 boolean；失效/损坏记录一律按禁用处理（不默认 true）。
  const enabled = row.enabled === true;
  return {
    id: str(row.id),
    engine: row.engine as AccountModelEngine,
    accountId: str(row.accountId),
    provider: str(row.provider),
    accountName: str(row.accountName),
    model: str(row.model),
    alias: str(row.alias),
    gatewayModel: str(row.gatewayModel) || str(row.alias),
    // 没写 scope 的都是旧方案记录（按账号固定）。
    scope: row.scope === "provider" ? "provider" : row.scope === "model" ? "model" : "account",
    enabled,
    verifiedAt: typeof row.verifiedAt === "number" ? row.verifiedAt : null,
    lastProbe: (row.lastProbe as ProbeResult | null) ?? null,
  };
}

/** registry 写回（写操作在串行锁内调用）。 */
function writeRegistry(store: AccountModelStore, publications: Publication[]): void {
  if (typeof store.kvSet !== "function") return;
  store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify(publications));
}

function writeManagedOnly(store: AccountModelStore, managedOnly: boolean): void {
  if (typeof store.kvSet !== "function") return;
  store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly }));
}

function findPublication(state: AccountModelState, engine: AccountModelEngine, accountId: string, model: string): Publication | undefined {
  return state.publications.find(
    (item) =>
      item.engine === engine &&
      item.accountId === accountId &&
      item.model.toLowerCase() === model.toLowerCase(),
  );
}

/** 幂等 upsert：同 engine/account/model 只保留一条（更新或插入）。 */
function upsertPublication(publications: Publication[], pub: Publication): Publication[] {
  const rest = publications.filter(
    (item) =>
      !(item.engine === pub.engine && item.accountId === pub.accountId && item.model.toLowerCase() === pub.model.toLowerCase()),
  );
  return [...rest, pub];
}

// ── 模型级映射（现行方案） ───────────────────────────────────────────────────

/**
 * 现行方案的一条记录：勾选 = enabled。同一模型下所有被勾选的账号各有一条，
 * 网关上合成一个名字（原模型名）。alias 在 Agent2API 里是内部映射名。
 */
function mapPublication(
  account: AccountLookup,
  engine: AccountModelEngine,
  model: string,
  enabled: boolean,
  probe: ProbeResult | null,
  verifiedAt: number | null = enabled ? Date.now() : null,
): Publication {
  return {
    id: publicationIdFor(engine, account.id, model),
    engine,
    accountId: account.id,
    provider: account.provider,
    accountName: account.name,
    model,
    alias: mappingAlias(engine, model),
    gatewayModel: mappingGatewayModel(engine, model),
    scope: "model",
    enabled,
    verifiedAt,
    lastProbe: probe,
  };
}

/** 同一 engine/模型下所有「此刻被勾选」的现行方案记录（取消勾选的 tombstone 不算成员）。 */
export function mappingRows(publications: Publication[], engine: AccountModelEngine, model: string): Publication[] {
  return publications.filter(
    (row) =>
      row.enabled &&
      row.scope === "model" &&
      row.engine === engine &&
      row.model.toLowerCase() === model.toLowerCase(),
  );
}

export type MappingStatus = "mapped" | "withdrawn" | "untouched";

/**
 * - mapped：至少一个账号被勾选，网关上这个名字只由这些账号服务。
 * - withdrawn：发布过又被全部取消勾选（显式撤下），这个名字要拒绝。
 * - untouched：只有失败的尝试记录，从没发布成功过，等同没动过。
 */
export function mappingStatus(rows: Publication[]): { status: MappingStatus; enabled: Publication[] } {
  const enabled = rows.filter((row) => row.enabled);
  if (enabled.length > 0) return { status: "mapped", enabled };
  if (rows.some((row) => row.verifiedAt != null)) return { status: "withdrawn", enabled };
  return { status: "untouched", enabled };
}

/** 把一个模型的所有勾选记录合成一条供网关用的 Publication（enabled = 当前是否在映射里）。 */
function mappingPublication(engine: AccountModelEngine, model: string, rows: Publication[]): Publication {
  const { status, enabled } = mappingStatus(rows);
  const probes = rows
    .map((row) => row.lastProbe)
    .filter((probe): probe is ProbeResult => Boolean(probe))
    .sort((left, right) => right.checkedAt - left.checkedAt);
  return {
    id: `map-${engine}-${model}`.toLowerCase(),
    engine,
    accountId: "",
    provider: [...new Set(enabled.map((row) => row.provider))].join(","),
    accountName: `${enabled.length} 个账号`,
    model,
    alias: mappingAlias(engine, model),
    gatewayModel: mappingGatewayModel(engine, model),
    scope: "model",
    enabled: status === "mapped",
    verifiedAt: null,
    lastProbe: probes[0] ?? null,
  };
}

/**
 * 记一次实测结果。已有同 engine/account/model 的记录就只更新 lastProbe
 * （enabled/verifiedAt 原样保留）；否则新建一条 enabled=false 的记录。
 * 必须在写锁内调用。
 */
function recordProbeResult(
  service: AccountModelService,
  engine: AccountModelEngine,
  account: AccountLookup,
  model: string,
  probe: ProbeResult,
): Publication {
  const state = readAccountModelState(service.store);
  const existing = findPublication(state, engine, account.id, model);
  const pub: Publication = existing
    ? { ...existing, lastProbe: probe }
    : mapPublication(account, engine, model, false, probe, null);
  writeRegistry(service.store, upsertPublication(state.publications, pub));
  return pub;
}

// ── 定向探活 ────────────────────────────────────────────────────────────────

/** 探活并发上限（写路径之外也有效，但写路径串行锁里最多 2 个在途）。 */
class ProbeLimiter {
  private running = 0;
  private queue: Array<() => void> = [];

  async acquire(): Promise<void> {
    if (this.running < MAX_PROBE_CONCURRENCY) {
      this.running += 1;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.running += 1;
  }

  release(): void {
    this.running -= 1;
    const next = this.queue.shift();
    if (next) next();
  }
}

const probeLimiter = new ProbeLimiter();

/** 写操作串行锁：registry 与引擎写入绝不交错。 */
let writeChain: Promise<unknown> = Promise.resolve();
function withWriteLock<T>(job: () => Promise<T>): Promise<T> {
  const run = writeChain.then(job, job);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * 从一次 chat JSON 响应里确认「真的拿到了非空输出」。
 *
 * 只认实际字段：choices[].message.content / data.content / data.response /
 * content —— 哪边有就用哪边；没有任何非空文本字段就是空正文，不能算成功。
 * （Magpie 的 /v1/chat/completions 是标准 chat JSON，必须有实际输出才算成功。）
 */
function extractProbeText(payload: Record<string, unknown>): string {
  const choices = payload.choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue;
      const message = (choice as Record<string, unknown>).message;
      if (message && typeof message === "object") {
        const content = (message as Record<string, unknown>).content;
        if (typeof content === "string" && content.trim()) return content.trim();
      }
      const direct = (choice as Record<string, unknown>).content;
      if (typeof direct === "string" && direct.trim()) return direct.trim();
    }
  }
  const data = payload.data;
  if (data && typeof data === "object") {
    const inner = data as Record<string, unknown>;
    for (const key of ["content", "response", "message", "text", "answer"]) {
      const value = inner[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  for (const key of ["content", "response", "message", "text", "answer"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** 响应分类：credential / egress / upstream / unknown（复用 catalog-sync 的口径）。 */
function classifyStatus(status: number | null, message: string): string {
  const haystack = `${message} ${status ?? ""}`.toLowerCase();
  if (/401|402|403|unauthorized|forbidden|invalid (api )?key|blocked|余额|quota/.test(haystack)) return "credential";
  if (/tunnel error|tcp connect error|dns error|connection refused|proxy|econnrefused|fetch failed|timeout/.test(haystack)) return "egress";
  if (status != null && status >= 500) return "upstream";
  return "unknown";
}

/**
 * 引擎会不会用这个账号转发这个模型。返回 null 表示「没发现拦截」（队列读不到
 * 时也放行，交给后面的真实转发去证明）；否则返回带引擎原因的说明。
 */
async function forwardBlockReason(
  service: AccountModelService,
  accountId: string,
  model: string,
): Promise<string | null> {
  let queue: Record<string, unknown>;
  try {
    queue = await service.adapters.agent2api.routingQueue(model);
  } catch {
    return null;
  }
  // 引擎对不认识的名字会回别的模型的队列（响应里的 model 字段不是请求的
  // 那个）：这种结果不能拿来判断账号是否适用。
  if (str(queue.model) && str(queue.model).toLowerCase() !== model.toLowerCase()) return null;
  const rows = (value: unknown): Array<Record<string, unknown>> =>
    Array.isArray(value)
      ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      : [];
  const hit = (item: Record<string, unknown>): boolean => str(item.id) === accountId;
  const blockedAt = rows(queue.blocked).find(hit);
  if (blockedAt) {
    return `引擎不会用该账号转发此模型：${str(blockedAt.reason) || str(blockedAt.state) || "已被引擎拦下"}`;
  }
  if (!rows(queue.ordered).some(hit)) {
    return "引擎的候选队列里没有该账号，它不适用于这个模型";
  }
  return null;
}

/**
 * Agent2API 定向探活：真实 `POST /api/models/test`。
 *
 * 成功必须同时满足：HTTP 层面 success===true、响应的 account_id 与请求账号
 * 一致（引擎改派别家的成功不算这条账号可用）、且有实际非空输出。
 */
async function probeAgent2Api(
  service: AccountModelService,
  account: AccountLookup,
  model: string,
): Promise<ProbeResult> {
  const started = Date.now();
  // 引擎转发时真正会看的候选队列：账号被限制器/冷却拦下、或根本不在该模型的
  // 队列里时，测试接口照样能成功，发布名却会 503 —— 先给出引擎的原因，不花这次推理。
  const blocked = await forwardBlockReason(service, account.id, model);
  if (blocked) return failProbe(started, null, blocked, "blocked");
  let payload: Record<string, unknown> | null = null;
  let status: number | null = null;
  try {
    const tested = await service.adapters.agent2api.testModel({
      provider: account.provider,
      model,
      accountId: account.id,
      prompt: PROBE_PROMPT,
    });
    payload = tested && typeof tested === "object" ? (tested as Record<string, unknown>) : null;
    status = typeof payload?.status === "number" ? payload.status : null;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failProbe(started, status, detail, classifyStatus(null, detail));
  }

  const success = payload?.success === true;
  const served = str(payload?.account_id);
  const servedElsewhere = served && served !== account.id;
  const rawError = payload?.error;
  const errorText =
    typeof rawError === "string" && rawError.trim()
      ? rawError.trim()
      : rawError && typeof rawError === "object"
        ? JSON.stringify(rawError).slice(0, 300)
        : "";

  if (!success) {
    return failProbe(started, status, errorText || `引擎返回 success=false`, classifyStatus(status, errorText));
  }
  // 严格验收「选中的账号」：必须 account_id 精确等于请求账号。缺失即无法确认
  // 实际承载账号，不能算这条账号的定向成功（CatalogSync 的宽口径服务不了这里的 pin 发布）。
  if (!served) {
    return failProbe(started, status, "引擎没有返回 account_id，无法确认实际承载账号", classifyStatus(status, ""));
  }
  if (served !== account.id) {
    return failProbe(started, status, `引擎把请求改派到了账号 ${served}，不是请求的 ${account.id}`, classifyStatus(status, served));
  }
  if (errorText) {
    return failProbe(started, status, `引擎返回了 error：${errorText}`, classifyStatus(status, errorText));
  }
  // Agent2API 的 /api/models/test 本身就是「实际推理通过」的证明：schema 只有
  // success/account_id/status/error，没有正文字段 —— success===true 且没有
  // error 就是成功，不额外要求输出内容（强加内容字段会把真实成功全判失败）。
  return {
    ok: true,
    status,
    ms: Date.now() - started,
    checkedAt: Date.now(),
    message: served ? `定向推理成功（账号 ${served}）` : "定向推理成功",
    ...(payload ? { preview: extractProbeText(payload) || undefined } : {}),
  };
}

/**
 * Magpie 定向探活：直连 `${gatewayBase}/v1/chat/completions`。
 *
 * Magpie gatewayBase 不带 /v1（`http://127.0.0.1:<port>`），chat 端点要拼上
 * /v1。鉴权与平台网关一致：Magpie 信任 loopback 调用方，gateway 调用**不**带
 * 认证头（带上反而会被当成具名 key 调用）；magpieWebKey 只用于 webBase。
 */
async function probeMagpie(
  service: AccountModelService,
  account: AccountLookup,
  model: string,
): Promise<ProbeResult> {
  const started = Date.now();
  const base = String(service.adapters.magpie.gatewayBase).replace(/\/$/, "");
  const url = `${base}/v1/chat/completions`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: PROBE_PROMPT }],
        max_tokens: PROBE_MAX_TOKENS,
        stream: false,
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const status = response.status;
    let text = "";
    try {
      const payload = (await response.json()) as Record<string, unknown>;
      text = extractProbeText(payload);
    } catch {
      text = "";
    }
    if (!response.ok) {
      return failProbe(started, status, `Magpie 探活失败：HTTP ${status}`, classifyStatus(status, `HTTP ${status}`));
    }
    if (!text) {
      return failProbe(started, status, "响应没有非空输出（HTTP 成功但正文为空，不能算可用）", classifyStatus(status, ""));
    }
    return {
      ok: true,
      status,
      ms: Date.now() - started,
      checkedAt: Date.now(),
      message: "提供商通道定向推理成功（Magpie 账号是密钥池，只能证实提供商通道，不能证明池内每把 key）",
      preview: text.slice(0, 120),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failProbe(started, null, detail, classifyStatus(null, detail));
  }
}

function failProbe(started: number, status: number | null, message: string, category: string): ProbeResult {
  return {
    ok: false,
    status,
    ms: Date.now() - started,
    checkedAt: Date.now(),
    message: `${message}（分类：${category}）`,
  };
}

/** 统一探活入口（并发上限 2）。 */
async function probeModel(
  service: AccountModelService,
  engine: AccountModelEngine,
  account: AccountLookup,
  model: string,
): Promise<ProbeResult> {
  await probeLimiter.acquire();
  try {
    return engine === "magpie"
      ? await probeMagpie(service, account, model)
      : await probeAgent2Api(service, account, model);
  } finally {
    probeLimiter.release();
  }
}

// ── 映射的引擎侧对象（Agent2API 路由组） ────────────────────────────────────

/** 映射组名字里的标记：用来区分「账号页建的映射组」和别人建的组。 */
const MAPPING_GROUP_NAME = "账号映射";

interface MappingRoutingSettings {
  strategy: string;
  sticky: string;
}

const DEFAULT_MAPPING_ROUTING: MappingRoutingSettings = { strategy: "order", sticky: "off" };

/**
 * 提供商自己的模型 id。自定义提供商对外的名字常带前缀（xiaotu-gpt-6.1-terra），
 * 而路由组成员要用提供商自己的 id（gpt-6.1-terra），否则引擎报「提供商中找不到模型」。
 */
function providerModelId(catalog: Agent2ApiRoutingCatalogEntry[], provider: string, publicModel: string): string | null {
  const rows = catalog.filter((entry) => entry.provider === provider && entry.model);
  const want = publicModel.toLowerCase();
  const exact = rows.find((entry) => entry.model.toLowerCase() === want);
  if (exact) return exact.model;
  const namespaced = rows
    .filter((entry) => {
      const own = entry.model.toLowerCase();
      return own.length >= 4 && (want.endsWith(`/${own}`) || want.endsWith(`-${own}`));
    })
    .sort((left, right) => right.model.length - left.model.length)[0];
  return namespaced?.model ?? null;
}

/** 映射组的 order/rotate 与粘性沿用该模型此刻在引擎里的设置，不另起一套。 */
async function mappingRoutingSettings(service: AccountModelService, model: string): Promise<MappingRoutingSettings> {
  try {
    const queue = await service.adapters.agent2api.routingQueue(model);
    if (str(queue.model) && str(queue.model).toLowerCase() !== model.toLowerCase()) return DEFAULT_MAPPING_ROUTING;
    return {
      strategy: str(queue.strategy) || DEFAULT_MAPPING_ROUTING.strategy,
      sticky: str(queue.sticky) || DEFAULT_MAPPING_ROUTING.sticky,
    };
  } catch {
    return DEFAULT_MAPPING_ROUTING;
  }
}

/** 把一个模型的勾选记录变成路由组：每个提供商一个成员，成员的账号白名单就是勾选的账号。 */
function mappingGroup(
  catalog: Agent2ApiRoutingCatalogEntry[],
  model: string,
  rows: Publication[],
  settings: MappingRoutingSettings,
): Agent2ApiRoutingGroup {
  const alias = mappingAlias("agent2api", model);
  const byProvider = new Map<string, { model: string; accounts: Set<string> }>();
  for (const row of rows) {
    const memberModel = providerModelId(catalog, row.provider, model);
    if (!memberModel) {
      throw new WorkboardModelError(
        502,
        `在提供商 ${row.provider} 的目录里找不到「${model}」对应的模型，请刷新路由目录后重试`,
      );
    }
    const slot = byProvider.get(row.provider) ?? { model: memberModel, accounts: new Set<string>() };
    slot.accounts.add(row.accountId);
    byProvider.set(row.provider, slot);
  }
  return {
    id: groupIdFor(alias),
    name: `${MAPPING_GROUP_NAME} ${model}`,
    model: alias,
    description: `账号页映射：「${model}」只由勾选的 ${rows.length} 个账号服务`,
    strategy: settings.strategy,
    sticky: settings.sticky,
    members: [...byProvider.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([provider, slot], index) => ({
        id: `m${index + 1}`,
        provider,
        model: slot.model,
        included: true,
        accounts: [...slot.accounts].sort(),
      })),
  };
}

/** 两个路由组在「哪些账号服务、按什么顺序」上是否一样（描述文字不计）。 */
function sameMembership(left: Agent2ApiRoutingGroup, right: Agent2ApiRoutingGroup): boolean {
  const shape = (group: Agent2ApiRoutingGroup): string =>
    JSON.stringify([
      group.strategy,
      group.sticky,
      group.members.map((member) => [member.provider, member.model, member.included, [...member.accounts].sort()]),
    ]);
  return shape(left) === shape(right);
}

/**
 * 让引擎里该模型的映射组与登记保持一致：有勾选就建/改，没有就删。
 *
 * 只动本模块自己建的组（对外名与名字标记都对得上），别人的配置一律不碰。
 * 乐观锁按引擎实测的语义用：新建带工作区 revision，改/删带该组自己的 revision
 * （带工作区 revision 去改已有组必 409）；409 时强制重读一次再试，仍冲突就如实失败。
 * 每次写入引擎都要重建目录（约 55 秒），所以成员没变就不写。
 */
async function syncMappingGroup(
  service: AccountModelService,
  model: string,
  rows: Publication[],
): Promise<void> {
  const adapter = service.adapters.agent2api;
  const alias = mappingAlias("agent2api", model);
  const groupId = groupIdFor(alias);
  const ours = (group: Agent2ApiRoutingGroup): boolean =>
    group.model === alias && group.name.startsWith(MAPPING_GROUP_NAME);

  let snapshot = await adapter.routingGroups();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = snapshot.groups.find((item) => item.group.id === groupId);
    if (!existing && rows.length === 0) return;
    if (existing && !ours(existing.group)) {
      throw new WorkboardModelError(409, `路由组「${groupId}」已被别的配置占用，未改动引擎`);
    }
    const next =
      rows.length > 0
        ? mappingGroup(snapshot.catalog, model, rows, await mappingRoutingSettings(service, model))
        : null;
    if (existing && next && sameMembership(existing.group, next)) return;
    try {
      await adapter.saveRoutingGroup(groupId, next, existing ? existing.revision : snapshot.newRevision);
      return;
    } catch (error) {
      const stale = error instanceof Agent2ApiError && error.status === 409;
      if (!stale || attempt === 1) throw error;
      snapshot = await adapter.routingGroups({ fresh: true });
    }
  }
}

/**
 * 启动对账：登记里在映射中的模型，引擎里的组要一致；本模块建的、登记里已经
 * 不用的组要删掉。兜住「写到一半中断」留下的不一致。成员没变时不会写引擎。
 * 对账是尽力而为：单个模型失败不影响其余，失败原因交给调用方记日志，下次启动再试。
 */
export async function reconcileMappingGroups(
  service: AccountModelService,
): Promise<{ checked: number; failed: string[] }> {
  return withWriteLock(async () => {
    const state = readAccountModelState(service.store);
    const models = new Map<string, Publication[]>();
    for (const row of state.publications) {
      if (row.scope !== "model" || row.engine !== "agent2api" || !row.enabled) continue;
      models.set(row.model, [...(models.get(row.model) ?? []), row]);
    }
    const failed: string[] = [];
    for (const [model, rows] of models) {
      try {
        await syncMappingGroup(service, model, rows);
      } catch (error) {
        failed.push(`${model}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const adapter = service.adapters.agent2api;
    const expected = new Set([...models.keys()].map((model) => groupIdFor(mappingAlias("agent2api", model))));
    for (const row of (await adapter.routingGroups()).groups) {
      if (!row.group.model.startsWith(INTERNAL_MAPPING_PREFIX)) continue;
      if (!row.group.name.startsWith(MAPPING_GROUP_NAME) || expected.has(row.group.id)) continue;
      const latest = (await adapter.routingGroups()).groups.find((item) => item.group.id === row.group.id);
      if (!latest) continue;
      await adapter.saveRoutingGroup(latest.group.id, null, latest.revision).catch(() => undefined);
    }
    return { checked: models.size, failed };
  });
}

// ── 启用 / 停用 ─────────────────────────────────────────────────────────────

type PublicationResult = { ok: boolean; publication?: Publication; probe?: ProbeResult; error?: string };

/**
 * 启用（把这个账号加入该模型的映射）：先定向探活；Agent2API 再把映射组写进引擎，
 * 然后用内部映射名真实转发一次（走引擎限制器），两步都过才落登记。
 * 任何一步失败都不改登记，只记 lastProbe（HTTP 200 + ok:false + error）。
 */
async function enablePublication(
  service: AccountModelService,
  engine: AccountModelEngine,
  account: AccountLookup,
  model: string,
): Promise<PublicationResult> {
  // 探活在锁外（并发上限 2）；登记读改写与引擎写入都在写锁内。
  const probe = await probeModel(service, engine, account, model);
  if (!probe.ok) {
    return withWriteLock(async () => {
      const pub = recordProbeResult(service, engine, account, model, probe);
      return { ok: false, publication: pub, probe, error: probe.message };
    });
  }

  const alias = mappingAlias(engine, model);
  // 只有 Agent2API 的内部映射名是本模块自己起的，才需要过别名合法性；
  // Magpie 直接用原模型名（如 zcode/GLM-5.3，带斜杠与大写），不能拿来过这套校验。
  if (engine === "agent2api" && !isValidAlias(alias)) {
    return { ok: false, error: `内部映射名「${alias}」不合法，请换一个模型` };
  }

  return withWriteLock(async () => {
    const before = readAccountModelState(service.store).publications;
    const tick = mapPublication(account, engine, model, true, probe);
    let verified = probe;
    if (engine === "agent2api") {
      const started = Date.now();
      try {
        await syncMappingGroup(service, model, mappingRows(upsertPublication(before, tick), engine, model));
      } catch (error) {
        const failure = failProbe(
          started,
          null,
          `引擎侧映射没有写进去，登记未改：${error instanceof Error ? error.message : String(error)}`,
          "engine",
        );
        const pub = recordProbeResult(service, engine, account, model, failure);
        return { ok: false, publication: pub, probe: failure, error: failure.message };
      }
      // 测试接口不走引擎限制器，被限制器拦下的账号也能「探测成功」，映射名却只会 503。
      // 适配器自己不抛；这里兜一层，保证映射组写好之后的任何异常都走回滚分支。
      const check = await service.adapters.agent2api.forwardCheck(alias, PROBE_PROMPT).catch(
        (error: unknown): { ok: false; status: null; message: string } => ({
          ok: false,
          status: null,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      if (!check.ok) {
        // 登记没动过，只需把引擎里的映射组恢复成这次之前的样子。
        await syncMappingGroup(service, model, mappingRows(before, engine, model)).catch(() => undefined);
        service.refreshEngineCatalog();
        const failure = failProbe(started, check.status, check.message, "forward");
        const pub = recordProbeResult(service, engine, account, model, failure);
        return {
          ok: false,
          publication: pub,
          probe: failure,
          error: `账号本身实测可用，但加进映射后用「${mappingGatewayModel(engine, model)}」真实转发未通过，已回滚：${check.message}`,
        };
      }
      const count = mappingRows(upsertPublication(before, tick), engine, model).length;
      verified = {
        ok: true,
        status: check.status,
        ms: Date.now() - started,
        checkedAt: Date.now(),
        message: `真实转发验证通过（「${mappingGatewayModel(engine, model)}」现有 ${count} 个账号，含「${account.name}」）`,
        ...(check.preview ? { preview: check.preview } : {}),
      };
    }
    const pub = { ...tick, lastProbe: verified };
    writeRegistry(service.store, upsertPublication(before, pub));
    service.refreshEngineCatalog();
    return { ok: true, publication: pub, probe: verified };
  });
}

/**
 * 旧方案记录的停用：只删「与自己完全匹配」的那一条引擎配置。
 * - Agent2API：只删 group id = groupIdFor(alias) 且成员精确等于 (provider, model, [accountId]) 的那条组。
 * - Magpie：只删 pattern=alias、engine=magpie、targetModel=model 的那条规则。
 */
async function disableLegacyPublication(
  service: AccountModelService,
  engine: AccountModelEngine,
  account: AccountLookup,
  model: string,
  existing: Publication,
  before: Publication[],
): Promise<PublicationResult> {
  if (engine === "agent2api") {
    const groupId = groupIdFor(existing.alias);
    const ours = (group: Agent2ApiRoutingGroup): boolean => {
      const member = group.members.filter((item) => item.included);
      return (
        member.length === 1 &&
        member[0]?.provider === account.provider &&
        member[0]?.model.toLowerCase() === model.toLowerCase() &&
        member[0]?.accounts.length === 1 &&
        member[0]?.accounts[0] === account.id
      );
    };
    let snapshot = await service.adapters.agent2api.routingGroups();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const row = snapshot.groups.find((item) => item.group.id === groupId);
      if (!row || !ours(row.group)) break;
      try {
        await service.adapters.agent2api.saveRoutingGroup(groupId, null, row.revision);
        break;
      } catch (error) {
        if (!(error instanceof Agent2ApiError && error.status === 409) || attempt === 1) throw error;
        snapshot = await service.adapters.agent2api.routingGroups({ fresh: true });
      }
    }
    if ((await service.adapters.agent2api.routingGroups()).groups.some((item) => item.group.id === groupId)) {
      return { ok: false, error: "路由组删除后读回仍然存在，不报成功" };
    }
  } else {
    const routes = service.store.listRoutes() as unknown as Array<Record<string, unknown> & { id?: string }>;
    const route = routes.find(
      (item) => item.pattern === existing.alias && item.engine === "magpie" && item.targetModel === model,
    );
    if (route && typeof service.store.deleteRoute === "function") {
      if (route.id != null) service.store.deleteRoute(String(route.id));
      if (service.store.listRoutes().some((item) => item.pattern === existing.alias)) {
        return { ok: false, error: "路由规则删除后读回仍然存在，不报成功" };
      }
    }
  }
  const pub = { ...existing, enabled: false };
  writeRegistry(service.store, upsertPublication(before, pub));
  service.refreshEngineCatalog();
  return { ok: true, publication: pub };
}

/**
 * 停用（把这个账号从该模型的映射里拿掉）：Agent2API 同步改引擎里的映射组，
 * 引擎没改成功就不改登记。Magpie 没有引擎侧对象，只改登记。
 */
async function disablePublication(
  service: AccountModelService,
  engine: AccountModelEngine,
  account: AccountLookup,
  model: string,
): Promise<PublicationResult> {
  return withWriteLock(async () => {
    const before = readAccountModelState(service.store).publications;
    const existing = findPublication({ publications: before, managedOnly: false }, engine, account.id, model);
    if (existing && existing.scope !== "model") {
      return disableLegacyPublication(service, engine, account, model, existing, before);
    }
    const pub: Publication = existing
      ? { ...existing, enabled: false }
      : mapPublication(account, engine, model, false, null, null);
    const next = upsertPublication(before, pub);
    if (engine === "agent2api" && existing?.scope === "model") {
      try {
        await syncMappingGroup(service, model, mappingRows(next, engine, model));
      } catch (error) {
        return { ok: false, error: `引擎侧映射没有更新，登记未改：${error instanceof Error ? error.message : String(error)}` };
      }
    }
    writeRegistry(service.store, next);
    service.refreshEngineCatalog();
    return { ok: true, publication: pub };
  });
}

/**
 * 恢复自动：清掉一个模型的全部映射记录（勾选、撤下与失败的留痕），引擎里的
 * 映射组一并删掉。之后网关对这个模型不再限定账号 —— 默认模式回到引擎自己的
 * 调度；托管模式按白名单（没勾选过就不放行）。别的模型的记录不动。
 *
 * 还有账号在映射里时，引擎里的组必须先删成功且读回确认，否则不改登记
 * （与 disableLegacyPublication 同 idiom：save 报成功但引擎实际没删时按
 * false-success 处理，不清登记）。没有账号在映射里（已撤下）时引擎里本就不该
 * 有这个组，删不掉也不挡着恢复自动 —— 万一残留，内部映射名既不列出也不接受
 * 调用，不影响网关；下次启动对账能清掉本模块自己建的残留组，但被别的配置占用
 * 同名的组不在对账范围内，需人工处理。
 */
export async function resetMapping(
  service: AccountModelService,
  engine: AccountModelEngine,
  model: string,
): Promise<{ ok: boolean; removed?: number; error?: string }> {
  return withWriteLock(async () => {
    const before = readAccountModelState(service.store).publications;
    const rows = before.filter(
      (row) => row.scope === "model" && row.engine === engine && row.model.toLowerCase() === model.toLowerCase(),
    );
    if (rows.length === 0) return { ok: true, removed: 0 };
    if (engine === "agent2api") {
      const groupId = groupIdFor(mappingAlias("agent2api", model));
      try {
        await syncMappingGroup(service, model, []);
        // 删除后读回验证：save 报成功但引擎实际没删时不能清登记 —— 否则
        // enabled 行被抹掉而组还活着。
        if (rows.some((row) => row.enabled)) {
          const after = await service.adapters.agent2api.routingGroups();
          if (after.groups.some((item) => item.group.id === groupId)) {
            return { ok: false, error: "引擎侧映射组删除后读回仍然存在，登记未改" };
          }
        }
      } catch (error) {
        if (rows.some((row) => row.enabled)) {
          return {
            ok: false,
            error: `引擎侧映射组没有删掉，登记未改：${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
    }
    writeRegistry(service.store, before.filter((row) => !rows.includes(row)));
    service.refreshEngineCatalog();
    return { ok: true, removed: rows.length };
  });
}

// ── 网关集成 helper（主代理在 app/gateway 里调用） ─────────────────────────

/**
 * 旧方案里仍启用的发布 → EngineModel[]（网关名就是它自己的别名，带原模型的能力）。
 * 现行方案的模型不在这里：它们保留原名，本来就在引擎目录里。
 */
export function publishedAccountModels(
  store: AccountModelStore,
  engineModels: EngineModel[] = [],
): EngineModel[] {
  const state = readAccountModelState(store);
  const byModel = new Map<string, EngineModel>();
  for (const model of engineModels) byModel.set(model.id.toLowerCase(), model);
  return state.publications
    .filter((pub) => pub.enabled && pub.scope !== "model")
    .map((pub) => {
      const original = byModel.get(pub.model.toLowerCase());
      return {
        id: pub.gatewayModel,
        name: pub.alias,
        ownedBy: pub.provider,
        ...(original
          ? {
              kind: original.kind,
              inputModalities: original.inputModalities,
              outputModalities: original.outputModalities,
              supportsReasoning: original.supportsReasoning,
              reasoningLevels: original.reasoningLevels,
              reasoningSource: original.reasoningSource,
              supportsImageGeneration: original.supportsImageGeneration,
            }
          : {}),
      } as EngineModel;
    });
}

export interface MappedAccountModel {
  engine: AccountModelEngine;
  model: string;
  /** `engine|模型`（小写），供目录过滤。 */
  key: string;
  accounts: number;
}

/** 现行方案里至少勾选了一个账号的 (engine, 模型)：这些原名此刻只由勾选的账号服务。 */
export function mappedAccountModels(store: AccountModelStore): MappedAccountModel[] {
  const out: MappedAccountModel[] = [];
  for (const pub of readAccountModelState(store).publications) {
    if (pub.scope !== "model" || !pub.enabled) continue;
    const key = `${pub.engine}|${pub.model.toLowerCase()}`;
    const hit = out.find((item) => item.key === key);
    if (hit) hit.accounts += 1;
    else out.push({ engine: pub.engine, model: pub.model, key, accounts: 1 });
  }
  return out;
}

/**
 * 解析请求的模型名 → Publication。
 *
 * - 现行方案：按网关名（`pool/<模型>`、`magpie/<模型>`）命中；Agent2API 的裸模型名
 *   也认，否则客户端用裸名就能绕开「只由勾选的账号服务」。该模型的所有勾选记录
 *   合成一条，`enabled` = 当前是否在映射里。
 * - 旧方案记录：只认它自己的别名或网关名。
 * - 现行方案里只有失败尝试（从没成功加入过）的记录等同没动过：不解析，网关按原名走。
 */
export function resolveAccountModel(store: AccountModelStore, requestedModel: string): Publication | undefined {
  return resolveFromState(readAccountModelState(store), requestedModel);
}

/** 请求名对应的现行方案映射（同一模型的全部勾选记录）；没有返回 null。 */
function mappingFor(
  state: AccountModelState,
  requestedModel: string,
): { engine: AccountModelEngine; model: string; rows: Publication[] } | null {
  const rows = state.publications.filter((row) => row.scope === "model");
  const byGateway = (row: Publication): boolean => row.gatewayModel === requestedModel;
  const bare = (row: Publication): boolean =>
    row.engine === "agent2api" && row.model.toLowerCase() === requestedModel.toLowerCase();
  const hit = rows.find(byGateway) ?? rows.find(bare);
  if (!hit) return null;
  return { engine: hit.engine, model: hit.model, rows: rows.filter(byGateway(hit) ? byGateway : bare) };
}

function resolveFromState(state: AccountModelState, requestedModel: string): Publication | undefined {
  const legacy = state.publications.find(
    (row) => row.scope !== "model" && (row.alias === requestedModel || row.gatewayModel === requestedModel),
  );
  if (legacy) return legacy;
  const mapping = mappingFor(state, requestedModel);
  if (!mapping || mappingStatus(mapping.rows).status === "untouched") return undefined;
  return mappingPublication(mapping.engine, mapping.model, mapping.rows);
}

/** 引擎目录里的哪些名字是账号页自己建的入口（内部映射名与旧方案的账号别名）。 */
export function isAccountModelInternalId(engineModelId: string): boolean {
  return engineModelId.startsWith(INTERNAL_MAPPING_PREFIX) || /^account-[0-9a-f]{8}-/.test(engineModelId);
}

/**
 * 访问校验（managedOnly 模式与默认模式都生效）。
 *
 * - 在映射里的名字放行；**撤下**（发布过又被全部取消勾选）的名字无论模式都拒绝
 *   （默认模式下也不能把请求发回全量池）。
 * - 只有失败尝试、从没成功加入过的名字等同没动过：默认模式放行，交给引擎；
 *   托管模式按白名单规则（没勾选过就不放行）。
 * - 旧方案的禁用入口始终拒绝。
 * - 内部映射名不接受直接调用：客户端应该用原模型名。
 * - 没命中：managedOnly=false 放行（回退到引擎池）；managedOnly=true 拒绝，
 *   且 `account-` 保留名也拒绝（防回退）。
 * - **例外（护栏）**：managedOnly=true 但一条启用发布都没有时，放行回退引擎池。
 *   「开启托管 + 零发布」会让所有 pool/* 一起 403（2026-12-05 实测踩过），
 *   那是一次全站锁死，不是用户想要的「只放行我勾选的那些」。
 *   一旦发布过任意模型，本条例外失效，恢复严格白名单语义。
 */
export function accountModelAccessError(store: AccountModelStore, model: string): string | null {
  const state = readAccountModelState(store);
  const mapping = mappingFor(state, model);
  if (mapping) {
    const { status } = mappingStatus(mapping.rows);
    if (status === "mapped") return null;
    if (status === "withdrawn") {
      return `模型「${model}」的账号映射已撤下（在账号页重新勾选账号才会恢复）`;
    }
  } else {
    const legacy = state.publications.find(
      (row) => row.scope !== "model" && (row.alias === model || row.gatewayModel === model),
    );
    if (legacy) {
      return legacy.enabled ? null : `模型「${model}」对应的账号模型入口已禁用`;
    }
  }
  const bare = model.replace(/^pool\//, "");
  if (isAccountModelInternalId(bare)) {
    return `「${model}」是网关内部映射名，请直接使用原模型名`;
  }
  if (state.managedOnly) {
    if (model.startsWith("account-")) {
      return `模型「${model}」是账号模型保留名，但没有对应已登记的发布（managedOnly 模式下不放行回退）`;
    }
    if (!state.publications.some((item) => item.enabled)) {
      // 护栏：没有任何启用发布 → 托管名单等于空集，不放行就等于锁死全站。
      return null;
    }
    return `模型「${model}」不在账号模型白名单内（managedOnly 模式）`;
  }
  return null;
}

// ── 账号的模型清单：对外 id 与提供商自己的 id ────────────────────────────────

export interface AccountModelOption extends WorkboardModelOption {
  /** 网关上的引擎模型 id（映射按它登记）。 */
  id: string;
  /** 提供商自己的模型 id；与对外 id 不同时（带前缀的自定义提供商）界面会标出来。 */
  ownModel?: string;
}

/**
 * 引擎对外模型 id 的索引：`提供商|提供商自己的模型 id` → 对外 id。
 *
 * 路由目录按提供商给出的是提供商自己的 id（xiaotu 的 gpt-6.1-terra），而网关上的
 * 名字是引擎对外的 id（xiaotu-gpt-6.1-terra）。带前缀的对外名只认本提供商自己的，
 * 并且最长的那个「自己的 id」优先（terra 与 gpt-6.1-terra 同时存在时各归各的）。
 */
export function publicModelIndex(
  publicModels: EngineModel[],
  catalog: Agent2ApiRoutingCatalogEntry[],
): Map<string, string> {
  const index = new Map<string, string>();
  const ownByProvider = new Map<string, Set<string>>();
  for (const entry of catalog) {
    if (!entry.provider || !entry.model) continue;
    const own = ownByProvider.get(entry.provider) ?? new Set<string>();
    own.add(entry.model.toLowerCase());
    ownByProvider.set(entry.provider, own);
  }
  const key = (provider: string, own: string): string => `${provider}|${own}`;
  for (const [provider, ownIds] of ownByProvider) {
    const namespaced = publicModels.filter(
      (model) => (model.ownedBy ?? "") === provider && !ownIds.has(model.id.toLowerCase()),
    );
    for (const model of namespaced) {
      const id = model.id.toLowerCase();
      let best: string | null = null;
      for (const own of ownIds) {
        if (own.length > (best?.length ?? 0) && (id.endsWith(`-${own}`) || id.endsWith(`/${own}`))) best = own;
      }
      if (best) index.set(key(provider, best), model.id);
    }
    for (const own of ownIds) {
      if (index.has(key(provider, own))) continue;
      // 不带前缀的提供商：对外名就是自己的 id（多家提供商可以共用同一个名字）。
      const direct = publicModels.find((model) => model.id.toLowerCase() === own);
      if (direct) index.set(key(provider, own), direct.id);
    }
  }
  return index;
}

// 按 service 实例缓存（测试里每个假实现各有一份目录，不能共用）。
const optionIndexCache = new WeakMap<AccountModelService, { at: number; value: Map<string, string> }>();
const OPTION_INDEX_TTL_MS = 60_000;

async function publicIdIndexOf(service: AccountModelService): Promise<Map<string, string>> {
  const cached = optionIndexCache.get(service);
  if (cached && Date.now() - cached.at < OPTION_INDEX_TTL_MS) return cached.value;
  const [groups, publicModels] = await Promise.all([
    service.adapters.agent2api.routingGroups(),
    service.adapters.agent2api.models(),
  ]);
  const value = publicModelIndex(publicModels, groups.catalog);
  optionIndexCache.set(service, { at: Date.now(), value });
  return value;
}

/**
 * 一个账号能映射的模型：只列引擎对外暴露了的（没有对外名字的模型上不了网关）。
 * Magpie 的对外名就是模型 id 本身。
 */
async function accountModelOptions(
  service: AccountModelService,
  engine: AccountModelEngine,
  account: AccountLookup,
): Promise<AccountModelOption[]> {
  if (engine === "magpie") {
    const models = await service.adapters.magpie.models().catch((error: Error) => {
      throw new WorkboardModelError(502, `读不到 Magpie 的模型目录，无法确认模型归属：${error.message}`);
    });
    return models
      .filter((item) => item.ownedBy === account.provider || item.id.startsWith(`${account.provider}/`))
      .map((item) => ({ id: item.id, name: item.name, available: true }));
  }
  const groups = await service.adapters.agent2api.routingGroups().catch((error: Error) => {
    throw new WorkboardModelError(502, `读不到 Agent2API 的路由组目录，无法确认模型归属：${error.message}`);
  });
  const index = await publicIdIndexOf(service);
  const options: AccountModelOption[] = [];
  for (const entry of groups.catalog) {
    if (entry.provider !== account.provider || !entry.model) continue;
    const publicModel = index.get(`${entry.provider}|${entry.model.toLowerCase()}`);
    if (!publicModel) continue;
    options.push({ id: publicModel, name: entry.name, available: true, ownModel: entry.model });
  }
  // 同一个对外名只列一次（目录里大小写不同的重复行）。
  const seen = new Set<string>();
  return options.filter((option) => {
    const key = option.id.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type ResolvedTarget =
  | { error: string; status: number }
  | {
      error?: never;
      engine: AccountModelEngine;
      account: AccountLookup;
      /** 网关上的引擎模型 id：登记、探活、队列预检都用它。 */
      publicModel: string;
      engineModel: EngineModel | null;
    };

/** test 与 publication 两条路由共用的入参解析：账号 → 模型 → 对外 id / 提供商自己的 id。 */
async function resolveTarget(
  service: AccountModelService,
  body: Record<string, unknown>,
): Promise<ResolvedTarget> {
  const engine = str(body.engine);
  const accountId = str(body.accountId).trim();
  const model = str(body.model).trim();
  if (engine !== "agent2api" && engine !== "magpie") {
    return { error: "engine must be agent2api or magpie", status: 400 };
  }
  if (!accountId || !model) {
    return { error: "accountId and model are required", status: 400 };
  }
  const account = await lookupAccount(service, engine, accountId);
  if (!account) {
    return { error: `未知账号：${accountId}`, status: 404 };
  }
  const options = await accountModelOptions(service, engine, account);
  const option = options.find((item) => item.id.toLowerCase() === model.toLowerCase());
  if (!option) {
    return {
      error: options.length === 0
        ? `账号「${account.name}」的提供商没有引擎对外列出的模型，无法映射`
        : `模型 ${model} 不属于该账号的提供商（或引擎没有对外列出它）`,
      status: 400,
    };
  }
  const engineModel = await engineModelOf(service, engine, option.id);
  return {
    engine,
    account,
    publicModel: option.id,
    engineModel,
  };
}

// ── 路由 ────────────────────────────────────────────────────────────────────

export function registerAccountModelRoutes(app: FastifyInstance, service: AccountModelService): void {
  app.get("/api/account-models", async (_request, reply) => {
    try {
      const facts = await buildCatalog(service);
      // 没有对外名字的模型按 (提供商, 模型) 去重后只报一次，不按账号重复累加。
      const unmapped = new Set<string>();
      const accounts: Array<WorkboardModelAccount & { models: AccountModelOption[] }> = [];
      for (const account of facts.accounts) {
        if (account.engine !== "agent2api") {
          accounts.push({ ...account, models: account.models.map((option) => ({ ...option })) });
          continue;
        }
        const lookup = await lookupAccount(service, "agent2api", account.id).catch(() => null);
        // 账号可能刚被删：保留原有清单，不至于整页报错。
        if (!lookup) {
          accounts.push({ ...account, models: account.models.map((option) => ({ ...option })) });
          continue;
        }
        const listed = await accountModelOptions(service, "agent2api", lookup);
        const shown = new Set(listed.map((option) => option.ownModel?.toLowerCase() ?? option.id.toLowerCase()));
        for (const option of account.models) {
          if (!shown.has(option.id.toLowerCase())) unmapped.add(`${lookup.provider}|${option.id.toLowerCase()}`);
        }
        accounts.push({ ...account, models: listed });
      }
      const notes = facts.notes.filter((note) => !isWorkboardOnlyNote(note));
      if (unmapped.size > 0) {
        notes.push(`有 ${unmapped.size} 个模型引擎没有对外列出名字（上不了网关），未显示在清单里。`);
      }
      const state = readAccountModelState(service.store);
      // notes are the catalog's own degradations (e.g. the engine's routing
      // catalog still loading); the page shows them instead of hiding them.
      return {
        catalog: { generatedAt: Date.now(), accounts, notes },
        publications: state.publications,
        managedOnly: state.managedOnly,
        notes,
      };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/account-models/test", async (request, reply) => {
    try {
      const target = await resolveTarget(service, parseBody(request));
      if ("status" in target) return reply.code(target.status).send({ error: target.error });
      if (!target.account.enabled) {
        return reply.code(400).send({ error: `账号「${target.account.name}」已停用，先启用再探活` });
      }
      if (!target.engineModel) {
        return reply.code(400).send({ error: "读不到引擎模型目录，无法确认该模型是否支持聊天探活" });
      }
      if (!isChatOnly(target.engineModel)) {
        return reply
          .code(400)
          .send({ error: `模型 ${target.publicModel} 不是聊天模型（媒体类模型不支持账号模型探活与映射）` });
      }

      const probe = await probeModel(service, target.engine, target.account, target.publicModel);
      // test 只记录 lastProbe，**绝不改变勾选状态**：单点测试成功不等于加入映射。
      // registry 读改写放写锁内，与 enable/disable 的并发写不交错。
      return await withWriteLock(async () => {
        recordProbeResult(service, target.engine, target.account, target.publicModel, probe);
        return probe;
      });
    } catch (error) {
      if (error instanceof WorkboardModelError) {
        return reply.code(error.status).send({ error: error.message });
      }
      return engineError(reply, error);
    }
  });

  app.put("/api/account-models/publication", async (request, reply) => {
    try {
      const body = parseBody(request);
      const enabled = body.enabled === true;
      const target = await resolveTarget(service, body);
      if ("status" in target) return reply.code(target.status).send({ error: target.error });
      // 移出映射（enabled:false）允许账号已停用；只有加入时才要求账号可用。
      if (enabled && !target.account.enabled) {
        return reply.code(400).send({ error: `账号「${target.account.name}」已停用，先启用再加入映射` });
      }
      if (!target.engineModel) {
        return reply.code(400).send({ error: "读不到引擎模型目录，无法确认该模型是否支持聊天" });
      }
      if (!isChatOnly(target.engineModel)) {
        return reply
          .code(400)
          .send({ error: `模型 ${target.publicModel} 不是聊天模型（媒体类模型不支持账号模型映射）` });
      }

      const result = enabled
        ? await enablePublication(service, target.engine, target.account, target.publicModel)
        : await disablePublication(service, target.engine, target.account, target.publicModel);
      // 失败也是 HTTP 200 + error（失败不改登记；如实报原因）。
      return result;
    } catch (error) {
      if (error instanceof WorkboardModelError) {
        return reply.code(error.status).send({ error: error.message });
      }
      return engineError(reply, error);
    }
  });

  app.post("/api/account-models/mapping/reset", async (request, reply) => {
    try {
      const body = parseBody(request);
      const engine = str(body.engine);
      const model = str(body.model).trim();
      if (engine !== "agent2api" && engine !== "magpie") {
        return reply.code(400).send({ error: "engine must be agent2api or magpie" });
      }
      if (!model) return reply.code(400).send({ error: "model is required" });
      // 恢复自动 = 清理已有 scope:model 登记：模型仍在当前引擎目录里，或登记里仍有
      // 对应记录（模型已从目录消失但登记还在，registry-only）都允许清理；两者都没有
      // → 拒绝，免得写错名字「恢复」了个不存在的模型。
      const known = await engineModelOf(service, engine, model);
      if (known) return await resetMapping(service, engine, known.id);
      const state = readAccountModelState(service.store);
      const hasRows = state.publications.some(
        (row) => row.scope === "model" && row.engine === engine && row.model.toLowerCase() === model.toLowerCase(),
      );
      if (!hasRows) {
        return reply.code(400).send({ error: `引擎目录里没有模型 ${model}，也没有对应的映射登记` });
      }
      return await resetMapping(service, engine, model);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.put("/api/account-models/settings", async (request, reply) => {
    const body = parseBody(request);
    const managedOnly = body.managedOnly === true;
    if (typeof body.managedOnly !== "boolean") {
      return reply.code(400).send({ error: "managedOnly (boolean) is required" });
    }
    await withWriteLock(async () => {
      writeManagedOnly(service.store, managedOnly);
    });
    return { ok: true, managedOnly };
  });
}

/** 引擎对外目录里该模型的条目（用来判聊天/媒体）。读不到返回 null（调用方 fail closed）。 */
async function engineModelOf(
  service: AccountModelService,
  engine: AccountModelEngine,
  model: string,
): Promise<EngineModel | null> {
  try {
    const models =
      engine === "magpie"
        ? await service.adapters.magpie.models()
        : await service.adapters.agent2api.models();
    const hit =
      models.find((item) => item.id === model) ??
      models.find((item) => item.id.toLowerCase() === model.toLowerCase());
    return hit ?? null;
  } catch {
    return null;
  }
}
