import { randomBytes, timingSafeEqual } from "node:crypto";
import type { MagpieAdapter } from "@coding-hub/engines";
import type { SecretBox, Store } from "@coding-hub/core";

/**
 * Penguin Go（go.penguin.ooo）只提供 MMSP 协议：
 *   POST /api/v1/stream  { model, messages: UniMessage[], config: UniConfig }
 *   GET  /api/v1/models
 *
 * 该站把 OpenAI 兼容 / Responses / Messages / Google 原生端点全部锁在 VIP 之后
 * （非 VIP 请求一律 403 vip_required），所以网关必须自己把 OpenAI Chat
 * Completions 转成 MMSP 事件流，再转回 OpenAI 分片。协议文档：
 * https://mmsp.penguin.ooo/zh/docs/quickstart/
 */

const CONFIG_KEY = "penguin:mmsp-config:v1";
const MMSP_BASE = "https://go.penguin.ooo/api/v1";
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const PROVIDER_ID = "penguin-mmsp";
const PROVIDER_NAME = "Penguin Go";
const FIDELITY_CACHE_LIMIT = 512;

/** 对话可用的模型；ASR/TTS/Search/Fetch/Embedding/Image 属于工具型模型，不进对话池。 */
export const PENGUIN_CHAT_MODELS = [
  "deepseek-flash",
  "deepseek-v4-pro",
  "gemini-3.1-flash-lite",
  "gemini-3.1-pro-preview",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-4-argon",
  "gemini-4-hydrogen",
  "gemini-omni-1.2-flash",
];

/** 模型与上游一致；上下文/输出上限以站点目录为准，这里只给保守的默认值。 */
export const PENGUIN_MODEL_CAPABILITIES: Record<string, { maxInputTokens: number; maxOutputTokens: number }> = {
  "deepseek-flash": { maxInputTokens: 262144, maxOutputTokens: 65536 },
  "deepseek-v4-pro": { maxInputTokens: 262144, maxOutputTokens: 65536 },
  "gemini-3.1-flash-lite": { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-3.1-pro-preview": { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-3.5-flash": { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-3.5-flash-lite": { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-3.6-flash": { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-3.8-flash": { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-4-argon": { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-4-hydrogen": { maxInputTokens: 1048576, maxOutputTokens: 65536 },
  "gemini-omni-1.2-flash": { maxInputTokens: 1048576, maxOutputTokens: 65536 },
};

export interface PenguinConfigInput {
  apiKey?: string;
  /** 追加多把 key；与已有 key 合并去重，不做删除。 */
  keys?: string[];
  models?: string[];
}

interface StoredPenguinConfig {
  keys: string[];
  gatewayKey: string;
  providerRegistered: boolean;
  models: string[];
}

export interface PenguinPublicConfig {
  configured: boolean;
  providerRegistered: boolean;
  models: string[];
  keyCount: number;
  /** 首把 key 的尾号，用于确认哪几把在池里；完整 key 永不出库。 */
  apiKeyMasked: string | null;
  keysMasked: string[];
  baseUrl: string;
}

/** Magpie 目录里的别名（penguin-<model>），避免与别家同名模型撞车。 */
export function penguinAlias(model: string): string {
  return `penguin-${model}`;
}

/** 网关接受的两种写法：原生 id 与 penguin- 前缀别名。 */
export function canonicalPenguinModel(model: string, hosted: string[]): string | null {
  if (hosted.includes(model)) return model;
  const prefix = "penguin-";
  if (model.startsWith(prefix)) {
    const stripped = model.slice(prefix.length);
    if (hosted.includes(stripped)) return stripped;
  }
  return null;
}

export interface PenguinChatInput {
  model: string;
  messages: Array<Record<string, unknown>>;
  stream?: boolean;
  tools?: unknown;
  tool_choice?: unknown;
  temperature?: unknown;
  max_tokens?: unknown;
  max_completion_tokens?: unknown;
  reasoning_effort?: unknown;
  [key: string]: unknown;
}

export interface PenguinUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
}

export interface PenguinToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface PenguinCompletion {
  id: string;
  model: string;
  created: number;
  text: string;
  thinking: string;
  toolCalls: PenguinToolCall[];
  usage: PenguinUsage | null;
  finishReason: "stop" | "length" | "tool_calls";
}

export type PenguinEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call_start"; index: number; id: string; name: string }
  | { type: "tool_call_arguments"; index: number; arguments: string };

export class PenguinError extends Error {
  constructor(message: string, readonly status = 502, readonly code = "penguin_upstream_error") {
    super(message);
    this.name = "PenguinError";
  }
}

type Fetcher = typeof fetch;

function safeErrorMessage(text: string, apiKey: string): string {
  const redacted = text.split(apiKey).join("[redacted]");
  try {
    const parsed = JSON.parse(redacted) as Record<string, unknown>;
    const error = parsed.error;
    if (typeof error === "string") return error.slice(0, 1000);
    if (error && typeof error === "object") {
      const typed = error as Record<string, unknown>;
      const message = typed.message;
      if (typeof message === "string") return message.slice(0, 1000);
    }
    if (typeof parsed.message === "string") return parsed.message.slice(0, 1000);
  } catch { /* return bounded redacted text below */ }
  return redacted.slice(0, 1000) || "Penguin MMSP 请求失败";
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && (part as Record<string, unknown>).type === "text") {
          const text = (part as Record<string, unknown>).text;
          return typeof text === "string" ? text : "";
        }
        return "";
      })
      .filter(Boolean)
      .join("");
  }
  return "";
}

