/**
 * 工作看板的「手动账号模型」后端。
 *
 * 目标：管理员在看板上点名「某个账号的某个模型」，把它做成一个**新的对外模型名**
 * （别名），请求只走这一个账号，不动任何已有模型映射或 profile。
 *
 * 两个引擎的能力不同，这里分开处理：
 * - **Agent2API**：账号是真实账号，可以精确固定。引擎的路由组（routing group）
 *   就是一个独立对外模型名 + 成员账号白名单，本模块用
 *   `GET/PUT /api/routing/groups` 建组，组的 `model` 就是新别名，
 *   `members[].accounts` 就是「只准这个账号服务」的白名单。
 *   写入带乐观锁（revision=sha256），引擎在别人改过配置时回 409 —— 绝不覆盖。
 * - **Magpie**：账号是**提供商的密钥池**（多把 key 轮换），没有单账号粒度，
 *   物理上无法 pin 到某一把 key。所以 Magpie 侧只能做**提供商级**入口：
 *   用平台的精确路由规则 `alias → magpie/<真实模型>`，并如实说明
 *   `/gw/v1/models` 仍只列引擎目录里的模型名（网关目录是引擎目录的合并视图，
 *   不由本模块改写）。
 *
 * 口径纪律：
 * - 只列**真的知道**该账号/提供商支持的模型；可用性没被证实的，`reason` 写清楚，
 *   `available` 记 false —— 不假装能用。
 * - 不发推理请求、不批量探活（那会烧额度）；调度网（mesh）已有的事实直接用。
 * - 不输出任何密钥：账号只暴露 id/提供商/名字/启用状态。
 *
 * 原子性边界：
 * - Agent2API 的路由组是引擎配置里的**一个字段**（`routingProfiles.groups`），
 *   引擎侧一次落盘就是一次提交：被拒（400/409）时配置一个字都不会变。
 * - 本模块的写只有「建一个新组」这一种，没有「改已有组」；同别名重复提交是幂等的。
 * - 写完立刻读回：组读不回来就**不报成功**；若组确实被写进了引擎但读回异常，
 *   尽力只回滚本次新建的那一个组（带新的 revision），绝不删除既有配置。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type {
  Agent2ApiModelMapping,
  Agent2ApiRoutingCatalogEntry,
  Agent2ApiRoutingGroup,
  Agent2ApiRoutingGroupsSnapshot,
  EngineAccountSummary,
  EngineModel,
} from "@coding-hub/engines";
import { Agent2ApiError } from "@coding-hub/engines";
import type { MeshSnapshot } from "./mesh.js";
import { rawBody } from "./gateway.js";

// ── 契约 ────────────────────────────────────────────────────────────────────

/** 引擎口径。 */
export type WorkboardModelEngine = "agent2api" | "magpie";

/** 入口的作用范围：单账号（真正 pin 住）还是提供商级。 */
export type WorkboardModelScope = "account" | "provider";

/** 目录里的一个模型选项。 */
export interface WorkboardModelOption {
  id: string;
  name?: string;
  /** 真的确认该账号/提供商能服务它吗？ */
  available: boolean;
  /** 没确认时说明原因；确认了也可能有补充说明。 */
  reason?: string;
}

/** 目录里的一个账号（Agent2API 账号 / Magpie 提供商密钥池）。 */
export interface WorkboardModelAccount {
  id: string;
  engine: WorkboardModelEngine;
  provider: string;
  name: string;
  enabled: boolean;
  scope: WorkboardModelScope;
  models: WorkboardModelOption[];
}

/** `GET /api/workboard/catalog` 的返回体。 */
export interface WorkboardModelCatalog {
  generatedAt: number;
  accounts: WorkboardModelAccount[];
  notes: string[];
}

/** `POST /api/workboard/gateway-models` 的请求体。 */
export interface WorkboardGatewayModelRequest {
  engine: WorkboardModelEngine;
  accountId: string;
  model: string;
  alias: string;
}

/** `POST /api/workboard/gateway-models` 的返回体。 */
export interface WorkboardGatewayModelResult {
  ok: true;
  /** 客户端在 /gw 上应当使用的模型名。 */
  gatewayModel: string;
  engine: WorkboardModelEngine;
  accountId: string;
  model: string;
  scope: WorkboardModelScope;
  /** 本次是否真的新建了（false = 已存在且完全一致，幂等）。 */
  created: boolean;
  message: string;
  notes: string[];
}

// ── service 依赖（结构化类型，便于用假实现做测试）────────────────────────────

/** 平台路由规则（只读用到 pattern/engine/targetModel）。 */
export interface WorkboardRouteRecord {
  pattern: string;
  engine: string;
  targetModel: string | null;
  priority: number;
  enabled: boolean;
}

/**
 * 本模块用到的 service 能力。
 *
 * 写成结构化类型而不是直接依赖 `PlatformService`，是为了让测试用假适配器
 * 跑完全部路径，而不必真的起引擎。
 */
