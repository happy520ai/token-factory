import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { MagpieAdapter } from "@coding-hub/engines";
import type { SecretBox, Store } from "@coding-hub/core";

const CONFIG_KEY = "dumate:bridge-config:v1";
const DUMATE_API_BASE = "https://api.dumate.cn/api/dma/v1";
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const PROVIDER_ID = "baidu-dumate";
const PROVIDER_NAME = "百度搭子";

export interface DumateConfigInput {
  apiKey?: string;
  agentId?: string;
  environmentId?: string;
  /** Optional model id from GET /models; pinned per session via agent_with_overrides. */
  modelId?: string;
}

interface StoredDumateConfig {
  apiKey: string;
  agentId: string;
  environmentId: string;
  gatewayKey: string;
  providerRegistered: boolean;
  modelId?: string;
}

export interface DumatePublicConfig {
  configured: boolean;
  providerRegistered: boolean;
  agentId: string | null;
  environmentId: string | null;
  /** null means the Agent's own/default model is used. */
  modelId: string | null;
  apiKeyMasked: string | null;
  baseUrl: string;
}

export interface DumateCompletionInput {
  model: string;
  messages: Array<{ role?: unknown; content?: unknown }>;
  stream?: boolean;
  tools?: unknown;
  functions?: unknown;
}

export interface DumateCompletion {
  id: string;
  model: string;
  text: string;
  created: number;
}

export class DumateError extends Error {
  constructor(message: string, readonly status = 502, readonly code = "dumate_upstream_error") {
    super(message);
    this.name = "DumateError";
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
      const message = (error as Record<string, unknown>).message;
      if (typeof message === "string") return message.slice(0, 1000);
    }
    if (typeof parsed.message === "string") return parsed.message.slice(0, 1000);
  } catch { /* return bounded redacted text below */ }
  return redacted.slice(0, 1000) || "百度搭子 API 请求失败";
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    // Agent histories carry images/files the DuMate text bridge cannot attach;
    // keep the turn alive with an explicit marker instead of failing it.
    else if (block.type === "image_url" || block.type === "image") parts.push("[image omitted: text-only bridge]");
    else if (block.type === "input_audio" || block.type === "file") parts.push("[attachment omitted: text-only bridge]");
  }
  return parts.join("\n");
}

/**
 * Convert the stateless OpenAI transcript into one explicit Agent task.
 *
 * Agent harnesses send `developer` (system alias), `tool`, and `function`
 * roles; DuMate only knows conversation text, so each is mapped onto a labelled
 * block. Tool declarations themselves are ignored by the bridge, and the
 * labelled results let the agent still read what a tool returned.
 */
export function formatDumatePrompt(messages: DumateCompletionInput["messages"]): string {
  const labels: Record<string, string> = {
    system: "SYSTEM", developer: "SYSTEM",
    user: "USER", assistant: "ASSISTANT",
    tool: "TOOL", function: "TOOL",
  };
  const transcript: string[] = [];
  for (const message of messages ?? []) {
    const role = typeof message?.role === "string" ? message.role : "user";
    const label = labels[role];
    if (!label) {
      throw new DumateError(`百度搭子桥接不支持 ${role} 消息角色`, 400, "dumate_unsupported_role");
    }
    const content = textContent(message?.content).trim();
    if (content) transcript.push(`${label}:\n${content}`);
  }
  if (!transcript.length) throw new DumateError("messages must contain at least one non-empty text message", 400, "invalid_request");
  return transcript.join("\n\n");
}

function sseEvents(chunk: string): Array<{ type: string; payload: Record<string, unknown> }> {
  const output: Array<{ type: string; payload: Record<string, unknown> }> = [];
  for (const frame of chunk.split(/\r?\n\r?\n/)) {
    const lines = frame.split(/\r?\n/);
    let eventType = "";
    const data: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) eventType = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    if (!data.length) continue;
    try {
      const payload = JSON.parse(data.join("\n")) as Record<string, unknown>;
      const type = typeof payload.type === "string" ? payload.type : eventType;
      if (type) output.push({ type, payload });
    } catch { /* heartbeat or non-JSON frame */ }
  }
  return output;
}

function extractAgentText(payload: Record<string, unknown>): string {
  if (typeof payload.text === "string") return payload.text;
  if (!Array.isArray(payload.content)) return "";
  return payload.content.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const block = item as Record<string, unknown>;
    return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
  }).join("");
}

