/**
 * Arena 独立操作面板的纯逻辑：校验、请求体构造、结果整理、安全错误提取。
 *
 * 不依赖 React / DOM / fetch，可直接用 node:test 验证。
 * 敏感材料（平台 Token / Cookie / cx / 验证码）只以参数形式短暂传入，本模块不保存。
 */

/** 宽松 UUID 形状：调用方必须提供当前已有会话/消息的真实 ID。 */
export const ARENA_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 浏览器中继不接收站点会话材料；直连模式保持原有手动填写流程。 */
export type ArenaTransport = "browser" | "direct";

/** 与 ArenaClient 的上游提示词上限保持一致，浏览器模式在本地提前拦截。 */
export const ARENA_MAX_PROMPT_CHARS = 100_000;

/**
 * 中继状态由 broker 的四个字段推导：
 * disconnected / idle（已连接空闲）/ waiting（等待浏览器）/ confirmed（broker 已确认）/
 * unknown（响应形状不合法，不推断为已连接）。
 */
export type ArenaBrowserRelayState = "disconnected" | "idle" | "waiting" | "confirmed" | "unknown";

export interface ArenaDraft {
  platformToken: string;
  conversationId: string;
  userMessageId: string;
  modelAMessageId: string;
  modelBMessageId: string;
  userContent: string;
  cookie: string;
  cx: string;
  recaptchaV3Token: string;
}

export interface ArenaChannelView {
  text: string;
  finishReason: string;
  metadata: unknown;
}

export interface ArenaResultView {
  id: string;
  a: ArenaChannelView;
  b: ArenaChannelView;
  events: unknown[];
}

export function isUuid(value: string): boolean {
  return ARENA_UUID_RE.test(value.trim());
}

/**
 * cx 既可以是 JSON 对象，也可以是 opaque 字符串。
 * 能解析成对象就按对象发送；否则原样保留用户输入（含引号）作为不透明字符串。
 */
export function parseCx(raw: string): unknown {
  const value = raw.trim();
  if (!value) return "";
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed !== null && typeof parsed === "object") return parsed;
  } catch {
    // opaque 字符串：解析失败即视为普通文本
  }
  return raw;
}

/** 提交前的纯校验；不接触网络、不写日志、不保存任何输入。 */
export function validateArenaDraft(
  draft: ArenaDraft,
  sideEffectsAllowed: boolean,
  transport: ArenaTransport = "direct",
): string[] {
  const errors: string[] = [];
  if (!draft.platformToken.trim()) errors.push("请填写平台 Token（网关凭据，不是管理员 Cookie）");

  // 浏览器中继使用正常登录的站点页面；本页不接触会话与 challenge 材料。
  if (transport === "browser") {
    if (!draft.userContent.trim()) errors.push("用户提示词不能为空");
    if (draft.userContent.length > ARENA_MAX_PROMPT_CHARS) {
      errors.push(`用户提示词不能超过 ${ARENA_MAX_PROMPT_CHARS} 字符`);
    }
    if (!sideEffectsAllowed) errors.push("必须每次手动勾选「本次允许副作用」才能提交");
    return errors;
  }

  const ids: Array<[string, string]> = [
    ["会话 ID", draft.conversationId],
    ["用户消息 ID", draft.userMessageId],
    ["A 通道消息 ID", draft.modelAMessageId],
    ["B 通道消息 ID", draft.modelBMessageId],
  ];
  for (const [label, value] of ids) {
    if (!isUuid(value)) errors.push(`${label}必须是 UUID（请填当前已有会话/消息的真实 ID）`);
  }
  const filled = ids.map(([, value]) => value.trim()).filter(Boolean).map((value) => value.toLowerCase());
  if (new Set(filled).size !== filled.length) errors.push("四个 ID 必须互不相同");

  if (!draft.userContent.trim()) errors.push("用户提示词不能为空");
  if (!draft.cookie.trim()) errors.push("请填写站点 Cookie");
  if (!draft.cx.trim()) errors.push("请填写 cx（JSON 对象或 opaque 字符串）");
  if (!draft.recaptchaV3Token.trim()) errors.push("请填写 reCAPTCHA v3 Token");
  if (!sideEffectsAllowed) errors.push("必须每次手动勾选「本次允许副作用」才能提交");
  return errors;
}

/**
 * 构造 POST /gw/arena/evaluations 请求体。
 * 直连模式（默认）保持原有字节形状；浏览器模式不携带任何站点会话材料、
 * 会话/消息 ID 或平台 Token，只交提示词与副作用授权。
 * allowSideEffects/stream 固定为 true/false；consent 由调用方在调用本函数前消费。
 */