export interface WorkboardModelService {
  adapters: {
    agent2api: {
      accountRecords(): Promise<Record<string, unknown>[]>;
      models(): Promise<EngineModel[]>;
      modelMappings(): Promise<Agent2ApiModelMapping[]>;
      /**
       * `waitMs` bounds the wait when the adapter has no cached snapshot yet;
       * `fresh` re-reads the engine instead of answering from cache.
       */
      routingGroups(options?: { waitMs?: number; fresh?: boolean }): Promise<Agent2ApiRoutingGroupsSnapshot>;
      saveRoutingGroup(
        id: string,
        group: Agent2ApiRoutingGroup | null,
        revision: string,
      ): Promise<Agent2ApiRoutingGroupsSnapshot>;
    };
    magpie: {
      accounts(): Promise<EngineAccountSummary[]>;
      models(): Promise<EngineModel[]>;
    };
  };
  mesh: { snapshot(force?: boolean): Promise<MeshSnapshot> };
  store: {
    listRoutes(): WorkboardRouteRecord[];
    upsertRoute(input: {
      pattern: string;
      engine: string;
      targetModel: string | null;
      priority: number;
      enabled: boolean;
    }): unknown;
  };
  refreshEngineCatalog(): void;
  mergedModels(): Promise<EngineModel[]>;
}

// ── 常量 ────────────────────────────────────────────────────────────────────

/** 单个账号最多列多少个模型（目录可能上千，截断时写 notes）。 */
const MAX_MODELS_PER_ACCOUNT = 300;
/** 目录缓存时长：引擎目录变化很慢，但账号启停要能较快看到。 */
const CATALOG_TTL_MS = 30_000;
/** Magpie 账号在目录里的 id 前缀（避免与 Agent2API 账号 id 撞名）。 */
const MAGPIE_ACCOUNT_PREFIX = "magpie:";
/** Magpie 精确路由规则的优先级：必须压过任何通配规则。 */
const MAGPIE_ROUTE_PRIORITY = 100_000;
/** 保留命名空间：这些前缀/名字属于网关与引擎，不给用户当别名。 */
const RESERVED_ALIASES = new Set(["default", "models", "auto", "group", "magpie", "pool", "gw"]);
const RESERVED_ALIAS_PREFIXES = ["pool/", "magpie/", "group/", "auto/", "gw/", "v1/"];

// ── 工具 ────────────────────────────────────────────────────────────────────

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 网关做跨引擎查找时用的归一化键：只保留小写字母数字。
 * `glm-5`、`GLM_5`、`glm5` 是同一个键 —— 别名撞上任何一个都会抢走流量。
 */
export function modelKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** 别名语法：小写字母数字 + `-` `_` `.`，不允许路径分隔符与控制字符。 */
export function isValidAlias(alias: string): boolean {
  if (!alias || alias.length > 128) return false;
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(alias)) return false;
  if (alias.includes("..")) return false;
  if (RESERVED_ALIASES.has(alias)) return false;
  return !RESERVED_ALIAS_PREFIXES.some((prefix) => alias.startsWith(prefix));
}

/** 组/成员标识：引擎只认字母数字与 `-_ .`。 */
function isIdentifier(value: string): boolean {
  return Boolean(value) && value.length <= 128 && /^[A-Za-z0-9._-]+$/.test(value);
}

/** 稳定的组 id：同一个别名永远映射到同一个组，重复提交才是幂等的。 */
export function groupIdFor(alias: string): string {
  let hash = 2166136261;
  for (const char of alias) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `wb-${hash.toString(16).padStart(8, "0")}`;
}

function memberIdFor(alias: string): string {
  return `${groupIdFor(alias)}-m`;
}

function parseBody(request: FastifyRequest): Record<string, unknown> {
  const raw = rawBody(request);
  if (!raw.length) return {};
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

// ── 目录 ────────────────────────────────────────────────────────────────────

/** 引擎不可用时的空目录（仍返回合法结构，前端不用特判 null）。 */
function emptyCatalog(notes: string[]): WorkboardModelCatalog {
  return { generatedAt: Date.now(), accounts: [], notes };
}

/**
 * 调度网快照的「不等冷算」读法：引擎每个模型要答一次候选队列（120 个模型约
 * 30 秒）。有任何一份算好的快照就直接用它，刷新在后台继续；一份都没有的
 * 读者才等，且最多等 `waitMs`。
 */
async function meshWithin(service: WorkboardModelService, waitMs: number): Promise<MeshSnapshot | null> {
  const stale = (service.mesh as { stale?: () => MeshSnapshot | null }).stale?.bind(service.mesh);
  const pending = service.mesh.snapshot().catch(() => null);
  const cached = stale?.() ?? null;
  if (cached) return cached;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 调度网给出的「这个账号服务过这些模型」。
 *
 * 调度网只覆盖客户端最近在调的若干模型（其余被截断），所以它是**正证据**，
 * 不是全集：有命中说明该账号确实能服务，没命中不代表不能。
 */
function meshModelsByAccount(mesh: MeshSnapshot | null): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!mesh) return out;
  for (const row of mesh.models ?? []) {
    const model = str(row.model);
    if (!model) continue;
    for (const cell of row.accounts ?? []) {
      const id = str(cell.accountId);
      if (!id) continue;
      const set = out.get(id) ?? new Set<string>();
      set.add(model);
      out.set(id, set);
    }
  }
  return out;
}