/**
 * Identity of one client conversation. The opening item (system prompt, or the
 * first user message when no system prompt exists) stays byte-stable across
 * turns, which is what lets a later request reuse the same DuMate session.
 */
export function conversationKey(messages: DumateCompletionInput["messages"], model: string): string {
  const opening = JSON.stringify(messages?.[0] ?? null, (key, value) => (key === "cache_control" ? undefined : value));
  return createHash("sha256").update(`${model}\u0000${opening}`).digest("hex").slice(0, 32);
}

/** Encrypted DuMate credentials plus a Magpie-facing Chat Completions bridge. */
export class DumateBridge {
  /** Client conversation → live DuMate session, so later turns send only deltas. */
  private readonly sessions = new Map<string, { sessionId: string; sentCount: number; lastUsedAt: number }>();
  private static readonly SESSION_TTL_MS = 30 * 60_000;
  private static readonly MAX_SESSIONS = 256;

  constructor(
    private readonly store: Pick<Store, "kvGet" | "kvSet" | "kvDelete">,
    private readonly secrets: SecretBox,
    private readonly magpie: MagpieAdapter,
    readonly baseUrl: string,
    private readonly fetcher: Fetcher = fetch,
  ) {}

  private readConfig(): StoredDumateConfig | null {
    const envelope = this.store.kvGet(CONFIG_KEY);
    if (!envelope) return null;
    try {
      return JSON.parse(this.secrets.decrypt(envelope)) as StoredDumateConfig;
    } catch {
      return null;
    }
  }

  private writeConfig(config: StoredDumateConfig): void {
    this.store.kvSet(CONFIG_KEY, this.secrets.encrypt(JSON.stringify(config)));
  }

