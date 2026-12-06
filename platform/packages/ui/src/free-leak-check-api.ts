/**
 * 在线免费泄漏查询（opt-in）专用 API 模块——刻意独立成文件，不并入共享 `api.ts`，
 * 与本地库的 `leak-check-api.ts` 相互独立，便于单独审计。
 *
 * 隐私与授权约束（模块层保证）：
 * - 状态接口 `/api/leak-check/online/status` 只读控制面静态本地配置，不会触发任何上游调用；
 * - 查询请求必须携带 `authorized: true` 与 `externalConsent: true`，两者都必须由面板上的
 *   显式勾选产生（默认不勾选），本模块只做透传，绝不代替用户授权；
 * - 固定 `cache: "no-store"`，模块内没有任何 localStorage / sessionStorage / URL / 日志
 *   持久化调用，查询内容只存在于内存；
 * - 密码检查只允许发送 SHA-1 的前 5 位十六进制前缀；完整密码、完整哈希与后缀永远不出
 *   浏览器（后缀比对在面板本机完成）。
 *
 * 服务端契约（由服务端实现）：
 * - GET  /api/leak-check/online/status   → 来源清单（披露文本 + 出站文档链接）+ 限流说明
 * - POST /api/leak-check/online/query    → body 恰为 { q, providers, authorized: true, externalConsent: true }
 * - POST /api/leak-check/online/password → body 恰为 { prefix, authorized: true, externalConsent: true }，
 *   返回 k-匿名区间（换行分隔的 `SHA1后缀:次数`），由面板本机比对
 * - 错误统一为 { error: string }，HTTP 非 2xx
 */

export type FreeLeakProviderId = "xposedornot" | "leakcheck";

export interface FreeLeakSourceInfo {
  id: FreeLeakProviderId;
  name: string;
  /** 由服务端配置决定；本面板不启用、不绕过被停用的来源。 */
  enabled: boolean;
  free: boolean;
  requiresKey: boolean;
  /** 服务方披露文本（提交内容形式、上游可见信息、配额与启用条件），面板提交前原样展示。 */
  disclosure: string;
  /** 该服务官方出站文档链接；面板以 target="_blank" rel="noreferrer" 展示。 */
  documentation: string;
}

export interface FreeLeakPasswordInfo {
  id: "hibp-passwords";
  name: string;
  enabled: boolean;
  free: boolean;
  requiresKey: boolean;
  disclosure: string;
  documentation: string;
}

export interface FreeLeakCheckStatus {
  providers: FreeLeakSourceInfo[];
  password: FreeLeakPasswordInfo;
  queriesPerMinute: number;
  message: string;
}

export interface FreeLeakQueryInput {
  q: string;
  /** 只包含已启用且被用户显式勾选的来源 id。 */
  providers: FreeLeakProviderId[];
  /** 必须由面板显式勾选产生；服务端只接受 true。 */
  authorized: true;
  /** 必须由面板显式勾选产生（同意按披露说明外发到所选第三方）；服务端只接受 true。 */
  externalConsent: true;
}

export type FreeLeakSourceState = "matched" | "not-found" | "error";

export interface FreeLeakBreach {
  name: string;
  /** 泄漏日期（YYYY-MM 或服务端返回格式），原样展示。 */
  date?: string;
}

export interface FreeLeakSourceResult {
  provider: FreeLeakProviderId;
  name: string;
  state: FreeLeakSourceState;
  breaches: FreeLeakBreach[];
  message: string;
}

export interface FreeLeakQueryResult {
  /** 服务端脱敏后的查询词，面板只展示该值。 */
  queryMasked: string;
  /** 本次查询的发起时间；不是数据更新时间，面板展示时必须注明。 */
  checkedAt: string;
  /** false 表示有来源异常或未完成，结论不完整。 */
  complete: boolean;
  /** null 表示无法给出整体结论（如部分来源异常）。 */
  matched: boolean | null;
  sources: FreeLeakSourceResult[];
  disclaimer: string;
}

export interface FreeLeakPasswordInput {
  /** SHA-1 十六进制的前 5 位（大写）。完整密码 / 完整哈希 / 后缀一律不出浏览器。 */
  prefix: string;
  /** 必须由面板显式勾选产生；服务端只接受 true。 */
  authorized: true;
  /** 必须由面板显式勾选产生；服务端只接受 true。 */
  externalConsent: true;
}

export interface FreeLeakPasswordResult {
  provider: "hibp-passwords";
  /** 本次查询的发起时间；不是数据更新时间。 */
  checkedAt: string;
  /** 换行分隔的 `SHA1后缀(35位十六进制):出现次数` 列表（k-匿名区间），由面板本机比对。 */
  range: string;
}