interface CatalogFacts {
  accounts: WorkboardModelAccount[];
  notes: string[];
}

/** 工作看板「建入口」流程专有的提示：Magpie 只能按提供商建路由规则。 */
export const MAGPIE_PROVIDER_SCOPE_NOTE =
  "Magpie 侧账号是提供商密钥池，新建入口只能按提供商级生效（scope=provider），无法固定单把 key。";

/**
 * 只对工作看板「建入口」成立的提示：账号模型映射页不截断清单（分页显示），
 * Magpie 的模型本来也只属于一个提供商，这两条在那边不成立。
 */
export function isWorkboardOnlyNote(note: string): boolean {
  return note === MAGPIE_PROVIDER_SCOPE_NOTE || /^账号「.*」的模型清单超过 d+ 条，已截断。$/.test(note);
}

/**
 * 组装目录。
 *
 * 三个来源各司其职：
 * - 账号身份与启用状态：引擎自己的账号表（权威）。
 * - 某提供商有哪些模型：Agent2API 的路由组目录（provider 级完整清单，
 *   引擎建组时也按它校验）；Magpie 的 `/v1/models`。
 * - 某账号能不能服务某个模型：调度网的候选队列（可能有截断）。
 */
export async function buildCatalog(service: WorkboardModelService): Promise<CatalogFacts> {
  const notes: string[] = [];
  // 目录读取**可以降级**（少列几个模型只是少几个选项），但每一处降级都要
  // 在 notes 里说明，绝不让「读不到」看起来像「本来就没有」。
  const degrade = async <T>(label: string, load: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await load();
    } catch {
      notes.push(`${label}读取失败，相关内容可能缺失。`);
      return fallback;
    }
  };

  const [rawAccounts, groupsResult, magpieAccounts, magpieModels, mesh] = await Promise.all([
    degrade("Agent2API 的账号列表", () => service.adapters.agent2api.accountRecords(), [] as Record<string, unknown>[]),
    // The engine needs about a minute to rebuild this catalog (the adapter
    // caches it); a page answers from the cache and never waits for it.
    service.adapters.agent2api
      .routingGroups({ waitMs: 3_000 })
      .then((value): { ok: true; value: Agent2ApiRoutingGroupsSnapshot } => ({ ok: true, value }))
      .catch((error: unknown): { ok: false; error: unknown } => ({ ok: false, error })),
    degrade("Magpie 的提供商列表", () => service.adapters.magpie.accounts(), [] as EngineAccountSummary[]),
    degrade("Magpie 的模型目录", () => service.adapters.magpie.models(), [] as EngineModel[]),
    degrade("调度网", () => meshWithin(service, 3_000), null),
  ]);

  if (!groupsResult.ok) {
    notes.push(
      groupsResult.error instanceof Agent2ApiError && groupsResult.error.status === 504
        ? "Agent2API 的路由目录仍在加载（引擎约需 1 分钟），账号的模型清单暂不完整，稍后刷新。"
        : "读不到 Agent2API 的路由组目录，账号的模型清单可能不完整。",
    );
  }
  const groups = groupsResult.ok ? groupsResult.value : null;
  if (mesh === null) notes.push("读不到调度网，账号与模型的对应关系只能按提供商目录给出。");

  const meshModels = meshModelsByAccount(mesh);

  // ── Agent2API 账号 ──
  const providerCatalog = new Map<string, Agent2ApiRoutingCatalogEntry[]>();
  for (const entry of groups?.catalog ?? []) {
    const list = providerCatalog.get(entry.provider) ?? [];
    list.push(entry);
    providerCatalog.set(entry.provider, list);
  }

  const accounts: WorkboardModelAccount[] = [];
  for (const raw of rawAccounts) {
    const id = str(raw.id) || str(raw.accountId);
    if (!id) continue;
    const provider = str(raw.provider) || "unknown";
    const name = str(raw.displayName) || str(raw.name) || str(raw.nickname) || id;
    const enabled = raw.enabled !== false;
    const known = meshModels.get(id) ?? new Set<string>();

    const options: WorkboardModelOption[] = [];
    let truncated = false;
    for (const entry of providerCatalog.get(provider) ?? []) {
      if (options.length >= MAX_MODELS_PER_ACCOUNT) {
        truncated = true;
        break;
      }
      const confirmed = known.has(entry.model);
      options.push({
        id: entry.model,
        name: entry.name,
        available: confirmed,
        reason: confirmed
          ? undefined
          : "提供商目录里有这个模型，但调度网尚未确认该账号能服务它（未做探活）",
      });
    }
    // 调度网知道的、但提供商目录里没有的（目录被截断过）：仍是正证据。
    for (const model of known) {
      if (options.length >= MAX_MODELS_PER_ACCOUNT) {
        truncated = true;
        break;
      }
      if (options.some((option) => option.id === model)) continue;
      options.push({ id: model, available: true });
    }
    if (truncated) {
      notes.push(`账号「${name}」的模型清单超过 ${MAX_MODELS_PER_ACCOUNT} 条，已截断。`);
    }
    accounts.push({ id, engine: "agent2api", provider, name, enabled, scope: "account", models: options });
  }

  // ── Magpie 账号（提供商密钥池）──
  const magpieByProvider = new Map<string, EngineModel[]>();
  for (const model of magpieModels) {
    const owner = model.ownedBy ?? "";
    const list = magpieByProvider.get(owner) ?? [];
    list.push(model);
    magpieByProvider.set(owner, list);
  }
  for (const provider of magpieAccounts) {
    const id = `${MAGPIE_ACCOUNT_PREFIX}${provider.engineId}`;
    const owned = magpieByProvider.get(provider.engineId) ?? [];
    const options = owned.slice(0, MAX_MODELS_PER_ACCOUNT).map((model) => ({
      id: model.id,
      name: model.name,
      available: true,
      reason: "Magpie 账号是提供商密钥池（多把 key 轮换），只能按提供商级生效，无法固定到单把 key",
    }));
    accounts.push({
      id,
      engine: "magpie",
      provider: provider.engineId,
      name: provider.name,
      enabled: provider.enabled !== false,
      scope: "provider",
      models: options,
    });
  }
  if (accounts.some((account) => account.engine === "magpie")) {
    notes.push(MAGPIE_PROVIDER_SCOPE_NOTE);
  }

  return { accounts, notes };
}