interface MmspContentItem extends Record<string, unknown> {
  type: string;
  fidelity?: unknown;
}

interface MmspMessage {
  role: "user" | "assistant";
  content_items: MmspContentItem[];
}

export interface MmspRequest {
  model: string;
  messages: MmspMessage[];
  config: Record<string, unknown>;
}

function toolChoice(value: unknown): unknown {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const fn = (value as Record<string, unknown>).function;
    if (fn && typeof fn === "object") {
      const name = (fn as Record<string, unknown>).name;
      if (typeof name === "string") return name;
    }
  }
  return undefined;
}

/**
 * OpenAI Chat Completions 请求 → MMSP 请求。历史里的 tool_call 会带上
 * 之前从流里抓到的 fidelity（Gemini 的 thought signature），否则回放多轮
 * 工具对话时上游会以 400 拒绝。
 */
export function toMmspRequest(
  input: PenguinChatInput,
  fidelityOf: (toolCallId: string) => unknown,
): MmspRequest {
  const systemParts: string[] = [];
  const messages: MmspMessage[] = [];
  let pendingToolResults: MmspContentItem[] = [];

  const flushToolResults = (): void => {
    if (!pendingToolResults.length) return;
    messages.push({ role: "user", content_items: pendingToolResults });
    pendingToolResults = [];
  };

  for (const raw of input.messages ?? []) {
    const role = typeof raw.role === "string" ? raw.role : "user";
    if (role === "system" || role === "developer") {
      flushToolResults();
      const text = textFromContent(raw.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === "tool") {
      const toolCallId = typeof raw.tool_call_id === "string" ? raw.tool_call_id : "";
      pendingToolResults.push({
        type: "tool_result.done",
        text: textFromContent(raw.content),
        ...(toolCallId ? { tool_call_id: toolCallId } : {}),
      });
      continue;
    }
    flushToolResults();
    if (role === "assistant") {
      const items: MmspContentItem[] = [];
      const text = textFromContent(raw.content);
      if (text) items.push({ type: "text.done", text });
      const calls = Array.isArray(raw.tool_calls) ? raw.tool_calls : [];
      for (const call of calls) {
        if (!call || typeof call !== "object") continue;
        const typed = call as Record<string, unknown>;
        const fn = typed.function && typeof typed.function === "object"
          ? typed.function as Record<string, unknown>
          : {};
        const id = typeof typed.id === "string" ? typed.id : "";
        const name = typeof fn.name === "string" ? fn.name : "";
        if (!name) continue;
        const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        const fidelity = id ? fidelityOf(id) : undefined;
        items.push({
          type: "tool_call.done",
          name,
          arguments: args,
          tool_call_id: id,
          ...(fidelity ? { fidelity } : {}),
        });
      }
      if (items.length) messages.push({ role: "assistant", content_items: items });
      continue;
    }
    // user
    const items: MmspContentItem[] = [];
    if (Array.isArray(raw.content)) {
      for (const part of raw.content) {
        if (typeof part === "string") {
          if (part) items.push({ type: "text.done", text: part });
          continue;
        }
        if (!part || typeof part !== "object") continue;
        const typed = part as Record<string, unknown>;
        if (typed.type === "text" && typeof typed.text === "string") {
          items.push({ type: "text.done", text: typed.text });
        } else if (typed.type === "image_url") {
          const image = typed.image_url && typeof typed.image_url === "object"
            ? (typed.image_url as Record<string, unknown>).url
            : typed.image_url;
          if (typeof image === "string" && image) items.push({ type: "image_url.done", image_url: image });
        }
      }
    } else {
      const text = textFromContent(raw.content);
      if (text) items.push({ type: "text.done", text });
    }
    if (items.length) messages.push({ role: "user", content_items: items });
  }
  flushToolResults();

  const config: Record<string, unknown> = {};
  if (systemParts.length) config.system_prompt = systemParts.join("\n\n");
  const tools = Array.isArray(input.tools)
    ? input.tools
        .map((tool) => {
          if (!tool || typeof tool !== "object") return null;
          const fn = (tool as Record<string, unknown>).function;
          if (!fn || typeof fn !== "object") return null;
          const typed = fn as Record<string, unknown>;
          if (typeof typed.name !== "string") return null;
          return {
            name: typed.name,
            description: typeof typed.description === "string" ? typed.description : "",
            parameters: typed.parameters ?? { type: "object", properties: {} },
          };
        })
        .filter(Boolean)
    : [];
  if (tools.length) {
    config.tools = tools;
    const choice = toolChoice(input.tool_choice);
    if (choice !== undefined) config.tool_choice = choice;
  }
  const maxTokens = input.max_tokens ?? input.max_completion_tokens;
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) config.max_tokens = Math.floor(maxTokens);
  if (typeof input.temperature === "number" && Number.isFinite(input.temperature)) config.temperature = input.temperature;
  if (typeof input.reasoning_effort === "string" && input.reasoning_effort.trim()) {
    config.thinking_level = input.reasoning_effort.trim();
  }
  return { model: input.model, messages, config };
}