async function freeLeakRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    cache: "no-store",
    headers,
  });
  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new Error(response.ok ? "在线查询服务响应格式异常，请稍后重试" : `HTTP ${response.status}`);
  }
  const object = data !== null && typeof data === "object" && !Array.isArray(data) ? data : undefined;
  if (!response.ok) {
    const message = object && "error" in object && typeof object.error === "string" ? object.error : `HTTP ${response.status}`;
    throw new Error(message);
  }
  if (!object) throw new Error("在线查询服务响应格式异常，请稍后重试");
  return object as T;
}

/** 读取在线免费查询状态（来源清单 / 披露文本 / 文档链接 / 限流）。纯静态本地状态，不触发上游。 */
export function freeLeakCheckStatus(signal?: AbortSignal): Promise<FreeLeakCheckStatus> {
  return freeLeakRequest<FreeLeakCheckStatus>("/api/leak-check/online/status", signal ? { signal } : {});
}

/**
 * 发起一次在线邮箱泄漏查询。`authorized` / `externalConsent` 必须来自面板的显式勾选；
 * 请求体恰为 { q, providers, authorized: true, externalConsent: true }，不带任何其他字段。
 */
export function freeLeakCheckQuery(input: FreeLeakQueryInput, signal?: AbortSignal): Promise<FreeLeakQueryResult> {
  if (input.authorized !== true || input.externalConsent !== true) {
    return Promise.reject(new Error("请先明确确认自查授权与外部传输同意"));
  }
  return freeLeakRequest<FreeLeakQueryResult>("/api/leak-check/online/query", {
    method: "POST",
    body: JSON.stringify({
      q: input.q,
      providers: input.providers,
      authorized: input.authorized,
      externalConsent: input.externalConsent,
    }),
    ...(signal ? { signal } : {}),
  });
}

const PASSWORD_PREFIX_PATTERN = /^[0-9A-F]{5}$/;

/** 服务端只接受 5 位大写十六进制前缀；发送前先本地校验，防止任何多余内容出站。 */
export function isPasswordPrefixValid(prefix: string): boolean {
  return PASSWORD_PREFIX_PATTERN.test(prefix);
}

/**
 * 取回 k-匿名密码区间。请求体恰为 { prefix, authorized: true, externalConsent: true }；
 * 前缀不合法时直接拒绝，不发出任何请求。后缀比对由面板用 countPasswordSuffixMatches 本机完成。
 */
export function freeLeakPasswordRange(
  input: FreeLeakPasswordInput,
  signal?: AbortSignal,
): Promise<FreeLeakPasswordResult> {
  if (input.authorized !== true || input.externalConsent !== true) {
    return Promise.reject(new Error("请先明确确认自查授权与外部传输同意"));
  }
  if (!isPasswordPrefixValid(input.prefix)) {
    return Promise.reject(new Error("密码前缀必须是 SHA-1 的 5 位大写十六进制前缀"));
  }
  return freeLeakRequest<FreeLeakPasswordResult>("/api/leak-check/online/password", {
    method: "POST",
    body: JSON.stringify({ prefix: input.prefix, authorized: input.authorized, externalConsent: input.externalConsent }),
    ...(signal ? { signal } : {}),
  });
}

const textEncoder = new TextEncoder();

/**
 * 计算 UTF-8 编码文本的 SHA-1（WebCrypto），返回大写十六进制。
 * 仅在浏览器内存中使用：完整哈希只用于本机比对后缀，绝不会出现在请求体
 * （请求体只允许带走前 5 位前缀）、URL、存储或日志里。
 */
export async function sha1HexUpper(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", textEncoder.encode(text));
  return (
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

/**
 * 在 k-匿名区间文本（换行分隔的 `后缀:次数`）中本机比对指定后缀，纯字符串解析、不发任何请求。
 * 返回该后缀的出现次数；有效区间中不在列表才返回 0。容忍 CRLF、行首尾空白与大小写差异，
 * 格式异常、重复后缀与空响应一律报错，不得冒充未命中。
 */
export function countPasswordSuffixMatches(range: string, suffix: string): number {
  const wanted = suffix.trim().toUpperCase();
  if (!/^[A-F0-9]{35}$/.test(wanted) || !range.trim()) {
    throw new Error("密码数据源响应格式异常，不能据此判断密码安全");
  }

  const entries = new Map<string, number>();
  for (const line of range.split(/\r?\n/)) {
    const entry = line.trim();
    if (!entry) continue;
    const match = /^([A-Fa-f0-9]{35}):(\d{1,12})$/.exec(entry);
    if (!match) throw new Error("密码数据源响应格式异常，不能据此判断密码安全");
    const count = Number(match[2]);
    if (!Number.isSafeInteger(count) || entries.has(match[1]!.toUpperCase())) {
      throw new Error("密码数据源响应格式异常，不能据此判断密码安全");
    }
    entries.set(match[1]!.toUpperCase(), count);
  }
  return entries.get(wanted) ?? 0;
}
