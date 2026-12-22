/** 号池模型面板的 API 客户端：同源 Cookie、禁止缓存、服务端错误文本优先。 */

export type ZcodePoolEngine = "agent2api" | "magpie" | "builtin";

export interface ZcodePoolModel {
  id: string;
  name?: string;
  kind?: string;
  ownedBy?: string;
  supportsReasoning?: boolean;
  reasoningLevels?: string[];
  inputModalities?: string[];
  outputModalities?: string[];
  mapped: boolean;
  available: boolean;
  reason?: string;
}

export interface ZcodePool {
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
  ok: boolean;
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
  ok: boolean;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

async function requestJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
    ...options,
  });
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    throw new Error("服务响应格式异常，请稍后重试");
  }
  if (!isRecord(data)) {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    throw new Error("服务响应格式异常，请稍后重试");
  }
  if (!response.ok) {
    const message = typeof data.error === "string" && data.error ? data.error : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data as T;
}

function parseModel(value: unknown): ZcodePoolModel | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return null;
  return {
    id: value.id,
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(typeof value.kind === "string" ? { kind: value.kind } : {}),
    ...(typeof value.ownedBy === "string" ? { ownedBy: value.ownedBy } : {}),
    ...(typeof value.supportsReasoning === "boolean" ? { supportsReasoning: value.supportsReasoning } : {}),
    ...(Array.isArray(value.reasoningLevels) ? { reasoningLevels: stringArray(value.reasoningLevels) } : {}),
    ...(Array.isArray(value.inputModalities) ? { inputModalities: stringArray(value.inputModalities) } : {}),
    ...(Array.isArray(value.outputModalities) ? { outputModalities: stringArray(value.outputModalities) } : {}),
    mapped: value.mapped === true,
    available: value.available !== false,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
  };
}

function parsePool(value: unknown): ZcodePool | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") return null;
  const engine = value.engine === "agent2api" || value.engine === "magpie" || value.engine === "builtin"
    ? value.engine
    : "builtin";
  const models = Array.isArray(value.models)
    ? value.models.map(parseModel).filter((item): item is ZcodePoolModel => Boolean(item))
    : [];
  return {
    id: value.id,
    engine,
    provider: typeof value.provider === "string" ? value.provider : "",
    name: value.name,
    modelCount: typeof value.modelCount === "number" ? value.modelCount : models.length,
    availableCount: typeof value.availableCount === "number" ? value.availableCount : models.filter((m) => m.available).length,
    mappedCount: typeof value.mappedCount === "number" ? value.mappedCount : models.filter((m) => m.mapped).length,
    canRefresh: value.canRefresh === true,
    models,
  };
}

function parseSnapshot(value: unknown): ZcodePoolsSnapshot {
  if (!isRecord(value)) throw new Error("响应格式异常");
  return {
    generatedAt: typeof value.generatedAt === "number" ? value.generatedAt : Date.now(),
    configPath: typeof value.configPath === "string" ? value.configPath : "",
    codingHubModels: stringArray(value.codingHubModels),
    selectedCount: typeof value.selectedCount === "number" ? value.selectedCount : 0,
    providerRuleCount: typeof value.providerRuleCount === "number" ? value.providerRuleCount : 0,
    modelRuleCount: typeof value.modelRuleCount === "number" ? value.modelRuleCount : 0,
    pools: Array.isArray(value.pools)
      ? value.pools.map(parsePool).filter((item): item is ZcodePool => Boolean(item))
      : [],
    notes: stringArray(value.notes),
  };
}

export async function fetchZcodePools(signal?: AbortSignal): Promise<ZcodePoolsSnapshot> {
  return parseSnapshot(await requestJson<unknown>("/api/zcode-pools", signal ? { signal } : {}));
}

export async function refreshZcodePool(poolId: string, signal?: AbortSignal): Promise<ZcodePoolRefreshResult> {
  const data = await requestJson<Record<string, unknown>>("/api/zcode-pools/refresh", {
    method: "POST",
    body: JSON.stringify({ poolId }),
    ...(signal ? { signal } : {}),
  });
  return {
    ok: data.ok === true,
    poolId: typeof data.poolId === "string" ? data.poolId : poolId,
    poolName: typeof data.poolName === "string" ? data.poolName : poolId,
    engine: data.engine === "agent2api" || data.engine === "magpie" || data.engine === "builtin" ? data.engine : "builtin",
    provider: typeof data.provider === "string" ? data.provider : "",
    added: stringArray(data.added),
    removed: stringArray(data.removed),
    count: typeof data.count === "number" ? data.count : 0,
    message: typeof data.message === "string" ? data.message : "",
  };
}

export async function mapZcodePool(poolId: string, models: string[], signal?: AbortSignal): Promise<ZcodePoolMapResult> {
  const data = await requestJson<Record<string, unknown>>("/api/zcode-pools/map", {
    method: "POST",
    body: JSON.stringify({ poolId, models }),
    ...(signal ? { signal } : {}),
  });
  const logCheck = isRecord(data.logCheck) ? data.logCheck : {};
  return {
    ok: data.ok === true,
    poolId: typeof data.poolId === "string" ? data.poolId : poolId,
    poolName: typeof data.poolName === "string" ? data.poolName : poolId,
    added: stringArray(data.added),
    removed: stringArray(data.removed),
    selectedCount: typeof data.selectedCount === "number" ? data.selectedCount : models.length,
    total: typeof data.total === "number" ? data.total : 0,
    backup: typeof data.backup === "string" ? data.backup : "",
    configPath: typeof data.configPath === "string" ? data.configPath : "",
    logCheck: {
      log: typeof logCheck.log === "string" ? logCheck.log : "",
      available: logCheck.available === true,
      before: typeof logCheck.before === "number" ? logCheck.before : 0,
      after: typeof logCheck.after === "number" ? logCheck.after : 0,
    },
  };
}