function usageOf(raw: unknown): PenguinUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const typed = raw as Record<string, unknown>;
  const prompt = Number(typed.prompt_tokens ?? 0) || 0;
  const response = Number(typed.response_tokens ?? 0) || 0;
  const thoughts = Number(typed.thoughts_tokens ?? 0) || 0;
  const cached = Number(typed.cached_tokens ?? 0) || 0;
  return {
    promptTokens: prompt,
    completionTokens: response + thoughts,
    totalTokens: prompt + response + thoughts,
    cachedTokens: cached,
  };
}

function finishOf(value: unknown): "stop" | "length" | "tool_calls" {
  if (value === "length") return "length";
  if (value === "tool_call" || value === "tool_calls") return "tool_calls";
  return "stop";
}

/** MMSP SSE → 归一化事件；两种网关模式共用同一条解析路径。 */
export class PenguinBridge {
  private readonly fidelity = new Map<string, unknown>();

  constructor(
    private readonly store: Pick<Store, "kvGet" | "kvSet">,
    private readonly secrets: SecretBox,
    private readonly magpie: Pick<MagpieAdapter, "saveProvider">,
    readonly baseUrl: string,
    private readonly fetcher: Fetcher = fetch,
  ) {}

  private readConfig(): StoredPenguinConfig | null {
    const envelope = this.store.kvGet(CONFIG_KEY);
    if (!envelope) return null;
    try {
      const parsed = JSON.parse(this.secrets.decrypt(envelope)) as StoredPenguinConfig & { apiKey?: string };
      // 早期版本只存单把 apiKey；读到就平移成 keys，不改写磁盘。
      if (!Array.isArray(parsed.keys)) parsed.keys = parsed.apiKey ? [parsed.apiKey] : [];
      return { ...parsed, apiKey: undefined, keys: parsed.keys.filter(Boolean) } as StoredPenguinConfig;
    } catch {
      return null;
    }
  }

