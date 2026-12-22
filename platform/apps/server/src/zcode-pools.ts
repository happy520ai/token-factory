/**
 * 号池模型管理：把网关当前号池目录按池分组，允许选择模型并热加载到 ZCode
 * `coding-hub` 的模型选择列表。
 *
 * 口径与安全边界：
 * - 号池来源是 `/api/models` 的合并目录（按引擎 + provider 归组），不另造模型表。
 * - 勾选状态只有一份事实来源：`provider_config.json` 中 coding-hub 的
 *   `personalModelIds`。`modelOrder` 始终写成同一顺序，避免客户端加载失败。
 * - 每次映射只改目标号池的贡献：保留其它号池、内置入口和未知条目的顺序与配置，
 *   `providerModelRules` 只增不减（取消选择时把规则 enabled 置 false）。
 * - 写 `provider_config.json` 一律：备份 → 同目录临时文件 → fsync → 回读校验 →
 *   schemaVersion/数量校验 → 原子 rename → 当天日志加载失败检查；任一步失败回滚。
 * - 不读取也不回传任何 API key；配置文件错误信息只包含路径、数量与模型 ID。
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { EngineModel } from "@coding-hub/engines";
import { rawBody } from "./gateway.js";

// ── 契约 ────────────────────────────────────────────────────────────────────

export type ZcodePoolEngine = "agent2api" | "magpie" | "builtin";

export interface ZcodePoolModel {
  /** ZCode / 网关使用的模型 ID（如 pool/...、magpie/...）。 */
  id: string;
  name?: string;
  kind?: string;
  ownedBy?: string;
  supportsReasoning?: boolean;
  reasoningLevels?: string[];
  inputModalities?: string[];
  outputModalities?: string[];
  /** 当前是否在 ZCode coding-hub 的 personalModelIds 中。 */
  mapped: boolean;
  /** 当前网关/上游目录是否仍提供该模型。 */
  available: boolean;
  /** 不可用原因（如上游目录已移除）。 */
  reason?: string;
}

export interface ZcodePool {
  /** `${engine}:${provider}`，例如 agent2api:custom-ce8a59e92a40。 */
  id: string;
  engine: ZcodePoolEngine;
  provider: string;
  name: string;
  modelCount: number;
  availableCount: number;
  mappedCount: number;
  canRefresh: boolean;
  models: ZcodePoolModel[];
}

export interface ZcodePoolsSnapshot {
  generatedAt: number;
  configPath: string;
  codingHubModels: string[];
  selectedCount: number;
  providerRuleCount: number;
  modelRuleCount: number;
  pools: ZcodePool[];
  notes: string[];
}

export interface ZcodePoolRefreshResult {
  ok: true;
  poolId: string;
  poolName: string;
  engine: ZcodePoolEngine;
  provider: string;
  added: string[];
  removed: string[];
  count: number;
  message: string;
}

export interface ZcodePoolMapResult {
  ok: true;
  poolId: string;
  poolName: string;
  added: string[];
  removed: string[];
  selectedCount: number;
  total: number;
  backup: string;
  configPath: string;
  logCheck: {
    log: string;
    available: boolean;
    before: number;
    after: number;
  };
}

export interface ZcodePoolService {
  adapters: {
    agent2api: {
      customProviders(): Promise<Array<Record<string, unknown>>>;
      providerOptions(): Promise<Array<{ id: string; label?: string }>>;
      fetchCustomModels(providerId: string): Promise<{ models?: unknown[] }>;
      setCustomModels(
        providerId: string,
        models: Array<Record<string, unknown>>,
        mappings?: Array<Record<string, unknown>>,
      ): Promise<Record<string, unknown>>;
      refreshModels(options?: { providers?: string[]; accounts?: Record<string, string> }): Promise<Record<string, unknown>>;
    };
    magpie: {
      accounts(): Promise<Array<{ engineId: string; name?: string; provider?: string }>>;
      refreshProviderModels(providerId: string): Promise<Record<string, unknown>>;
    };
  };
  mergedModels(): Promise<EngineModel[]>;
  refreshEngineCatalog(): void;
  store?: {
    kvGetJson?<T>(key: string, fallback: T): T;
    kvSetJson?(key: string, value: unknown): void;
  };
}

// ── 错误与默认值 ────────────────────────────────────────────────────────────

export class ZcodePoolError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ZcodePoolError";
  }
}

/** 平台保存的「上次从本界面映射到某号池的模型」台账，用来识别被上游移除的已映射模型。 */
export const ZCODE_POOL_LEDGER_KEY = "zcode:pool-map:v1";
const CONFIG_PROVIDER_ID = "coding-hub";
const DEFAULT_LOG_WAIT_MS = 1_800;

const BUILTIN_POOL_NAMES: Record<string, string> = {
  "coding-hub": "智能路由",
  "doubao-work": "豆包工作",
  "phanthy-gui": "Phanthy GUI",
  "hexide": "Hexide",
  "rime": "Rime 语音",
  "elevenlabs": "ElevenLabs 语音",
};

const BUILTIN_POOL_NAMES_BY_PREFIX: Array<[string, string]> = [
  ["doubao-cli/", "豆包 CLI 桥接"],
  ["smart-route", "智能路由"],
  ["phanthy/", "Phanthy ACP"],
  ["maia/", "MAIA"],
  ["vibe/", "Vibe CLI 桥接"],
  ["horde/", "AI Horde"],
  ["hexide/", "Hexide 生图"],
];

export function resolveZcodeProviderConfigPath(explicit?: string): string {
  const chosen = explicit?.trim() || process.env.PLATFORM_ZCODE_PROVIDER_CONFIG?.trim()
    || process.env.ZCODE_PROVIDER_CONFIG?.trim();
  return chosen ? resolve(chosen) : join(homedir(), ".zcode", "v2", "provider_config.json");
}

