import type { WorkBoardCatalog, WorkBoardEngine } from "./api.js";

/** 定向实测结果：available=false 也不代表实测失败，两者语义独立。 */
export interface ProbeResult {
  ok: boolean;
  status: number | null;
  ms: number;
  checkedAt: number;
  message: string;
  preview?: string;
}

/** 一条「账号 × 模型」发布记录。 */
export interface Publication {
  id: string;
  engine: string;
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

export interface AccountModelsResponse {
  catalog: WorkBoardCatalog;
  publications: Publication[];
  managedOnly: boolean;
  notes: string[];
}

export interface AccountModelsSnapshot extends AccountModelsResponse {}

export interface TestAccountModelInput {
  engine: WorkBoardEngine;
  accountId: string;
  model: string;
}

export interface UpdatePublicationInput {
  engine: WorkBoardEngine;
  accountId: string;
  model: string;
  enabled: boolean;
}

export interface UpdatePublicationResult {
  ok: boolean;
  publication?: Publication;
  probe?: ProbeResult | null;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageFrom(error: unknown): string {
  return typeof error === "string" && error ? error : "服务响应格式异常";
}

/**
 * 合同自建 JSON fetch client：same-origin cookie、分块防缓存、显式 JSON 头。
 * 成功但非 JSON / 非对象一律报错；失败时优先服务端 error 文本，否则回退 HTTP 状态。
 */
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
    const payload = data as T & { error?: unknown };
    throw new Error(typeof payload.error === "string" && payload.error ? payload.error : `HTTP ${response.status}`);
  }
  return data as T;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value) throw new Error(`响应缺少 ${field}`);
  return value;
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`响应缺少 ${field}`);
  return value;
}

function parseProbe(value: unknown): ProbeResult {
  const record = requireRecord(value, "lastProbe");
  return {
    ok: record.ok === true,
    status: typeof record.status === "number" ? record.status : null,
    ms: typeof record.ms === "number" ? record.ms : 0,
    checkedAt: typeof record.checkedAt === "number" ? record.checkedAt : 0,
    message: typeof record.message === "string" ? record.message : "",
    ...(typeof record.preview === "string" ? { preview: record.preview } : {}),
  };
}

function parsePublication(value: unknown): Publication {
  const record = requireRecord(value, "publication");
  return {
    id: requireString(record.id, "publication.id"),
    engine: requireString(record.engine, "publication.engine"),
    accountId: requireString(record.accountId, "publication.accountId"),
    provider: requireString(record.provider, "publication.provider"),
    accountName: requireString(record.accountName, "publication.accountName"),
    model: requireString(record.model, "publication.model"),
    alias: requireString(record.alias, "publication.alias"),
    gatewayModel: requireString(record.gatewayModel, "publication.gatewayModel"),
    scope:
      record.scope === "account" || record.scope === "provider" || record.scope === "model"
        ? record.scope
        : "account",
    enabled: record.enabled === true,
    verifiedAt: typeof record.verifiedAt === "number" ? record.verifiedAt : null,
    lastProbe: isRecord(record.lastProbe) ? parseProbe(record.lastProbe) : null,
  };
}

function parseResponse(value: unknown): AccountModelsResponse {
  const record = requireRecord(value, "response");
  const catalog = requireRecord(record.catalog, "catalog");
  if (!Array.isArray(catalog.accounts)) throw new Error("响应 catalog.accounts 缺失");
  const publications = Array.isArray(record.publications)
    ? record.publications.map(parsePublication)
    : [];
  return {
    catalog: catalog as unknown as WorkBoardCatalog,
    publications,
    managedOnly: record.managedOnly === true,
    notes: Array.isArray(record.notes) ? (record.notes.filter((n) => typeof n === "string") as string[]) : [],
  };
}

/** 拉取全部账号模型目录 + 当前发布快照。失败抛错，调用方保留上次快照。 */
export function fetchAccountModels(signal?: AbortSignal): Promise<AccountModelsResponse> {
  return requestJson<unknown>("/api/account-models", signal ? { signal } : {}).then(parseResponse);
}

/** 单条定向实测：仅按需触发，不自动探活全池。 */
export function testAccountModel(
  input: TestAccountModelInput,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  return requestJson<unknown>("/api/account-models/test", {
    method: "POST",
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  }).then((data) => {
    const record = requireRecord(data, "probe");
    return {
      ok: record.ok === true,
      status: typeof record.status === "number" ? record.status : null,
      ms: typeof record.ms === "number" ? record.ms : 0,
      checkedAt: typeof record.checkedAt === "number" ? record.checkedAt : 0,
      message: typeof record.message === "string" ? record.message : "",
      ...(typeof record.preview === "string" ? { preview: record.preview } : {}),
    };
  });
}

/**
 * 写入目标发布状态。enable 时后端自动先定向实测再发布，
 * 因此 HTTP 200 仍可能 ok:false——调用方必须检查 ok 字段，不能只看 fetch fulfilled。
 */
export function updatePublication(
  input: UpdatePublicationInput,
  signal?: AbortSignal,
): Promise<UpdatePublicationResult> {
  return requestJson<unknown>("/api/account-models/publication", {
    method: "PUT",
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  }).then((data) => {
    const record = requireRecord(data, "publication-result");
    const result: UpdatePublicationResult = { ok: record.ok === true };
    if (isRecord(record.publication)) result.publication = parsePublication(record.publication);
    if (isRecord(record.probe)) result.probe = parseProbe(record.probe);
    if (typeof record.error === "string" && record.error) result.error = record.error;
    return result;
  });
}

/**
 * 恢复自动：清掉一个模型的全部映射记录并删掉引擎里的映射组。之后网关不再限定
 * 这个模型由哪些账号服务（托管模式下则按白名单，没勾选过就不放行）。
 */
export function resetAccountModelMapping(
  input: { engine: string; model: string },
  signal?: AbortSignal,
): Promise<{ ok: boolean; removed: number; error?: string }> {
  return requestJson<unknown>("/api/account-models/mapping/reset", {
    method: "POST",
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  }).then((data) => {
    const record = requireRecord(data, "mapping-reset-result");
    return {
      ok: record.ok === true,
      removed: typeof record.removed === "number" ? record.removed : 0,
      ...(typeof record.error === "string" && record.error ? { error: record.error } : {}),
    };
  });
}

/** managedOnly 全局开关：开启后网关目录/调用仅放行已发布模型。 */
export function updateAccountModelSettings(
  managedOnly: boolean,
  signal?: AbortSignal,
): Promise<{ ok: boolean; managedOnly: boolean }> {
  return requestJson<unknown>("/api/account-models/settings", {
    method: "PUT",
    body: JSON.stringify({ managedOnly }),
    ...(signal ? { signal } : {}),
  }).then((data) => {
    const record = requireRecord(data, "settings-result");
    return { ok: record.ok === true, managedOnly: record.managedOnly === true };
  });
}

export { messageFrom };