  private writeConfig(config: StoredPenguinConfig): void {
    this.store.kvSet(CONFIG_KEY, this.secrets.encrypt(JSON.stringify(config)));
  }

  status(): PenguinPublicConfig {
    const config = this.readConfig();
    const keys = config?.keys ?? [];
    const configured = Boolean(keys.length && config?.gatewayKey);
    return {
      configured,
      providerRegistered: configured && Boolean(config!.providerRegistered),
      models: config?.models ?? PENGUIN_CHAT_MODELS,
      keyCount: keys.length,
      apiKeyMasked: keys[0] ? `••••${keys[0]!.slice(-4)}` : null,
      keysMasked: keys.map((key) => `••••${key.slice(-4)}`),
      baseUrl: this.baseUrl,
    };
  }

  authorize(token: string | null): boolean {
    const config = this.readConfig();
    if (!config?.gatewayKey || !token) return false;
    const expected = Buffer.from(config.gatewayKey);
    const actual = Buffer.from(token);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  models(): string[] {
    return this.readConfig()?.models ?? PENGUIN_CHAT_MODELS;
  }

  saveFidelity(toolCallId: string, value: unknown): void {
    if (!toolCallId || !value) return;
    if (this.fidelity.size >= FIDELITY_CACHE_LIMIT) {
      const oldest = this.fidelity.keys().next().value;
      if (oldest) this.fidelity.delete(oldest);
    }
    this.fidelity.set(toolCallId, value);
  }

  configure(input: PenguinConfigInput): PenguinPublicConfig {
    const previous = this.readConfig();
    const incoming = [...(input.keys ?? []), input.apiKey ?? ""]
      .map((key) => key.trim())
      .filter(Boolean);
    for (const key of incoming) {
      if (!/^ep_[A-Za-z0-9_-]+$/.test(key)) {
        throw new PenguinError("API Key 形如 ep_...，请确认复制完整", 400, "penguin_invalid_api_key");
      }
    }
    // 追加语义：新 key 并进已有池，重复的忽略；从不因为一次配置而丢旧 key。
    const keys = [...new Set([...(previous?.keys ?? []), ...incoming])];
    if (!keys.length) throw new PenguinError("请输入 Penguin Go 的 API Key", 400, "penguin_api_key_required");
    const requested = input.models?.length ? input.models : previous?.models ?? PENGUIN_CHAT_MODELS;
    const unknown = requested.filter((model) => !PENGUIN_CHAT_MODELS.includes(model));
    if (unknown.length) throw new PenguinError(`未知模型：${unknown.join(", ")}`, 400, "penguin_unknown_model");
    const config: StoredPenguinConfig = {
      keys,
      gatewayKey: previous?.gatewayKey ?? `penguin_${randomBytes(32).toString("base64url")}`,
      providerRegistered: previous?.providerRegistered ?? false,
      models: requested,
    };
    this.writeConfig(config);
    return this.status();
  }

  /** 把本机桥接地址注册成 Magpie 的自定义 provider（与百度搭子同一路数）。 */
  async registerProvider(): Promise<void> {
    const config = this.readConfig();
    if (!config?.keys.length) throw new PenguinError("Penguin Go 尚未配置 API Key", 503, "penguin_not_configured");
    await this.magpie.saveProvider({
      id: PROVIDER_ID,
      name: PROVIDER_NAME,
      key: config.gatewayKey,
      keys: [{ key: config.gatewayKey }],
      chat: this.baseUrl,
      models: config.models.map(penguinAlias),
    });
    this.writeConfig({ ...config, providerRegistered: true });
  }

  private headers(apiKey: string): Record<string, string> {
    return { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
  }

  /**
   * 调上游 MMSP 并把事件按到达顺序交给 onEvent；不传 onEvent 就是一次性收集。
   * 上游始终是 SSE，所以非流式模式也走同一条解析路径。
   */
  /**
   * 多把 key 轮转：每次从上一把的下一把开始；只有 key 级拒绝（401/403/429）才换下一把重试。
   * 这类失败一定发生在任何字节写出之前，所以重放不会让同一轮出现两份输出。
   */
  async complete(
    input: PenguinChatInput,
    options: { signal?: AbortSignal; onEvent?: (event: PenguinEvent) => void } = {},
  ): Promise<PenguinCompletion> {
    const config = this.readConfig();
    if (!config?.keys.length) throw new PenguinError("Penguin Go 尚未配置 API Key", 503, "penguin_not_configured");
    const request = toMmspRequest(input, (id) => this.fidelity.get(id));
    request.model = canonicalPenguinModel(input.model, config.models) ?? input.model;
    let last: PenguinError | null = null;
    for (const apiKey of this.rotatedKeys(config.keys)) {
      try {
        return await this.attempt(apiKey, request, options);
      } catch (error) {
        const failure = error instanceof PenguinError ? error : new PenguinError("Penguin MMSP 请求失败");
        const keyScoped = failure.code === "penguin_api_error"
          && (failure.status === 401 || failure.status === 403 || failure.status === 429);
        if (!keyScoped) throw failure;
        last = failure;
      }
    }
    throw last ?? new PenguinError("Penguin Go 没有可用 API Key", 503, "penguin_not_configured");
  }

  private cursor = 0;

  private rotatedKeys(keys: string[]): string[] {
    if (keys.length < 2) return keys;
    const start = this.cursor % keys.length;
    this.cursor = (this.cursor + 1) % keys.length;
    return [...keys.slice(start), ...keys.slice(0, start)];
  }

  private async attempt(
    apiKey: string,
    request: MmspRequest,
    options: { signal?: AbortSignal; onEvent?: (event: PenguinEvent) => void },
  ): Promise<PenguinCompletion> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await this.fetcher(`${MMSP_BASE}/stream`, {
        method: "POST",
        headers: this.headers(apiKey),
        body: JSON.stringify(request),
        signal,
        redirect: "error",
      });
    } catch {
      if (options.signal?.aborted) throw new PenguinError("Penguin MMSP 请求已取消", 499, "penguin_cancelled");
      if (timeout.aborted) throw new PenguinError("Penguin MMSP 请求超时", 504, "penguin_timeout");
      throw new PenguinError("Penguin MMSP 网络请求失败", 502, "penguin_network_error");
    }
    if (!response.ok) {
      const body = (await response.text()).slice(0, 4096);
      const message = safeErrorMessage(body, apiKey);
      const status = response.status === 401 || response.status === 403 || response.status === 429
        ? response.status
        : response.status >= 500 ? 502 : response.status;
      throw new PenguinError(`Penguin MMSP 返回 ${response.status}: ${message}`, status, "penguin_api_error");
    }
    if (!response.body) throw new PenguinError("Penguin MMSP 返回空响应", 502, "penguin_empty_response");

    const id = `chatcmpl-${randomBytes(12).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let thinking = "";
    let finish: "stop" | "length" | "tool_calls" = "stop";
    let usage: PenguinUsage | null = null;
    const toolCalls: Array<PenguinToolCall & { fidelity?: unknown }> = [];
    let openTool: { index: number; id: string; name: string; arguments: string; sawDelta: boolean } | null = null;
    let textSawDelta = false;
    let thinkingSawDelta = false;

    const commitTool = (argumentsText?: string): void => {
      if (!openTool) return;
      const call = {
        index: openTool.index,
        id: openTool.id || `call_${openTool.index}`,
        name: openTool.name,
        arguments: argumentsText ?? openTool.arguments,
      };
      toolCalls.push(call);
      openTool = null;
    };

    const handleItem = (event: Record<string, unknown>): void => {
      const items = Array.isArray(event.content_items) ? event.content_items : [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const typed = item as Record<string, unknown>;
        const type = typeof typed.type === "string" ? typed.type : "";
        if (type === "text.delta") {
          const delta = typeof typed.text === "string" ? typed.text : "";
          if (delta) {
            textSawDelta = true;
            text += delta;
            options.onEvent?.({ type: "text", text: delta });
          }
        } else if (type === "text.done") {
          const done = typeof typed.text === "string" ? typed.text : "";
          if (!textSawDelta && done) {
            text += done;
            options.onEvent?.({ type: "text", text: done });
          }
          textSawDelta = false;
        } else if (type === "thinking.delta") {
          const delta = typeof typed.thinking === "string" ? typed.thinking : "";
          if (delta) {
            thinkingSawDelta = true;
            thinking += delta;
            options.onEvent?.({ type: "thinking", text: delta });
          }
        } else if (type === "thinking.done") {
          const done = typeof typed.thinking === "string" ? typed.thinking : "";
          if (!thinkingSawDelta && done) {
            thinking += done;
            options.onEvent?.({ type: "thinking", text: done });
          }
          thinkingSawDelta = false;
        } else if (type === "tool_call.delta") {
          const name = typeof typed.name === "string" ? typed.name : "";
          const callId = typeof typed.tool_call_id === "string" ? typed.tool_call_id : "";
          const fragment = typeof typed.arguments === "string" ? typed.arguments : "";
          if (!openTool || name) {
            commitTool();
            openTool = {
              index: toolCalls.length,
              id: callId,
              name,
              arguments: "",
              sawDelta: false,
            };
            if (name) options.onEvent?.({ type: "tool_call_start", index: openTool.index, id: callId, name });
          }
          if (fragment && openTool) {
            openTool.arguments += fragment;
            openTool.sawDelta = true;
            options.onEvent?.({ type: "tool_call_arguments", index: openTool.index, arguments: fragment });
          }
        } else if (type === "tool_call.done") {
          const name = typeof typed.name === "string" ? typed.name : "";
          const callId = typeof typed.tool_call_id === "string" ? typed.tool_call_id : "";
          const args = typeof typed.arguments === "string" ? typed.arguments : "";
          if (openTool) {
            const index = openTool.index;
            // 某些上游不发 delta，只在 done 里给完整参数：补齐剩余片段。
            const missing = openTool.sawDelta ? "" : args || openTool.arguments;
            if (missing) options.onEvent?.({ type: "tool_call_arguments", index, arguments: missing });
            commitTool(args || openTool.arguments);
          } else if (name) {
            toolCalls.push({ id: callId || `call_${toolCalls.length}`, name, arguments: args });
          }
          if (typed.fidelity && callId) {
            this.saveFidelity(callId, typed.fidelity);
            const last = toolCalls[toolCalls.length - 1];
            if (last) last.fidelity = typed.fidelity;
          }
        }
      }
      if (event.event_type === "stop") {
        usage = usageOf(event.usage_metadata);
        finish = finishOf(event.finish_reason);
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const payload = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("");
        if (payload && payload !== "[DONE]") {
          try { handleItem(JSON.parse(payload) as Record<string, unknown>); } catch { /* skip malformed frame */ }
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
    commitTool();
    if (!usage && !text && !toolCalls.length) {
      throw new PenguinError("Penguin MMSP 未返回任何内容", 502, "penguin_empty_response");
    }
    for (const call of toolCalls) {
      if (call.fidelity) this.saveFidelity(call.id, call.fidelity);
    }
    if (toolCalls.length && finish === "stop") finish = "tool_calls";
    return {
      id,
      model: request.model,
      created,
      text,
      thinking,
      toolCalls: toolCalls.map(({ id: callId, name, arguments: args }) => ({ id: callId, name, arguments: args })),
      usage,
      finishReason: finish,
    };
  }
}