  status(): DumatePublicConfig {
    const config = this.readConfig();
    const configured = Boolean(config?.apiKey && config.agentId && config.environmentId && config.gatewayKey);
    return {
      configured,
      providerRegistered: configured && config!.providerRegistered,
      agentId: config?.agentId || null,
      environmentId: config?.environmentId || null,
      modelId: config?.modelId || null,
      apiKeyMasked: config?.apiKey ? `••••${config.apiKey.slice(-4)}` : null,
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

  async configure(input: DumateConfigInput): Promise<DumatePublicConfig> {
    const previous = this.readConfig();
    const apiKey = input.apiKey?.trim() || previous?.apiKey || "";
    const agentId = input.agentId?.trim() || previous?.agentId || "";
    const environmentId = input.environmentId?.trim() || previous?.environmentId || "";
    // An explicit empty string clears the pin; omitting the field keeps it.
    const modelId = input.modelId === undefined
      ? previous?.modelId
      : input.modelId.trim() || undefined;
    if (!apiKey) throw new DumateError("请输入新生成的百度搭子企业版 API Key", 400, "dumate_api_key_required");
    if (!/^agt_[A-Za-z0-9_-]+$/.test(agentId)) throw new DumateError("agentId must be a valid agt_ identifier", 400, "dumate_agent_required");
    if (!/^env_[A-Za-z0-9_-]+$/.test(environmentId)) throw new DumateError("environmentId must be a valid env_ identifier", 400, "dumate_environment_required");
    if (modelId !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(modelId)) {
      throw new DumateError("modelId must be one of GET /models ids, e.g. deepseek-v4-pro", 400, "dumate_invalid_model");
    }

    const config: StoredDumateConfig = {
      apiKey,
      agentId,
      environmentId,
      gatewayKey: previous?.gatewayKey ?? `dumate_${randomBytes(32).toString("base64url")}`,
      providerRegistered: previous?.providerRegistered ?? false,
      ...(modelId ? { modelId } : {}),
    };
    this.writeConfig(config);

    try {
      await this.magpie.saveProvider({
        id: PROVIDER_ID,
        name: PROVIDER_NAME,
        key: config.gatewayKey,
        keys: [{ key: config.gatewayKey }],
        chat: this.baseUrl,
        models: [agentId],
      });
      config.providerRegistered = true;
      this.writeConfig(config);
    } catch {
      throw new DumateError("百度搭子凭证已安全保存，但 Magpie provider 注册失败；请查看本机 Magpie 状态后重试设置", 502, "dumate_magpie_registration_failed");
    }
    return this.status();
  }

  async complete(input: DumateCompletionInput, signal?: AbortSignal, onDelta?: (text: string) => void): Promise<DumateCompletion> {
    const config = this.readConfig();
    if (!config?.apiKey || !config.agentId || !config.environmentId) {
      throw new DumateError("百度搭子尚未配置 API Key、Agent ID 与 Environment ID", 503, "dumate_not_configured");
    }
    // Agent harnesses (ZCode, Codex, …) always attach OpenAI tool schemas.
    // DuMate runs its own toolset inside the session and returns plain text, so
    // these declarations are deliberately ignored rather than rejected: a
    // refusal here breaks every agent session before the model is even asked.
    // The harness also pastes a long system prompt describing tools it cannot
    // use here, so the turn is framed explicitly: text only, answer the last
    // USER message.
    const instruction = [
      "你正在通过 OpenAI 兼容 API 被调用，扮演普通对话模型。",
      "你没有外部工具，也看不到文件系统；只能用文本回答。",
    ];
    const fullPrompt = [
      ...instruction,
      "下面是从客户端转发的对话记录，请只回答最后一条 USER 消息，并结合上文理解。",
      "",
      formatDumatePrompt(input.messages),
    ].join("\n");

    // Conversation reuse: the opening item is stable per conversation, so a
    // later turn can continue the same DuMate session and send only the new
    // messages. That gives the agent real multi-turn memory instead of a fresh
    // session that re-reads the whole transcript as one task description.
    const key = conversationKey(input.messages, input.model);
    const memo = this.sessions.get(key);
    let reuse = Boolean(memo)
      && Date.now() - memo!.lastUsedAt < DumateBridge.SESSION_TTL_MS
      && input.messages.length >= memo!.sentCount;
    let deltaMessages = reuse ? input.messages.slice(memo!.sentCount) : [];
    if (reuse) {
      deltaMessages = deltaMessages.filter((message) => {
        const role = typeof message?.role === "string" ? message.role : "user";
        return role !== "assistant";
      });
      reuse = deltaMessages.length > 0;
    }
    const deltaPrompt = reuse
      ? [
          ...instruction,
          "这是同一段对话的后续消息。请只回答最后一条 USER 消息；此前内容已在会话上下文中。",
          "",
          formatDumatePrompt(deltaMessages),
        ].join("\n")
      : "";

    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers = { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" };
    const apiRequest = async (path: string, init: RequestInit, sessionScoped = false): Promise<Response> => {
      let response: Response;
      try {
        response = await this.fetcher(`${DUMATE_API_BASE}${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> | undefined) }, signal: requestSignal, redirect: "error" });
      } catch {
        if (signal?.aborted) throw new DumateError("百度搭子请求已取消", 499, "dumate_cancelled");
        if (timeout.aborted) throw new DumateError("百度搭子请求超时", 504, "dumate_timeout");
        throw new DumateError("百度搭子 API 网络请求失败", 502, "dumate_network_error");
      }
      if (!response.ok) {
        const text = (await response.text()).slice(0, 4096);
        const message = safeErrorMessage(text, config.apiKey);
        const status = response.status === 401 || response.status === 403 ? response.status : response.status >= 500 ? 502 : response.status;
        if (sessionScoped && response.status === 404) {
          throw new DumateError("百度搭子会话已过期", 404, "dumate_session_missing");
        }
        throw new DumateError(`百度搭子 API 返回 ${response.status}: ${message}`, status, "dumate_api_error");
      }
      return response;
    };

    const agent = config.modelId
      ? { type: "agent_with_overrides", id: config.agentId, model: { id: config.modelId } }
      : config.agentId;
    const createSession = async (): Promise<string> => {
      const created = await apiRequest("/sessions", {
        method: "POST",
        body: JSON.stringify({ agent, environment_id: config.environmentId, title: "Magpie Chat Completion" }),
      });
      const createdBody = await created.json().catch(() => null) as Record<string, unknown> | null;
      const createdId = typeof createdBody?.id === "string" ? createdBody.id : "";
      if (!/^ses_[A-Za-z0-9_-]+$/.test(createdId)) throw new DumateError("百度搭子未返回有效 Session ID", 502, "dumate_invalid_session");
      return createdId;
    };
    const runTurn = async (sessionId: string, prompt: string): Promise<string> => {
      const streamResponse = await apiRequest(`/sessions/${encodeURIComponent(sessionId)}/events/stream`, {
        method: "GET",
        headers: { accept: "text/event-stream" },
      }, true);
      if (!streamResponse.body) throw new DumateError("百度搭子事件流为空", 502, "dumate_empty_event_stream");
      const eventPromise = this.collectReply(streamResponse, requestSignal, config.apiKey, onDelta);
      try {
        await apiRequest(`/sessions/${encodeURIComponent(sessionId)}/events`, {
          method: "POST",
          body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }] }),
        }, true);
      } catch (error) {
        await streamResponse.body.cancel().catch(() => {});
        throw error;
      }
      return eventPromise;
    };

    let sessionId = reuse ? memo!.sessionId : await createSession();
    let text: string;
    try {
      text = await runTurn(sessionId, reuse ? deltaPrompt : fullPrompt);
    } catch (error) {
      // A reused session may have been archived upstream; retry once with a
      // fresh session and the full transcript so the turn still succeeds.
      if (reuse && error instanceof DumateError && error.code === "dumate_session_missing") {
        sessionId = await createSession();
        text = await runTurn(sessionId, fullPrompt);
      } else {
        throw error;
      }
    }
    if (!text.trim()) throw new DumateError("百度搭子会话结束，但没有返回文本内容", 502, "dumate_empty_completion");
    this.remember(key, sessionId, input.messages.length);
    return { id: `chatcmpl-${randomBytes(12).toString("hex")}`, model: input.model, text, created: Math.floor(Date.now() / 1000) };
  }

  private remember(key: string, sessionId: string, sentCount: number): void {
    const now = Date.now();
    this.sessions.delete(key);
    this.sessions.set(key, { sessionId, sentCount, lastUsedAt: now });
    for (const [candidate, memo] of this.sessions) {
      if (now - memo.lastUsedAt > DumateBridge.SESSION_TTL_MS) this.sessions.delete(candidate);
    }
    while (this.sessions.size > DumateBridge.MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }

  private async collectReply(response: Response, signal: AbortSignal, apiKey: string, onDelta?: (text: string) => void): Promise<string> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let output = "";
    let lastDelta = "";
    const seen = new Set<string>();
    let responseBytes = 0;
    try {
      for (;;) {
        if (signal.aborted) {
          const timedOut = signal.reason instanceof Error && signal.reason.name === "TimeoutError";
          throw new DumateError(timedOut ? "百度搭子请求超时" : "百度搭子请求已取消", timedOut ? 504 : 499, timedOut ? "dumate_timeout" : "dumate_cancelled");
        }
        const { value, done } = await reader.read();
        if (done) break;
        responseBytes += value.byteLength;
        if (responseBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new DumateError("百度搭子事件流超过 8 MiB 限制", 502, "dumate_response_too_large");
        }
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? "";
        for (const frame of frames) for (const event of sseEvents(frame)) {
          if (event.type === "agent.message") {
            // DuMate re-emits the same agent.message (same event id) in some
            // turns; appending it twice turns "收到" into "收到收到".
            const eventId = typeof event.payload.id === "string" ? event.payload.id : "";
            if (eventId && seen.has(eventId)) continue;
            if (eventId) seen.add(eventId);
            const delta = extractAgentText(event.payload);
            if (!delta) continue;
            if (delta === lastDelta && output.endsWith(delta)) continue;
            lastDelta = delta;
            output += delta;
            onDelta?.(delta);
          }
          if (event.type === "session.error") {
            const detail = typeof event.payload.message === "string" ? event.payload.message : "智能体执行失败";
            throw new DumateError(safeErrorMessage(detail, apiKey), 502, "dumate_agent_error");
          }
          if (event.type === "session.status_terminated") throw new DumateError("百度搭子会话已终止", 502, "dumate_session_terminated");
          if (event.type === "session.status_idle") {
            const stopReason = event.payload.stop_reason;
            const reasonType = stopReason && typeof stopReason === "object" ? String((stopReason as Record<string, unknown>).type ?? "") : "";
            if (reasonType === "requires_action") throw new DumateError("百度搭子等待工具确认；Magpie 桥接不自动批准工具", 409, "dumate_requires_action");
            if (reasonType && !["end_turn", "refusal"].includes(reasonType)) throw new DumateError(`百度搭子会话结束状态：${reasonType}`, 502, "dumate_incomplete_turn");
            await reader.cancel().catch(() => {});
            return output;
          }
        }
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      if (error instanceof DumateError) throw error;
      throw new DumateError("读取百度搭子会话事件失败", 502, "dumate_event_stream_error");
    }
    throw new DumateError("百度搭子事件流结束前没有会话完成事件", 502, "dumate_incomplete_event_stream");
  }
}