/** 目录缓存 + 并发去重：同一时刻只算一次，别把引擎打爆。 */
class CatalogCache {
  private cached: { at: number; value: WorkboardModelCatalog } | null = null;
  private inflight: Promise<WorkboardModelCatalog> | null = null;

  async get(service: WorkboardModelService, refresh = false): Promise<WorkboardModelCatalog> {
    if (refresh) {
      // 等待旧读取结束后丢弃缓存，避免旧在途快照覆盖账号变更后的目录。
      if (this.inflight) await this.inflight;
      this.cached = null;
    }
    if (this.cached && Date.now() - this.cached.at < CATALOG_TTL_MS) return this.cached.value;
    if (this.inflight) return this.inflight;
    this.inflight = buildCatalog(service)
      .then((facts) => {
        const value: WorkboardModelCatalog = {
          generatedAt: Date.now(),
          accounts: facts.accounts,
          notes: facts.notes,
        };
        this.cached = { at: Date.now(), value };
        return value;
      })
      .catch((error: Error) => emptyCatalog([`目录读取失败：${error.message}`]))
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  invalidate(): void {
    this.cached = null;
  }
}

// ── 别名冲突 ────────────────────────────────────────────────────────────────

export interface ConflictFacts {
  /** 所有已占用的「对外名」及其来源，用于 409 的说明。 */
  taken: Map<string, string>;
}

/**
 * 跨引擎收集已占用的对外名 —— **写路径必须 fail-closed**。
 *
 * 网关对裸模型名是**跨引擎归一化查找**的（只认小写字母数字），所以别名只要和
 * 任意一边的模型名/映射/路由组/路由规则撞上，就可能把流量抢走 —— 必须 409。
 *
 * 关键纪律：任一来源读不到时**不能**当作「没有冲突」继续写。
 * 目录（catalog）读取可以降级 —— 少列几个模型只是少几个选项；
 * 但冲突检测读不到就是**盲写**：引擎侧可能已经有同名组或映射，写进去会抢占
 * 别人的模型名，而抢占之后没有任何东西会把它报出来。
 * 所以这里任何一个来源失败都直接抛错，整个写入不发生。
 */
export async function collectConflicts(service: WorkboardModelService): Promise<ConflictFacts> {
  const taken = new Map<string, string>();
  const mark = (name: string, source: string): void => {
    const key = modelKey(name);
    if (!key || taken.has(key)) return;
    taken.set(key, source);
  };

  // 逐个来源单独取，任一失败都带上「哪个来源」的信息抛出去。
  const read = async <T>(label: string, load: () => Promise<T>): Promise<T> => {
    try {
      return await load();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorkboardModelError(
        502,
        `读不到${label}，无法确认别名是否冲突，本次不写入（可稍后重试）：${detail}`,
      );
    }
  };

  const [groups, mappings, poolModels, magpieModels] = await Promise.all([
    read("Agent2API 的路由组目录", () => service.adapters.agent2api.routingGroups()),
    read("Agent2API 的模型映射", () => service.adapters.agent2api.modelMappings()),
    read("Agent2API 的模型目录", () => service.adapters.agent2api.models()),
    read("Magpie 的模型目录", () => service.adapters.magpie.models()),
  ]);

  for (const row of groups.groups) mark(row.group.model, `Agent2API 路由组「${row.group.name}」`);
  for (const mapping of mappings) mark(mapping.alias, `Agent2API 模型映射 ${mapping.alias} → ${mapping.target}`);
  for (const model of poolModels) mark(model.id, `Agent2API 模型 ${model.id}`);
  for (const model of magpieModels) mark(model.id, `Magpie 模型 ${model.id}`);

  // 平台路由规则来自本地库，读不到同样是盲写。
  let routes: WorkboardRouteRecord[] = [];
  try {
    routes = service.store.listRoutes();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorkboardModelError(502, `读不到平台路由规则，无法确认别名是否冲突，本次不写入：${detail}`);
  }
  for (const route of routes) {
    if (!route.enabled) continue;
    mark(route.pattern, `平台路由规则 ${route.pattern}`);
  }
  return { taken };
}

// ── 创建入口 ────────────────────────────────────────────────────────────────

export interface AccountLookup {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
}

/**
 * 找账号：Agent2API 用引擎账号表，Magpie 用 `magpie:<providerId>`。
 *
 * 读不到账号表是 502 而不是 404：引擎暂时不可用与「这个账号不存在」是两件事，
 * 混为一谈会让运维在引擎掉线时收到一堆「未知账号」。
 */
export async function lookupAccount(
  service: WorkboardModelService,
  engine: WorkboardModelEngine,
  accountId: string,
): Promise<AccountLookup | null> {
  if (engine === "magpie") {
    const providers = await service.adapters.magpie.accounts().catch((error: Error) => {
      throw new WorkboardModelError(502, `读不到 Magpie 的提供商列表，无法确认账号：${error.message}`);
    });
    const provider = providers.find((item) => `${MAGPIE_ACCOUNT_PREFIX}${item.engineId}` === accountId);
    if (!provider) return null;
    return {
      id: accountId,
      provider: provider.engineId,
      name: provider.name,
      enabled: provider.enabled !== false,
    };
  }
  const records = await service.adapters.agent2api.accountRecords().catch((error: Error) => {
    throw new WorkboardModelError(502, `读不到 Agent2API 的账号列表，无法确认账号：${error.message}`);
  });
  for (const raw of records) {
    const id = str(raw.id) || str(raw.accountId);
    if (id !== accountId) continue;
    return {
      id,
      provider: str(raw.provider) || "unknown",
      name: str(raw.displayName) || str(raw.name) || str(raw.nickname) || id,
      enabled: raw.enabled !== false,
    };
  }
  return null;
}

/**
 * 找到该账号（该提供商）名下真正存在的模型，返回引擎目录里的原名。
 *
 * 与冲突检测同一条纪律：**读不到来源不等于模型不存在**。
 * 读不到目录是 502（引擎暂时不可用，不能凭猜测拒绝一个本来合法的模型）；
 * 读到了但目录里没有这个模型才是 400（模型归属不对）。
 */
export async function lookupModel(
  service: WorkboardModelService,
  engine: WorkboardModelEngine,
  account: AccountLookup,
  model: string,
): Promise<{ id: string; name?: string } | null> {
  if (engine === "magpie") {
    const models = await service.adapters.magpie.models().catch((error: Error) => {
      throw new WorkboardModelError(502, `读不到 Magpie 的模型目录，无法确认模型归属：${error.message}`);
    });
    const owned = models.filter(
      (item) => item.ownedBy === account.provider || item.id.startsWith(`${account.provider}/`),
    );
    const hit =
      owned.find((item) => item.id === model) ??
      owned.find((item) => item.id.toLowerCase() === model.toLowerCase());
    return hit ? { id: hit.id, name: hit.name } : null;
  }
  const groups = await service.adapters.agent2api.routingGroups().catch((error: Error) => {
    throw new WorkboardModelError(502, `读不到 Agent2API 的路由组目录，无法确认模型归属：${error.message}`);
  });
  const entries = groups.catalog.filter((entry) => entry.provider === account.provider);
  const hit =
    entries.find((entry) => entry.model === model) ??
    entries.find((entry) => entry.model.toLowerCase() === model.toLowerCase());
  return hit ? { id: hit.model, name: hit.name } : null;
}

/** 组成员是否与「这个账号的这个模型」完全一致（幂等判定用）。 */
function sameMember(
  group: Agent2ApiRoutingGroup,
  provider: string,
  model: string,
  accountId: string,
): boolean {
  const members = group.members.filter((member) => member.included);
  if (members.length !== 1) return false;
  const member = members[0];
  if (!member) return false;
  return (
    member.provider === provider &&
    member.model.toLowerCase() === model.toLowerCase() &&
    member.accounts.length === 1 &&
    member.accounts[0] === accountId
  );
}

/** 读回：组必须还在，且成员白名单仍然只有那个账号。 */
function findGroup(snapshot: Agent2ApiRoutingGroupsSnapshot, id: string): Agent2ApiRoutingGroup | null {
  return snapshot.groups.find((row) => row.group.id === id)?.group ?? null;
}

/**
 * 在 Agent2API 上建（或认出已有的）账号专用入口。
 *
 * 步骤：读目录 → 找同别名的组 → 判幂等/冲突 → 用 `newRevision` 写新组 →
 * 读回校验 → 必要时回滚。
 */
export async function createAgent2ApiEntry(
  service: WorkboardModelService,
  account: AccountLookup,
  model: string,
  alias: string,
  conflicts: ConflictFacts,
): Promise<{ gatewayModel: string; created: boolean; notes: string[] }> {
  const adapter = service.adapters.agent2api;
  let snapshot = await adapter.routingGroups();
  const groupId = groupIdFor(alias);

  // 已有同名组：配置一致就是幂等，否则是冲突。
  const sameModel = snapshot.groups.find((row) => row.group.model.toLowerCase() === alias.toLowerCase());
  if (sameModel) {
    if (sameModel.group.id === groupId && sameMember(sameModel.group, account.provider, model, account.id)) {
      const gatewayModel = await readBackPublicName(service, alias);
      return {
        gatewayModel: gatewayModel ?? alias,
        created: false,
        notes: [
          "该入口已存在且配置一致，本次未重复创建。",
          ...(gatewayModel === null ? ["引擎目录尚未列出该入口。"] : []),
          ...(gatewayModel === undefined ? ["读不到平台的模型目录，无法确认该入口是否已对外列出。"] : []),
        ],
      };
    }
    throw new WorkboardModelError(
      409,
      `别名「${alias}」已被另一个路由组占用（${sameModel.group.name}），换一个别名`,
    );
  }

  // 同一个组 id 却是另一个对外模型名 —— 说明这个 id 已经被别的东西占了
  // （哈希撞车，或者别人先建过同 id 的组）。绝不能覆盖。
  const sameId = snapshot.groups.find((row) => row.group.id === groupId);
  if (sameId) {
    throw new WorkboardModelError(
      409,
      `别名「${alias}」生成的路由组标识已被「${sameId.group.name}」占用（对外模型名 ${sameId.group.model}），换一个别名`,
    );
  }

  const conflict = conflicts.taken.get(modelKey(alias));
  if (conflict) {
    throw new WorkboardModelError(409, `别名「${alias}」与${conflict} 冲突，换一个别名`);
  }

  const group = pinnedGroup(account, model, alias);
  if (!isIdentifier(group.id) || !isIdentifier(group.members[0]?.id ?? "")) {
    throw new WorkboardModelError(400, "别名生成的路由组标识非法，请换一个别名");
  }

  let saved: Agent2ApiRoutingGroupsSnapshot;
  try {
    saved = await adapter.saveRoutingGroup(group.id, group, snapshot.newRevision);
  } catch (error) {
    if (!(error instanceof Agent2ApiError && error.status === 409)) throw error;
    // The snapshot this write was planned on can be minutes old (the adapter
    // caches it), so a 409 may only mean "behind the engine". Re-read the
    // authoritative state, confirm the name is still free, retry exactly once.
    // A name that got taken meanwhile stays a real conflict and is never overwritten.
    snapshot = await adapter.routingGroups({ fresh: true });
    const rival = snapshot.groups.find(
      (row) => row.group.id === groupId || row.group.model.toLowerCase() === alias.toLowerCase(),
    );
    if (rival) {
      throw new WorkboardModelError(
        409,
        `别名「${alias}」已被「${rival.group.name}」占用（对外模型名 ${rival.group.model}），换一个别名`,
      );
    }
    try {
      saved = await adapter.saveRoutingGroup(group.id, group, snapshot.newRevision);
    } catch (again) {
      if (again instanceof Agent2ApiError && again.status === 409) {
        throw new WorkboardModelError(409, "引擎的路由配置正在被其他位置修改，本次未写入，请稍后重试");
      }
      throw again;
    }
  }

  // 读回：组必须在、成员白名单必须还是那一个账号。不在就不报成功。
  let after: Agent2ApiRoutingGroupsSnapshot;
  try {
    after = await adapter.routingGroups();
  } catch (error) {
    // 读不回不等于写失败：引擎可能只是暂时不可用。先用保存响应里的 revision
    // 尝试只回滚本次新建的那一个组，再如实报失败。
    await rollbackGroup(service, group, saved);
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorkboardModelError(
      502,
      `路由组写入后读回失败，本次不报成功（已尝试只回滚本次新建的路由组）：${detail}`,
    );
  }
  const written = findGroup(after, group.id);
  if (!written || !sameMember(written, account.provider, model, account.id)) {
    await rollbackGroup(service, group, after);
    throw new WorkboardModelError(
      502,
      "路由组写入后读回不到该账号白名单，本次不报成功（已尝试只回滚本次新建的路由组）",
    );
  }

  service.refreshEngineCatalog();
  const gatewayModel = await readBackPublicName(service, alias);
  const notes = [
    "Agent2API 路由组是独立对外模型名，未改动任何已有模型映射或 profile。",
    "写入是引擎侧一次落盘的原子提交；若被拒（400/409）引擎配置不会变。",
  ];
  if (gatewayModel === null) notes.push("引擎目录尚未列出该入口（可直接用别名调用，稍后刷新可见）。");
  if (gatewayModel === undefined) notes.push("读不到平台的模型目录，无法确认该入口是否已对外列出。");
  return { gatewayModel: gatewayModel ?? alias, created: true, notes };
}

/** The routing group behind a pinned entry: one member, and that member serves one account only. */
function pinnedGroup(account: AccountLookup, model: string, alias: string): Agent2ApiRoutingGroup {
  return {
    id: groupIdFor(alias),
    name: `WorkBoard ${alias}`,
    model: alias,
    description: `工作台手动入口：账号「${account.name}」固定服务 ${model}`,
    strategy: "order",
    sticky: "off",
    members: [
      {
        id: memberIdFor(alias),
        provider: account.provider,
        model,
        included: true,
        accounts: [account.id],
      },
    ],
  };
}

/**
 * 删除 `alias` 背后的入口组 —— 仅当它仍是本模块建的那种「单账号固定」组。
 * 组被别人改过、或已不存在时都不动引擎配置；返回该组最终是否已不在。
 */
export async function removeAgent2ApiEntry(
  service: WorkboardModelService,
  account: AccountLookup,
  model: string,
  alias: string,
): Promise<boolean> {
  const adapter = service.adapters.agent2api;
  const group = pinnedGroup(account, model, alias);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // 第二次强制绕过缓存：409 多半只是缓存里的行落后于引擎（revision 是乐观锁）。
    const snapshot = await adapter.routingGroups(attempt === 0 ? {} : { fresh: true });
    const row = snapshot.groups.find((item) => item.group.id === group.id);
    if (!row) return true;
    if (!sameGroup(row.group, group)) return false;
    try {
      await adapter.saveRoutingGroup(group.id, null, row.revision);
      break;
    } catch (error) {
      if (attempt > 0 || !(error instanceof Agent2ApiError) || error.status !== 409) throw error;
    }
  }
  return !findGroup(await adapter.routingGroups(), group.id);
}