// ── 工具 ────────────────────────────────────────────────────────────────────

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function uniqueStrings(values: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function parseBody(request: FastifyRequest): Record<string, unknown> {
  const raw = rawBody(request);
  if (!raw.length) return {};
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function sendError(reply: FastifyReply, error: unknown): void {
  if (error instanceof ZcodePoolError) {
    reply.code(error.status).send({ error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  reply.code(502).send({ error: message });
}

function parsePoolId(poolId: string): { engine: ZcodePoolEngine; provider: string } {
  const text = poolId.trim();
  const index = text.indexOf(":");
  if (index <= 0 || index === text.length - 1) {
    throw new ZcodePoolError(400, "poolId 必须形如 agent2api:<provider>、magpie:<provider> 或 builtin:<provider>");
  }
  const engine = text.slice(0, index);
  const provider = text.slice(index + 1).trim();
  if (engine !== "agent2api" && engine !== "magpie" && engine !== "builtin") {
    throw new ZcodePoolError(400, "未知号池类型");
  }
  if (!provider) throw new ZcodePoolError(400, "poolId 缺少 provider");
  return { engine, provider };
}

function poolIdFor(engine: ZcodePoolEngine, provider: string): string {
  return `${engine}:${provider}`;
}

function poolIdentityForModel(model: EngineModel): { engine: ZcodePoolEngine; provider: string } {
  const id = str(model.id);
  const owner = str(model.ownedBy).trim();
  if (id.startsWith("pool/")) return { engine: "agent2api", provider: owner || "unknown" };
  if (id.startsWith("magpie/")) return { engine: "magpie", provider: owner || "magpie" };
  return { engine: "builtin", provider: owner || "builtin" };
}

function builtinPoolName(provider: string, modelId: string): string {
  if (BUILTIN_POOL_NAMES[provider]) return BUILTIN_POOL_NAMES[provider]!;
  for (const [prefix, name] of BUILTIN_POOL_NAMES_BY_PREFIX) {
    if (modelId.startsWith(prefix)) return name;
  }
  return provider;
}

// ── ZCode 配置读取 ──────────────────────────────────────────────────────────

interface ZcodeProviderRule extends Record<string, unknown> {
  providerId?: unknown;
  providerName?: unknown;
  config?: Record<string, unknown>;
}

interface ZcodeModelRule extends Record<string, unknown> {
  modelId?: unknown;
  providerId?: unknown;
  config?: Record<string, unknown>;
}

interface ZcodeConfig extends Record<string, unknown> {
  schemaVersion?: unknown;
  config?: {
    providerConfigRules?: { providerRules?: ZcodeProviderRule[] } & Record<string, unknown>;
    modelConfigRules?: { providerModelRules?: ZcodeModelRule[] } & Record<string, unknown>;
  } & Record<string, unknown>;
}

interface ReadConfigFacts {
  bytes: Buffer;
  json: ZcodeConfig;
  rule: ZcodeProviderRule;
  providerRules: ZcodeProviderRule[];
  modelRules: ZcodeModelRule[];
  personalIds: string[];
  orderIds: string[];
  /** 展示顺序：优先 modelOrder，但必须与 personalModelIds 同集合。 */
  currentOrder: string[];
  orderMatchesIds: boolean;
}

function countConfig(json: ZcodeConfig): { providers: number; modelRules: number; codingHubRules: number } {
  const providerRules = Array.isArray(json.config?.providerConfigRules?.providerRules)
    ? json.config!.providerConfigRules!.providerRules!
    : [];
  const modelRules = Array.isArray(json.config?.modelConfigRules?.providerModelRules)
    ? json.config!.modelConfigRules!.providerModelRules!
    : [];
  return {
    providers: providerRules.length,
    modelRules: modelRules.length,
    codingHubRules: modelRules.filter((row) => str(row?.providerId) === CONFIG_PROVIDER_ID).length,
  };
}

function readZcodeConfig(configPath: string): ReadConfigFacts {
  let bytes: Buffer;
  try {
    bytes = readFileSync(configPath);
  } catch (error) {
    throw new ZcodePoolError(
      503,
      `读取不到 ZCode 配置 ${configPath}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (bytes.length === 0 || bytes.every((byte) => byte === 0)) {
    throw new ZcodePoolError(503, `ZCode 配置文件为空或全 0 字节，已拒绝操作：${configPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new ZcodePoolError(502, `ZCode 配置不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw new ZcodePoolError(502, "ZCode 配置根节点不是对象");
  if ((parsed as ZcodeConfig).schemaVersion !== 1) {
    throw new ZcodePoolError(502, "ZCode 配置 schemaVersion 不是 1，拒绝写入");
  }
  const json = parsed as ZcodeConfig;
  const providerRules = Array.isArray(json.config?.providerConfigRules?.providerRules)
    ? json.config!.providerConfigRules!.providerRules!
    : [];
  const modelRules = Array.isArray(json.config?.modelConfigRules?.providerModelRules)
    ? json.config!.modelConfigRules!.providerModelRules!
    : [];
  const rule = providerRules.find((item) => str(item?.providerId) === CONFIG_PROVIDER_ID);
  if (!rule || !isRecord(rule.config)) {
    throw new ZcodePoolError(502, `ZCode 配置里找不到 ${CONFIG_PROVIDER_ID} 的 providerRule`);
  }
  const rawIds = rule.config.personalModelIds;
  const rawOrder = rule.config.modelOrder;
  if (!Array.isArray(rawIds) || rawIds.some((item) => typeof item !== "string")) {
    throw new ZcodePoolError(502, "coding-hub 的 personalModelIds 不是字符串数组");
  }
  if (!Array.isArray(rawOrder) || rawOrder.some((item) => typeof item !== "string")) {
    throw new ZcodePoolError(502, "coding-hub 的 modelOrder 不是字符串数组");
  }
  const personalIds = rawIds as string[];
  const orderIds = rawOrder as string[];
  const sameSet = personalIds.length === orderIds.length
    && new Set(personalIds).size === personalIds.length
    && personalIds.every((id) => orderIds.includes(id));
  return {
    bytes,
    json,
    rule,
    providerRules,
    modelRules,
    personalIds,
    orderIds,
    currentOrder: sameSet ? [...orderIds] : [...personalIds],
    orderMatchesIds: sameSet && personalIds.every((id, index) => orderIds[index] === id),
  };
}

// ── 号池台账 ────────────────────────────────────────────────────────────────

interface PoolLedgerEntry {
  name?: string;
  models?: string[];
}

interface PoolLedger {
  version?: number;
  pools?: Record<string, PoolLedgerEntry>;
}

function readLedger(service: ZcodePoolService): PoolLedger {
  try {
    const value = service.store?.kvGetJson?.(ZCODE_POOL_LEDGER_KEY, {}) as unknown;
    return isRecord(value) ? (value as PoolLedger) : {};
  } catch {
    return {};
  }
}

function writeLedger(service: ZcodePoolService, ledger: PoolLedger): void {
  try {
    service.store?.kvSetJson?.(ZCODE_POOL_LEDGER_KEY, ledger);
  } catch {
    // 台账只用于展示已下线模型的归属；写失败不影响配置文件本身，不掩盖主流程成功。
  }
}

function ledgerEntryModels(entry: PoolLedgerEntry | undefined): string[] {
  return Array.isArray(entry?.models) ? uniqueStrings(entry.models) : [];
}

// ── 号池目录 ────────────────────────────────────────────────────────────────

interface PoolBuilder {
  id: string;
  engine: ZcodePoolEngine;
  provider: string;
  name: string;
  canRefresh: boolean;
  models: Map<string, ZcodePoolModel>;
}

function newBuilder(
  engine: ZcodePoolEngine,
  provider: string,
  name: string,
  canRefresh = engine !== "builtin",
): PoolBuilder {
  return { id: poolIdFor(engine, provider), engine, provider, name, canRefresh, models: new Map() };
}

export async function buildZcodePoolsSnapshot(
  service: ZcodePoolService,
  options: { providerConfigPath?: string } = {},
): Promise<ZcodePoolsSnapshot> {
  const configPath = resolveZcodeProviderConfigPath(options.providerConfigPath);
  const facts = readZcodeConfig(configPath);
  const mappedSet = new Set(facts.personalIds);

  const [models, customProviders, providerOptions, magpieAccounts] = await Promise.all([
    service.mergedModels(),
    service.adapters.agent2api.customProviders().catch(() => [] as Array<Record<string, unknown>>),
    service.adapters.agent2api.providerOptions().catch(() => [] as Array<{ id: string; label?: string }>),
    service.adapters.magpie.accounts().catch(() => [] as Array<{ engineId: string; name?: string; provider?: string }>),
  ]);

  const customNames = new Map<string, string>();
  for (const provider of customProviders) {
    const id = str(provider.id);
    if (id) customNames.set(id, str(provider.name) || id);
  }
  const nativeNames = new Map<string, string>();
  for (const provider of providerOptions) {
    const id = str(provider.id);
    if (id) nativeNames.set(id, str(provider.label) || id);
  }
  const magpieNames = new Map<string, string>();
  for (const provider of magpieAccounts) {
    const id = str(provider.engineId);
    if (id) magpieNames.set(id, str(provider.name) || id);
  }

  const builders = new Map<string, PoolBuilder>();
  const ensureBuilder = (engine: ZcodePoolEngine, provider: string, hint: string): PoolBuilder => {
    const id = poolIdFor(engine, provider);
    let builder = builders.get(id);
    if (builder) return builder;
    let name: string;
    if (engine === "agent2api") {
      name = customNames.get(provider) || nativeNames.get(provider) || provider;
    } else if (engine === "magpie") {
      name = magpieNames.get(provider) || provider;
    } else {
      name = builtinPoolName(provider, hint);
    }
    builder = newBuilder(engine, provider, name);
    builders.set(id, builder);
    return builder;
  };

  const catalogIds = new Set<string>();
  for (const model of models) {
    const id = str(model.id);
    if (!id) continue;
    if (catalogIds.has(id)) continue;
    catalogIds.add(id);
    const identity = poolIdentityForModel(model);
    const builder = ensureBuilder(identity.engine, identity.provider, id);
    builder.models.set(id, {
      id,
      ...(model.name ? { name: model.name } : {}),
      ...(model.kind ? { kind: model.kind } : {}),
      ...(model.ownedBy ? { ownedBy: model.ownedBy } : {}),
      ...(model.supportsReasoning !== undefined ? { supportsReasoning: model.supportsReasoning } : {}),
      ...(model.reasoningLevels?.length ? { reasoningLevels: [...model.reasoningLevels] } : {}),
      ...(model.inputModalities?.length ? { inputModalities: [...model.inputModalities] } : {}),
      ...(model.outputModalities?.length ? { outputModalities: [...model.outputModalities] } : {}),
      mapped: mappedSet.has(id),
      available: true,
    });
  }

  // 已映射、但当前网关目录已不提供的模型：从台账找归属，找不到时归入
  // 「未归属 / 已下线」池。仍展示出来让用户能取消勾选后重新映射。
  const ledger = readLedger(service);
  const staleIds: string[] = [];
  for (const [poolId, entry] of Object.entries(ledger.pools ?? {})) {
    let identity: { engine: ZcodePoolEngine; provider: string };
    try {
      identity = parsePoolId(poolId);
    } catch {
      continue;
    }
    const builder = ensureBuilder(identity.engine, identity.provider, "");
    const name = str(entry.name);
    if (name && builder.name === builder.provider) builder.name = name;
    for (const modelId of ledgerEntryModels(entry)) {
      if (catalogIds.has(modelId) || builder.models.has(modelId)) continue;
      staleIds.push(modelId);
      builder.models.set(modelId, {
        id: modelId,
        mapped: mappedSet.has(modelId),
        available: false,
        reason: "上次映射记录里有，但当前网关目录已不提供（上游可能已移除）",
      });
    }
  }
  const unmappedStale: string[] = [];
  for (const modelId of facts.personalIds) {
    if (catalogIds.has(modelId) || staleIds.includes(modelId)) continue;
    unmappedStale.push(modelId);
  }
  if (unmappedStale.length) {
    const builder = ensureBuilder("builtin", "unmapped", "");
    builder.name = "未归属 / 已下线";
    builder.canRefresh = false;
    for (const modelId of unmappedStale) {
      builder.models.set(modelId, {
        id: modelId,
        mapped: true,
        available: false,
        reason: "已在 ZCode coding-hub 列表中，但当前网关目录没有这个入口",
      });
    }
  }

  const pools: ZcodePool[] = [];
  let staleMappedCount = 0;
  for (const builder of builders.values()) {
    const modelsInPool = [...builder.models.values()].sort((left, right) => {
      if (left.mapped !== right.mapped) return left.mapped ? -1 : 1;
      if (left.available !== right.available) return left.available ? -1 : 1;
      return left.id.localeCompare(right.id);
    });
    if (!modelsInPool.length) continue;
    const availableCount = modelsInPool.filter((model) => model.available).length;
    const mappedCount = modelsInPool.filter((model) => model.mapped).length;
    staleMappedCount += modelsInPool.filter((model) => model.mapped && !model.available).length;
    pools.push({
      id: builder.id,
      engine: builder.engine,
      provider: builder.provider,
      name: builder.name,
      modelCount: modelsInPool.length,
      availableCount,
      mappedCount,
      canRefresh: builder.canRefresh,
      models: modelsInPool,
    });
  }
  pools.sort((left, right) => {
    if (left.mappedCount !== right.mappedCount) return right.mappedCount - left.mappedCount;
    if (left.modelCount !== right.modelCount) return right.modelCount - left.modelCount;
    return left.name.localeCompare(right.name);
  });

  const counts = countConfig(facts.json);
  const notes: string[] = [];
  if (!facts.orderMatchesIds) {
    notes.push("当前 personalModelIds 与 modelOrder 顺序不一致；下次映射会统一为同一顺序，避免客户端加载失败。");
  }
  if (staleMappedCount > 0) {
    notes.push(`有 ${staleMappedCount} 个已映射模型不在当前网关目录中，仍保留在 ZCode 列表；可在对应号池取消勾选后重新映射。`);
  }

  return {
    generatedAt: Date.now(),
    configPath,
    codingHubModels: facts.personalIds,
    selectedCount: facts.personalIds.length,
    providerRuleCount: counts.providers,
    modelRuleCount: counts.modelRules,
    pools,
    notes,
  };
}

// ── ZCode 配置安全写入 ──────────────────────────────────────────────────────

let configWriteChain: Promise<unknown> = Promise.resolve();

function withConfigWriteLock<T>(job: () => Promise<T>): Promise<T> {
  const run = configWriteChain.then(job, job);
  configWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function localStamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function writeExclusiveDurable(path: string, bytes: Buffer | string): void {
  const descriptor = openSync(path, "wx", 0o600);
  try {
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function createBackup(configPath: string, now: Date): string {
  const base = `${configPath}.bak-zcode-pool-map-${localStamp(now)}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt}`;
    try {
      copyFileSync(configPath, candidate, constants.COPYFILE_EXCL);
      const fd = openSync(candidate, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      throw error;
    }
  }
  throw new ZcodePoolError(409, "无法生成唯一的 ZCode 配置备份文件");
}

function providerLoadFailures(configPath: string, now = new Date()): { log: string; available: boolean; count: number } {
  const date = now.toLocaleDateString("sv-SE");
  const log = join(dirname(configPath), "logs", `${date}.log`);
  if (!existsSync(log)) return { log, available: false, count: 0 };
  try {
    const text = readFileSync(log, "utf8");
    const count = text.split(/\r?\n/).filter((line) => line.includes("Personal Provider Config 加载失败")).length;
    return { log, available: true, count };
  } catch {
    return { log, available: false, count: 0 };
  }
}

function restoreFromBackup(configPath: string, backupPath: string): void {
  const bytes = readFileSync(backupPath);
  JSON.parse(bytes.toString("utf8"));
  const tmp = `${configPath}.tmp-zcode-pool-restore-${Date.now()}-${randomBytes(4).toString("hex")}`;
  writeExclusiveDurable(tmp, bytes);
  try {
    renameSync(tmp, configPath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
  const restored = readFileSync(configPath);
  if (digest(restored) !== digest(bytes)) throw new Error("从备份恢复后回读内容不一致");
}

interface GuardedWriteChecks {
  schemaVersion: 1;
  providerRulesAtLeast: number;
  modelRulesAtLeast: number;
  selectedIds: string[];
  /** 本次选择的号池模型必须有已启用元数据；其它号池既有条目按原样保留。 */
  requiredRuleIds: string[];
}

function validateWrittenConfig(json: ZcodeConfig, checks: GuardedWriteChecks): void {
  if (json.schemaVersion !== 1) throw new Error("回读校验失败：schemaVersion 不是 1");
  const counts = countConfig(json);
  if (counts.providers < checks.providerRulesAtLeast) throw new Error("回读校验失败：供应商数量减少");
  if (counts.modelRules < checks.modelRulesAtLeast) throw new Error("回读校验失败：模型规则数量减少");
  const rule = json.config?.providerConfigRules?.providerRules?.find((item) => str(item?.providerId) === CONFIG_PROVIDER_ID);
  const ids = Array.isArray(rule?.config?.personalModelIds) ? rule!.config!.personalModelIds as string[] : [];
  const order = Array.isArray(rule?.config?.modelOrder) ? rule!.config!.modelOrder as string[] : [];
  if (ids.length !== order.length || ids.some((id, index) => order[index] !== id)) {
    throw new Error("回读校验失败：personalModelIds 与 modelOrder 顺序不一致");
  }
  if (ids.length !== checks.selectedIds.length || ids.some((id, index) => id !== checks.selectedIds[index])) {
    throw new Error("回读校验失败：coding-hub 模型列表与本次选择不一致");
  }
  const codingHubRules = (json.config?.modelConfigRules?.providerModelRules ?? [])
    .filter((row) => str(row?.providerId) === CONFIG_PROVIDER_ID);
  for (const modelId of checks.requiredRuleIds) {
    const row = codingHubRules.find((item) => str(item?.modelId) === modelId);
    if (!row) throw new Error(`回读校验失败：模型 ${modelId} 缺少 providerModelRules 元数据`);
    if (row.config?.enabled === false) throw new Error(`回读校验失败：模型 ${modelId} 的元数据仍是禁用状态`);
  }
}

export interface WriteConfigOptions {
  /** ZCode provider-config-guard 轮询约 1.5 秒；写后等待再查加载失败日志。 */
  waitMs?: number;
  now?: () => Date;
  /** 测试可注入的日志读取器。 */
  readLoadFailures?: (configPath: string, now: Date) => { log: string; available: boolean; count: number };
}

async function writeConfigGuarded(
  configPath: string,
  original: ReadConfigFacts,
  nextJson: ZcodeConfig,
  checks: GuardedWriteChecks,
  options: WriteConfigOptions = {},
): Promise<{ backup: string; logCheck: { log: string; available: boolean; before: number; after: number } }> {
  const now = options.now ?? (() => new Date());
  const readFailures = options.readLoadFailures ?? providerLoadFailures;
  const waitMs = options.waitMs ?? DEFAULT_LOG_WAIT_MS;
  const beforeLog = readFailures(configPath, now());
  const originalDigest = digest(original.bytes);
  const backup = createBackup(configPath, now());
  const temp = `${configPath}.tmp-zcode-pool-map-${Date.now()}-${process.pid}-${randomBytes(4).toString("hex")}`;
  let renamed = false;
  try {
    writeExclusiveDurable(temp, `${JSON.stringify(nextJson, null, 2)}\n`);
    const staged = JSON.parse(readFileSync(temp, "utf8")) as ZcodeConfig;
    validateWrittenConfig(staged, checks);
    if (digest(readFileSync(configPath)) !== originalDigest) {
      throw new ZcodePoolError(409, "provider_config.json 在写入前被其他程序修改，本次未覆盖，请刷新后重试");
    }
    renameSync(temp, configPath);
    renamed = true;
    const written = JSON.parse(readFileSync(configPath, "utf8")) as ZcodeConfig;
    validateWrittenConfig(written, checks);
    if (waitMs > 0) await delay(waitMs);
    const afterLog = readFailures(configPath, now());
    if (afterLog.count > beforeLog.count) {
      throw new Error("写入后 ZCode 日志出现新的 Personal Provider Config 加载失败");
    }
    return {
      backup,
      logCheck: {
        log: afterLog.log,
        available: afterLog.available,
        before: beforeLog.count,
        after: afterLog.count,
      },
    };
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // temp might already have been renamed or never existed
    }
    if (renamed) {
      try {
        restoreFromBackup(configPath, backup);
      } catch (restoreError) {
        throw new ZcodePoolError(
          502,
          `写入校验失败且自动回滚失败：${error instanceof Error ? error.message : String(error)}；回滚：${restoreError instanceof Error ? restoreError.message : String(restoreError)}；备份：${backup}`,
        );
      }
      if (error instanceof ZcodePoolError) throw error;
      throw new ZcodePoolError(
        502,
        `写入后校验失败，已从备份恢复：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (error instanceof ZcodePoolError) throw error;
    throw new ZcodePoolError(502, `写入 ZCode 配置失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

// ── 映射到 ZCode ────────────────────────────────────────────────────────────

function buildRuleProperties(model: ZcodePoolModel | undefined): {
  properties: Record<string, unknown>;
  optionSpecs: Record<string, unknown>;
} {
  const kind = str(model?.kind).toLowerCase();
  const isMedia = Boolean(kind && kind !== "chat");
  const isImageInput = Boolean(model?.inputModalities?.some((modality) => modality.toLowerCase() === "image"));
  const properties: Record<string, unknown> = {
    inputFormat: { supportsText: true, supportsImage: isImageInput },
    supportsToolCall: !isMedia,
    supportsJsonSchemaOutput: !isMedia,
    supportsMidConversationSystem: false,
  };
  const optionSpecs: Record<string, unknown> = {};
  if (model?.reasoningLevels?.length) {
    optionSpecs.reasoningLevel = { values: [...model.reasoningLevels] };
  }
  return { properties, optionSpecs };
}

interface MappingPatch {
  next: ZcodeConfig;
  nextList: string[];
  added: string[];
  removed: string[];
  checks: GuardedWriteChecks;
}

function buildCodingHubMappingPatch(
  original: ReadConfigFacts,
  allowedIds: Set<string>,
  selectedInput: string[],
  modelInfoById: Map<string, ZcodePoolModel>,
): MappingPatch {
  const json = structuredClone(original.json);
  const providerRules = json.config?.providerConfigRules?.providerRules;
  const modelRules = json.config?.modelConfigRules?.providerModelRules;
  if (!Array.isArray(providerRules) || !Array.isArray(modelRules)) {
    throw new ZcodePoolError(502, "ZCode 配置缺少 providerRules 或 providerModelRules");
  }
  const rule = providerRules.find((item) => str(item?.providerId) === CONFIG_PROVIDER_ID);
  if (!rule || !isRecord(rule.config)) {
    throw new ZcodePoolError(502, `ZCode 配置里找不到 ${CONFIG_PROVIDER_ID} 的 providerRule`);
  }
  const selected = uniqueStrings(selectedInput);
  const selectedSet = new Set(selected);
  const beforeOrder = original.currentOrder;
  const nextList = beforeOrder.filter((id) => !allowedIds.has(id) || selectedSet.has(id));
  for (const id of selected) {
    if (!nextList.includes(id)) nextList.push(id);
  }
  const added = selected.filter((id) => !beforeOrder.includes(id));
  const removed = beforeOrder.filter((id) => allowedIds.has(id) && !selectedSet.has(id));

  rule.config.personalModelIds = [...nextList];
  rule.config.modelOrder = [...nextList];

  const codingHubRules = modelRules.filter((row) => str(row?.providerId) === CONFIG_PROVIDER_ID);
  for (const row of codingHubRules) {
    const modelId = str(row.modelId);
    if (selectedSet.has(modelId)) {
      row.config ??= {};
      row.config.enabled = true;
    } else if (allowedIds.has(modelId)) {
      row.config ??= {};
      row.config.enabled = false;
    }
  }
  for (const modelId of selected) {
    const exists = codingHubRules.some((row) => str(row.modelId) === modelId);
    if (exists) continue;
    const { properties, optionSpecs } = buildRuleProperties(modelInfoById.get(modelId));
    modelRules.push({
      modelId,
      providerId: CONFIG_PROVIDER_ID,
      config: { enabled: true, properties, optionSpecs },
    });
  }

  const beforeCounts = countConfig(original.json);
  return {
    next: json,
    nextList,
    added,
    removed,
    checks: {
      schemaVersion: 1,
      providerRulesAtLeast: beforeCounts.providers,
      modelRulesAtLeast: beforeCounts.modelRules,
      selectedIds: [...nextList],
      requiredRuleIds: [...selected],
    },
  };
}

export async function mapPoolModels(
  service: ZcodePoolService,
  input: { poolId: string; models: string[] },
  options: WriteConfigOptions & { providerConfigPath?: string } = {},
): Promise<ZcodePoolMapResult> {
  const poolId = str(input.poolId).trim();
  if (!poolId) throw new ZcodePoolError(400, "poolId is required");
  if (!Array.isArray(input.models) || input.models.some((id) => typeof id !== "string")) {
    throw new ZcodePoolError(400, "models must be an array of strings");
  }
  const configPath = resolveZcodeProviderConfigPath(options.providerConfigPath);
  const snapshot = await buildZcodePoolsSnapshot(service, { providerConfigPath: configPath });
  const pool = snapshot.pools.find((item) => item.id === poolId);
  if (!pool) throw new ZcodePoolError(404, `找不到号池 ${poolId}`);
  const allowedIds = new Set(pool.models.map((model) => model.id));
  const selected = uniqueStrings(input.models);
  const invalid = selected.filter((modelId) => !allowedIds.has(modelId));
  if (invalid.length) {
    throw new ZcodePoolError(400, `以下模型不属于号池「${pool.name}」：${invalid.slice(0, 8).join(", ")}`);
  }
  const modelInfoById = new Map(pool.models.map((model) => [model.id, model]));

  return await withConfigWriteLock(async () => {
    const facts = readZcodeConfig(configPath);
    const patch = buildCodingHubMappingPatch(facts, allowedIds, selected, modelInfoById);
    const written = await writeConfigGuarded(configPath, facts, patch.next, patch.checks, options);
    const ledger = readLedger(service);
    ledger.version = 1;
    ledger.pools ??= {};
    ledger.pools[poolId] = { name: pool.name, models: [...selected] };
    writeLedger(service, ledger);
    return {
      ok: true as const,
      poolId,
      poolName: pool.name,
      added: patch.added,
      removed: patch.removed,
      selectedCount: selected.length,
      total: patch.nextList.length,
      backup: written.backup,
      configPath,
      logCheck: written.logCheck,
    };
  });
}

// ── 更新号池的上游模型 ──────────────────────────────────────────────────────

function modelIdOf(row: unknown): string {
  if (typeof row === "string") return row.trim();
  if (isRecord(row)) return str(row.id).trim();
  return "";
}

function inferAliasPrefix(mappings: Array<Record<string, unknown>>, fallbackName: string): string {
  const counts = new Map<string, number>();
  for (const mapping of mappings) {
    const alias = str(mapping.alias);
    const target = str(mapping.target);
    if (!alias || !target) continue;
    const suffix = `-${target}`;
    if (!alias.endsWith(suffix) || alias.length <= suffix.length) continue;
    const prefix = alias.slice(0, -suffix.length).replace(/-+$/g, "").trim();
    if (prefix) counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  let best = "";
  let bestCount = 0;
  for (const [prefix, count] of counts) {
    if (count > bestCount || (count === bestCount && prefix.localeCompare(best) < 0)) {
      best = prefix;
      bestCount = count;
    }
  }
  if (best) return best;
  const slug = fallbackName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "pool";
}

function uniqueAlias(
  candidate: string,
  target: string,
  providerId: string,
  used: Set<string>,
): string {
  if (!used.has(candidate.toLowerCase())) return candidate;
  const suffix = providerId.replace(/[^a-z0-9]/gi, "").slice(-4) || "pool";
  const withSuffix = `${candidate}-${suffix}`;
  if (!used.has(withSuffix.toLowerCase())) return withSuffix;
  for (let attempt = 2; attempt < 100; attempt += 1) {
    const next = `${withSuffix}-${attempt}`;
    if (!used.has(next.toLowerCase())) return next;
  }
  throw new ZcodePoolError(409, `无法为模型 ${target} 生成唯一别名`);
}

async function refreshCustomProvider(
  service: ZcodePoolService,
  providerId: string,
  provider: Record<string, unknown>,
): Promise<{ addedModels: string[]; removedModels: string[]; count: number; message: string }> {
  const fetchedRaw = await service.adapters.agent2api.fetchCustomModels(providerId);
  const fetched = uniqueStrings(Array.isArray(fetchedRaw.models) ? fetchedRaw.models.map(modelIdOf) : []);
  if (!fetched.length) {
    throw new ZcodePoolError(502, "上游返回 0 个模型，已保留原模型清单");
  }

  const existingModels = Array.isArray(provider.models) ? provider.models : [];
  const existingMappings = Array.isArray(provider.mappings)
    ? provider.mappings.filter((row): row is Record<string, unknown> => isRecord(row))
    : [];
  const oldById = new Map<string, unknown>();
  for (const row of existingModels) {
    const id = modelIdOf(row);
    if (id && !oldById.has(id)) oldById.set(id, row);
  }
  const oldIds = new Set(oldById.keys());
  const fetchedSet = new Set(fetched);
  const addedModels = fetched.filter((id) => !oldIds.has(id));
  const removedModels = [...oldIds].filter((id) => !fetchedSet.has(id));

  const nextModels: Array<Record<string, unknown>> = fetched.map((id) => {
    const previous = oldById.get(id);
    if (isRecord(previous)) {
      return { ...previous, id, enabled: previous.enabled !== false };
    }
    return { id, enabled: true, reasoning: "" };
  });

  let nextMappings: Array<Record<string, unknown>>;
  if (!existingMappings.length) {
    // 没有映射的自定义池按原样直接暴露模型；不擅自给它造别名。
    nextMappings = [];
  } else {
    nextMappings = existingMappings
      .filter((mapping) => {
        const target = str(mapping.target);
        return !target || !oldIds.has(target) || fetchedSet.has(target);
      })
      .map((mapping) => ({ ...mapping }));
  }
  const usedAliases = new Set(
    nextMappings.map((mapping) => str(mapping.alias).toLowerCase()).filter(Boolean),
  );
  if (existingMappings.length) {
    const prefix = inferAliasPrefix(existingMappings, str(provider.name) || providerId);
    for (const modelId of addedModels) {
      if (nextMappings.some((mapping) => str(mapping.target) === modelId)) continue;
      const alias = uniqueAlias(`${prefix}-${modelId}`, modelId, providerId, usedAliases);
      usedAliases.add(alias.toLowerCase());
      nextMappings.push({ alias, target: modelId, enabled: true, reasoning: "" });
    }
  }

  const modelsChanged = JSON.stringify(existingModels) !== JSON.stringify(nextModels);
  const mappingsChanged = JSON.stringify(existingMappings) !== JSON.stringify(nextMappings);
  if (modelsChanged || mappingsChanged) {
    await service.adapters.agent2api.setCustomModels(providerId, nextModels, nextMappings);
    const verified = await service.adapters.agent2api.customProviders().catch(() => []);
    const saved = verified.find((item) => str(item.id) === providerId);
    const savedIds = new Set((Array.isArray(saved?.models) ? saved!.models : []).map(modelIdOf).filter(Boolean));
    const missing = fetched.filter((id) => !savedIds.has(id));
    const staleKept = removedModels.filter((id) => savedIds.has(id));
    if (missing.length || staleKept.length) {
      // 回读不一致：尽量恢复写入前的整表，再向调用方报错。
      await service.adapters.agent2api.setCustomModels(providerId, existingModels as Array<Record<string, unknown>>, existingMappings)
        .catch(() => undefined);
      throw new ZcodePoolError(
        502,
        `号池模型写入后回读不一致（缺少：${missing.slice(0, 5).join(", ") || "无"}；未移除：${staleKept.slice(0, 5).join(", ") || "无"}）`,
      );
    }
  }
  return {
    addedModels,
    removedModels,
    count: nextModels.length,
    message: `已从上游同步 ${nextModels.length} 个模型（新增 ${addedModels.length}，移除 ${removedModels.length}）`,
  };
}

async function refreshNativeProvider(
  service: ZcodePoolService,
  providerId: string,
  providerName: string,
): Promise<{ message: string }> {
  const result = await service.adapters.agent2api.refreshModels({ providers: [providerId] });
  const rows = Array.isArray(result.results)
    ? result.results.filter((row): row is Record<string, unknown> => isRecord(row))
    : [];
  const row = rows.find((item) => str(item.provider) === providerId);
  if (row) {
    const status = str(row.status);
    const message = str(row.message);
    if (status === "failed") throw new ZcodePoolError(502, `更新号池模型失败：${message || "上游刷新失败"}`);
    if (status === "skipped") throw new ZcodePoolError(502, `更新号池模型被跳过：${message || "没有可用的目录账号"}`);
  }
  return {
    message: row
      ? `已刷新「${providerName}」的上游模型目录${str(row.message) ? `：${str(row.message)}` : ""}`
      : `已请求刷新「${providerName}」的上游模型目录`,
  };
}

export async function refreshPoolModels(
  service: ZcodePoolService,
  input: { poolId: string },
  options: { providerConfigPath?: string } = {},
): Promise<ZcodePoolRefreshResult> {
  const poolId = str(input.poolId).trim();
  if (!poolId) throw new ZcodePoolError(400, "poolId is required");
  const { engine, provider } = parsePoolId(poolId);
  if (engine === "builtin") {
    throw new ZcodePoolError(400, "内置入口没有可刷新的上游号池，无需更新");
  }
  const configPath = resolveZcodeProviderConfigPath(options.providerConfigPath);
  const snapshot = await buildZcodePoolsSnapshot(service, { providerConfigPath: configPath });
  const pool = snapshot.pools.find((item) => item.id === poolId);
  const beforeIds = new Set(pool?.models.filter((model) => model.available).map((model) => model.id) ?? []);
  const mappedBefore = pool?.models.filter((model) => model.mapped).map((model) => model.id) ?? [];

  let providerName = pool?.name ?? provider;
  let message = "";
  let addedModelIds: string[] = [];
  let removedModelIds: string[] = [];

  if (engine === "agent2api") {
    const customProviders = await service.adapters.agent2api.customProviders();
    const custom = customProviders.find((item) => str(item.id) === provider);
    if (custom) {
      providerName = str(custom.name) || providerName;
      const result = await refreshCustomProvider(service, provider, custom);
      addedModelIds = result.addedModels;
      removedModelIds = result.removedModels;
      message = result.message;
    } else {
      const optionsList = await service.adapters.agent2api.providerOptions().catch(() => []);
      const native = optionsList.find((item) => str(item.id) === provider);
      if (!native && !pool) throw new ZcodePoolError(404, `找不到 Agent2API 号池 ${provider}`);
      providerName = str(native?.label) || providerName;
      const result = await refreshNativeProvider(service, provider, providerName);
      message = result.message;
    }
  } else {
    const magpieAccounts = await service.adapters.magpie.accounts().catch(() => []);
    const account = magpieAccounts.find((item) => str(item.engineId) === provider);
    if (!account && !pool) throw new ZcodePoolError(404, `找不到 Magpie 号池 ${provider}`);
    providerName = str(account?.name) || providerName;
    const refreshed = await service.adapters.magpie.refreshProviderModels(provider);
    const count = typeof refreshed.count === "number" && Number.isFinite(refreshed.count)
      ? `，共 ${refreshed.count} 个模型`
      : "";
    message = `已刷新「${providerName}」的上游模型目录${count}`;
  }

  service.refreshEngineCatalog();
  const afterModels = await service.mergedModels();
  const afterIds = new Set<string>();
  for (const model of afterModels) {
    const id = str(model.id);
    if (!id) continue;
    const identity = poolIdentityForModel(model);
    if (identity.engine === engine && identity.provider === provider) afterIds.add(id);
  }
  const added = [...afterIds].filter((id) => !beforeIds.has(id)).sort((a, b) => a.localeCompare(b));
  const removed = [...beforeIds].filter((id) => !afterIds.has(id)).sort((a, b) => a.localeCompare(b));

  // 刷新可能淘汰已映射模型：把已知归属补进台账，后续界面能把它显示在该号池的
  // 「已下线但仍映射」行里（不会丢失 pool 归属）。
  const ledger = readLedger(service);
  const selectedSet = new Set(snapshot.codingHubModels);
  const mappedAfter = [...afterIds].filter((id) => selectedSet.has(id));
  const knownForPool = new Set([
    ...ledgerEntryModels(ledger.pools?.[poolId]),
    ...mappedBefore,
    ...mappedAfter,
  ]);
  if (pool || knownForPool.size) {
    ledger.version = 1;
    ledger.pools ??= {};
    ledger.pools[poolId] = { name: providerName, models: [...knownForPool] };
    writeLedger(service, ledger);
  }

  return {
    ok: true,
    poolId,
    poolName: providerName,
    engine,
    provider,
    added,
    removed,
    count: afterIds.size,
    message: message
      + (added.length ? `；新增 ${added.length} 个入口` : "")
      + (removed.length ? `；移除 ${removed.length} 个入口` : ""),
  };
}

// ── 路由 ────────────────────────────────────────────────────────────────────

export function registerZcodePoolRoutes(
  app: FastifyInstance,
  service: ZcodePoolService,
  options: { providerConfigPath?: string; waitMs?: number } = {},
): void {
  app.get("/api/zcode-pools", async (_request, reply) => {
    try {
      return await buildZcodePoolsSnapshot(service, { providerConfigPath: options.providerConfigPath });
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/zcode-pools/refresh", async (request, reply) => {
    try {
      const body = parseBody(request);
      return await refreshPoolModels(
        service,
        { poolId: str(body.poolId) },
        { providerConfigPath: options.providerConfigPath },
      );
    } catch (error) {
      sendError(reply, error);
    }
  });

  app.post("/api/zcode-pools/map", async (request, reply) => {
    try {
      const body = parseBody(request);
      if (!Array.isArray(body.models) || body.models.some((id) => typeof id !== "string")) {
        return reply.code(400).send({ error: "models must be an array of strings" });
      }
      return await mapPoolModels(
        service,
        { poolId: str(body.poolId), models: body.models as string[] },
        { providerConfigPath: options.providerConfigPath, waitMs: options.waitMs },
      );
    } catch (error) {
      sendError(reply, error);
    }
  });
}
