/**
 * 泄漏查询（leak-check）专用 API 模块——刻意不并入共享 `api.ts`。
 *
 * 这组接口的隐私约束更强，单独成模块便于审计：
 * - 只访问控制面本机代理（/api/leak-check/*），查询永远不会发给任何第三方；
 * - 请求固定 `cache: "no-store"`，任何结果都不进缓存、不进 localStorage /
 *   sessionStorage、不留查询历史（模块内没有任何持久化调用）；
 * - 查询请求的 `authorized: true` 必须由面板上的显式授权勾选产生，本模块只做
 *   透传，不代替用户授权。
 *
 * 服务端契约：
 * - GET  /api/leak-check/status → 状态 / 限额 / 隐私声明
 * - POST /api/leak-check/query  → body { q, authorized: true }，返回脱敏命中结果
 * - 错误统一为 { error: string }，HTTP 非 2xx
 */

export type LeakCheckQueryType = "phone" | "email" | "id" | "qq";

export interface LeakCheckLimits {
  maxDepth: number;
  maxRecords: number;
  queriesPerMinute: number;
}

export interface LeakCheckPrivacy {
  localOnly: boolean;
  maskedOnly: boolean;
  queryHistory: boolean;
}

export interface LeakCheckStatus {
  state: "ready" | "unconfigured" | "error";
  configured: boolean;
  ready: boolean;
  message: string;
  version: string;
  upstream: string;
  supportedTypes: LeakCheckQueryType[];
  gatewayEnabled: boolean;
  limits: LeakCheckLimits;
  privacy: LeakCheckPrivacy;
}

/** 结果字段分组：服务端保证全部是脱敏后的文本（source 为来源说明文本）。 */
export type LeakCheckFieldKey =
  | "id"
  | "name"
  | "receiver"
  | "nickname"
  | "phone"
  | "address"
  | "car"
  | "email"
  | "qq"
  | "weibo"
  | "contact"
  | "company"
  | "source";

export type LeakCheckFields = Record<LeakCheckFieldKey, string[]>;

export interface LeakCheckQueryResult {
  type: LeakCheckQueryType;
  queryMasked: string;
  matched: boolean;
  recordCount: number;
  truncated: boolean;
  depthReached: number;
  fields: LeakCheckFields;
}

export interface LeakCheckQueryInput {
  q: string;
  /** 必须由 UI 的显式授权勾选产生；服务端只接受 true。 */
  authorized: boolean;
}

async function leakCheckRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    ...init,
  });
  const data = (await response.json().catch(() => ({}))) as (T & { error?: string }) | undefined;
  if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
  return data as T;
}

/** 读取泄漏查询状态（库是否就绪、限额、隐私声明、网关开关）。 */
export function leakCheckStatus(signal?: AbortSignal): Promise<LeakCheckStatus> {
  return leakCheckRequest<LeakCheckStatus>("/api/leak-check/status", signal ? { signal } : {});
}

/**
 * 发起一次泄漏查询。`input.authorized` 必须来自面板的显式勾选；
 * 返回结果只含脱敏字段与来源文本，面板不做任何还原。
 */
export function leakCheckQuery(input: LeakCheckQueryInput, signal?: AbortSignal): Promise<LeakCheckQueryResult> {
  return leakCheckRequest<LeakCheckQueryResult>("/api/leak-check/query", {
    method: "POST",
    body: JSON.stringify({ q: input.q, authorized: input.authorized }),
    ...(signal ? { signal } : {}),
  });
}

/**
 * 根据查询内容自动推断类型：手机号 / 邮箱 / 证件号 / QQ。
 * 推断不出返回 null，由服务端判定；本函数纯本地字符串判断，不发请求。
 */
export function inferLeakQueryType(raw: string): LeakCheckQueryType | null {
  if (raw.length > 254 || /[\x00-\x1f\x7f]/.test(raw)) return null;
  const q = raw.trim();
  if (/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(q)) return "email";
  const cleaned = q.replace(/[ \-()]/g, "");
  if (/^(?:1\d{10}|\+\d{6,15})$/.test(cleaned)) return "phone";
  if (/^(?:\d{17}[\dXx]|[A-Za-z][12]\d{8})$/.test(cleaned)) return "id";
  if (/^\d{5,11}$/.test(cleaned)) return "qq";
  return null;
}