/**
 * 只回滚本次新建的那一个组 —— 且**仅当它仍与我们写进去的完全一致**。
 *
 * 竞态：写入之后、读回之前，别人可能已经改了这个组（甚至把组删了换成别的）。
 * 只按 id 回滚会连带删掉别人的修改。
 * 所以回滚前逐字段比对：我们写进去的 id/name/model/description/strategy/sticky/
 * members 必须与当前存储**完全一致**，否则**不动**（宁可留着一个可疑的组，
 * 也不能删掉别人的配置）。
 *
 * 回滚用读回来的新 revision；失败就放弃（同样宁可留着）。
 */
async function rollbackGroup(
  service: WorkboardModelService,
  written: Agent2ApiRoutingGroup,
  snapshot: Agent2ApiRoutingGroupsSnapshot,
): Promise<void> {
  const row = snapshot.groups.find((item) => item.group.id === written.id);
  if (!row) return;
  if (!sameGroup(row.group, written)) return;
  try {
    await service.adapters.agent2api.saveRoutingGroup(written.id, null, row.revision);
  } catch {
    // 回滚失败：留下配置比删掉别人的配置安全。
  }
}

/** 两个路由组是否逐字段一致（回滚前的「还是我写的那个吗」判定）。 */
function sameGroup(left: Agent2ApiRoutingGroup, right: Agent2ApiRoutingGroup): boolean {
  if (
    left.id !== right.id ||
    left.name !== right.name ||
    left.model !== right.model ||
    left.description !== right.description ||
    left.strategy !== right.strategy ||
    left.sticky !== right.sticky ||
    left.members.length !== right.members.length
  ) {
    return false;
  }
  return left.members.every((member, index) => {
    const other = right.members[index];
    if (!other) return false;
    return (
      member.id === other.id &&
      member.provider === other.provider &&
      member.model === other.model &&
      member.included === other.included &&
      member.accounts.length === other.accounts.length &&
      member.accounts.every((account, position) => account === other.accounts[position])
    );
  });
}