export function buildArenaRequestBody(
  draft: ArenaDraft,
  transport: ArenaTransport = "direct",
): Record<string, unknown> {
  if (transport === "browser") {
    return {
      transport: "browser",
      allowSideEffects: true,
      userMessage: { content: draft.userContent },
      stream: false,
    };
  }

  return {
    id: draft.conversationId.trim(),
    userMessageId: draft.userMessageId.trim(),
    modelAMessageId: draft.modelAMessageId.trim(),
    modelBMessageId: draft.modelBMessageId.trim(),
    userMessage: { content: draft.userContent },
    session: {
      cookie: draft.cookie,
      cx: parseCx(draft.cx),
      recaptchaV3Token: draft.recaptchaV3Token,
    },
    allowSideEffects: true,
    stream: false,
  };
}

/**
 * broker 状态契约是布尔字段 { connected, pending, submitted, expiresAt }，
 * 不是字符串状态。形状不合法一律 unknown；submitted 只表示 broker 已确认任务，
 * 不代表网页已经发送。优先级：submitted > pending > connected > disconnected。
 */
export function parseBrowserRelayStatus(raw: unknown): ArenaBrowserRelayState {
  if (!raw || typeof raw !== "object") return "unknown";
  const record = raw as Record<string, unknown>;
  const { connected, pending, submitted, expiresAt } = record;
  if (typeof connected !== "boolean" || typeof pending !== "boolean" || typeof submitted !== "boolean") {
    return "unknown";
  }
  if (expiresAt !== null && typeof expiresAt !== "number") return "unknown";
  if (submitted) return "confirmed";
  if (pending) return "waiting";
  if (connected) return "idle";
  return "disconnected";
}

/** 一次性授权闸门：勾选一次只能用一次，读过后立即失效，防止重复提交复用旧授权。 */
export class ConsentGate {
  private granted = false;

  grant(value: boolean): void {
    this.granted = value;
  }

  get isGranted(): boolean {
    return this.granted;
  }

  consume(): boolean {
    if (!this.granted) return false;
    this.granted = false;
    return true;
  }
}

/** 只取服务端给出的安全错误文案，绝不拼接请求体 / Token / Cookie。 */
export function arenaSafeError(data: unknown, status: number): string {
  const fallback = `HTTP ${status}`;
  if (!data || typeof data !== "object") return fallback;
  const root = data as Record<string, unknown>;
  const error = root.error;
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error === "object") {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  const message = root.message;
  if (typeof message === "string" && message.trim()) return message.trim();
  return fallback;
}

/** 结果按字段容错整理；缺失字段不猜测真实模型身份，只给占位文案。 */
export function normalizeArenaResult(raw: unknown): ArenaResultView {
  const root = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const channels = (root.channels && typeof root.channels === "object" ? root.channels : {}) as Record<string, unknown>;

  const channel = (key: "a" | "b"): ArenaChannelView => {
    const value = channels[key];
    const record = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    return {
      text: typeof record.text === "string" ? record.text : "",
      finishReason: typeof record.finishReason === "string" && record.finishReason ? record.finishReason : "未提供",
      metadata: record.metadata ?? null,
    };
  };

  return {
    id: typeof root.id === "string" ? root.id : "",
    a: channel("a"),
    b: channel("b"),
    events: Array.isArray(root.events) ? root.events : [],
  };
}

export function arenaEventType(event: unknown): string {
  if (!event || typeof event !== "object") return "event";
  const record = event as Record<string, unknown>;
  const type = record.type ?? record.kind ?? record.event;
  return typeof type === "string" && type ? type : "event";
}

/** 只识别工具事件供标注「仅展示不执行」，不调用任何函数。 */
export function isToolEvent(event: unknown): boolean {
  return /tool|function_call/i.test(arenaEventType(event));
}

/** 把上游帧整理成纯文本供 React 转义显示；不执行、不解析为 HTML。 */
export function describeArenaEvent(event: unknown): string {
  if (typeof event === "string") return event;
  if (!event || typeof event !== "object") return String(event);
  try {
    return JSON.stringify(event) ?? String(event);
  } catch {
    return "[无法序列化的事件]";
  }
}

/** 能力响应不强依赖任何字段，原样格式化为可读文本。 */
export function summarizeCapabilities(raw: unknown): string {
  if (raw === null || raw === undefined) return "(空响应)";
  try {
    return JSON.stringify(raw, null, 2) ?? String(raw);
  } catch {
    return String(raw);
  }
}