/**
 * 回读平台对外的模型名。
 *
 * 引擎目录在平台这一层会被加上 `pool/` / `magpie/` 前缀，所以这里按「读到的
 * 原样」返回，不自己拼前缀（拼两次就成 `pool/pool/x` 了）。
 *
 * 三种结果要分清：
 * - `string`：读到了，而且目录里有这个名字；
 * - `null`：读到了，但目录里**没有**这个名字（入口还没对外列出）；
 * - `undefined`：目录**读不到**（引擎不可用），不能当成「没列出」。
 */
async function readBackPublicName(service: WorkboardModelService, alias: string): Promise<string | null | undefined> {
  const models = await service.mergedModels().catch((error: Error) => {
    throw new WorkboardModelError(502, `读不到平台的模型目录，无法确认入口是否生效：${error.message}`);
  });
  const hit = models.find((model) => model.id === alias || model.id === `pool/${alias}`);
  return hit?.id ?? null;
}

/**
 * 在 Magpie 上建入口。
 *
 * Magpie 没有「独立别名」这个概念（它的路由组是 `group/<id>` 引用，模型别名只改
 * 展示名不改路由），所以入口落在平台的**精确路由规则**上：`alias → 真实模型`。
 * 代价是 `/gw/v1/models` 仍只列引擎目录里的模型名（那是引擎目录的合并视图，
 * 不由本模块改写），这一点写进 notes，不假装它被列出来了。
 */
export async function createMagpieEntry(
  service: WorkboardModelService,
  account: AccountLookup,
  model: string,
  alias: string,
  conflicts: ConflictFacts,
): Promise<{ gatewayModel: string; created: boolean; notes: string[] }> {
  const routes = service.store.listRoutes();
  const existing = routes.find((route) => route.pattern === alias);
  if (existing) {
    if (existing.engine !== "magpie" || existing.targetModel !== model) {
      throw new WorkboardModelError(409, `别名「${alias}」已被另一条路由规则占用，换一个别名`);
    }
    // 目标一样但规则被停用：这条规则不会生效，报成功就是骗人。
    // 本模块不擅自启用别人的规则（那是改他的配置），如实报冲突，让他自己开。
    if (!existing.enabled) {
      throw new WorkboardModelError(
        409,
        `别名「${alias}」已有一条指向同一模型的路由规则，但它被停用了；请先在路由规则里启用它，或换一个别名`,
      );
    }
    return {
      gatewayModel: alias,
      created: false,
      notes: ["该入口已存在且配置一致，本次未重复创建。"],
    };
  }

  const conflict = conflicts.taken.get(modelKey(alias));
  if (conflict) {
    throw new WorkboardModelError(409, `别名「${alias}」与${conflict} 冲突，换一个别名`);
  }

  service.store.upsertRoute({
    pattern: alias,
    engine: "magpie",
    targetModel: model,
    priority: MAGPIE_ROUTE_PRIORITY,
    enabled: true,
  });

  // 读回：规则必须真的在、指向同一模型、且是启用的。不在就不报成功。
  const after = service.store.listRoutes();
  const written = after.find((route) => route.pattern === alias);
  if (!written || written.engine !== "magpie" || written.targetModel !== model || !written.enabled) {
    throw new WorkboardModelError(
      502,
      `路由规则写入后读回不到「${alias} → ${model}」，本次不报成功`,
    );
  }

  return {
    gatewayModel: alias,
    created: true,
    notes: [
      "Magpie 没有独立别名能力：该入口由平台精确路由规则承载（alias → magpie 真实模型）。",
      "Magpie 账号是提供商密钥池，入口按提供商级生效，无法固定到单把 key。",
      "/gw/v1/models 仍只列引擎目录里的模型名，该别名需直接调用（网关路由已生效）。",
    ],
  };
}

// ── 错误 ────────────────────────────────────────────────────────────────────

/** 带 HTTP 状态的业务错误（400/404/409）。 */
export class WorkboardModelError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "WorkboardModelError";
  }
}

// ── 路由 ────────────────────────────────────────────────────────────────────

/**
 * 注册工作看板的模型入口路由。
 *
 * - `GET  /api/workboard/catalog`        —— 账号 × 可选模型的目录
 * - `POST /api/workboard/gateway-models` —— 新建一个账号专用的对外模型名
 */
export function registerWorkboardModelRoutes(app: FastifyInstance, service: WorkboardModelService): void {
  const cache = new CatalogCache();

  app.get("/api/workboard/catalog", async (request, reply) => {
    try {
      const query = request.query as { refresh?: string };
      return await cache.get(service, query.refresh === "1");
    } catch (error) {
      return engineError(reply, error, 500);
    }
  });

  app.post("/api/workboard/gateway-models", async (request, reply) => {
    const body = parseBody(request);
    const engine = str(body.engine);
    const accountId = str(body.accountId).trim();
    const model = str(body.model).trim();
    const alias = str(body.alias).trim();

    if (engine !== "agent2api" && engine !== "magpie") {
      return reply.code(400).send({ error: "engine must be agent2api or magpie" });
    }
    if (!accountId || !model || !alias) {
      return reply.code(400).send({ error: "accountId, model and alias are required" });
    }
    if (!isValidAlias(alias)) {
      return reply
        .code(400)
        .send({ error: "alias 只能是小写字母数字与 - _ .（≤128 字符），且不能占用保留命名空间" });
    }

    try {
      const account = await lookupAccount(service, engine, accountId);
      if (!account) {
        return reply.code(404).send({ error: `未知账号：${accountId}` });
      }
      if (!account.enabled) {
        return reply.code(400).send({ error: `账号「${account.name}」已停用，先启用再添加模型入口` });
      }

      const target = await lookupModel(service, engine, account, model);
      if (!target) {
        return reply.code(400).send({
          error:
            engine === "magpie"
              ? `提供商「${account.provider}」的目录里没有模型 ${model}`
              : `账号「${account.name}」所属提供商「${account.provider}」的目录里没有模型 ${model}`,
        });
      }

      const conflicts = await collectConflicts(service);
      const result =
        engine === "agent2api"
          ? await createAgent2ApiEntry(service, account, target.id, alias, conflicts)
          : await createMagpieEntry(service, account, target.id, alias, conflicts);

      if (engine === "agent2api") service.refreshEngineCatalog();
      cache.invalidate();

      const scope: WorkboardModelScope = engine === "agent2api" ? "account" : "provider";
      const message = result.created
        ? engine === "agent2api"
          ? `已创建账号专用入口 ${result.gatewayModel}：仅账号「${account.name}」服务 ${target.id}`
          : `已创建提供商级入口 ${result.gatewayModel}：提供商「${account.provider}」服务 ${target.id}`
        : `入口 ${result.gatewayModel} 已存在且配置一致，未重复创建`;

      const payload: WorkboardGatewayModelResult = {
        ok: true,
        gatewayModel: result.gatewayModel,
        engine,
        accountId,
        model: target.id,
        scope,
        created: result.created,
        message,
        notes: result.notes,
      };
      return payload;
    } catch (error) {
      if (error instanceof WorkboardModelError) {
        return reply.code(error.status).send({ error: error.message });
      }
      if (error instanceof Agent2ApiError) {
        return engineError(reply, error, error.status === 409 ? 409 : 502);
      }
      return engineError(reply, error);
    }
  });
}
