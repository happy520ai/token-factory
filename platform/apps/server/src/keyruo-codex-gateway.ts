import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { KEYRUO_CODEX_MODEL, KeyruoCodexError, keyruoCodexDynamicTools, openKeyruoCodexSession, readKeyruoApiKey } from "./keyruo-codex.js";
import type { KeyruoCodexSession, KeyruoCodexTurn } from "./keyruo-codex.js";
import type { PlatformService } from "./service.js";

/**
 * 客户端工具回合的续跑注册表（进程内、有界、TTL 5 分钟）。
 *
 * ZCode 不会回传自定义头，所以续跑令牌编码进 tool call id 前缀
 * （`keyruo_<token>_<callId>`）：客户端把 assistant tool_calls 原样回放进
 * history，网关从 call_id 解出 principal + token，再取回同一 app-server 会话。
 * 令牌只在本进程内有效，不落盘、不写日志；工具参数与结果都不进日志。
 */
const CONTINUATION_TTL_MS = 5 * 60_000;
const CONTINUATION_MAX = 16;
/** 续跑会话总数上限（含未续跑的客户端工具回合），spawn 前先检查，防资源放大。 */
const KEYRUO_CODEX_MAX_SESSIONS = 32;
/** token 固定 24 位十六进制（12 字节），解析用严格正则，避免 base64url 的 `-` 歧义。 */
const CONTINUATION_TOKEN = /^[0-9a-f]{24}$/;
/** 已打开的 KeyRuo Codex 会话数（含注册表内未续跑的）。 */
let openSessions = 0;

interface KeyruoCodexContinuation {
  principalId: string;
  token: string;
  session: KeyruoCodexSession;
  turnId: string;
  /** Codex 侧待处理的客户端工具调用 id；续跑时必须与回放消息匹配。 */
  pendingCallId: string;
  /** 待处理客户端调用的工具名与参数摘要：续跑时校验，防任意回放。 */
  pendingTool: { name: string; argsDigest: string };
  /** 回合指纹：模型 + 规范化工具声明 + 回放历史前缀；续跑必须一致。 */
  fingerprint: string;
  expiresAt: number;
  ttlTimer: NodeJS.Timeout;
}

const continuations = new Map<string, KeyruoCodexContinuation>();

/** 到点即关：真实定时器 TTL，不依赖下次请求才 prune。 */
function scheduleContinuationExpiry(entry: KeyruoCodexContinuation): void {
  entry.ttlTimer = setTimeout(() => {
    continuations.delete(continuationKey(entry.principalId, entry.token));
    try { entry.session.close(); } catch { /* already closed */ }
    openSessions = Math.max(0, openSessions - 1);
  }, CONTINUATION_TTL_MS);
  entry.ttlTimer.unref?.();
}

function pruneContinuations(now = Date.now()): void {
  for (const [key, entry] of continuations) {
    if (entry.expiresAt <= now) {
      clearTimeout(entry.ttlTimer);
      continuations.delete(key);
      try { entry.session.close(); } catch { /* already closed */ }
      openSessions = Math.max(0, openSessions - 1);
    }
  }
  while (continuations.size > CONTINUATION_MAX) {
    const oldest = continuations.keys().next().value;
    if (oldest === undefined) break;
    const entry = continuations.get(oldest);
    if (entry) {
      clearTimeout(entry.ttlTimer);
      try { entry.session.close(); } catch { /* already closed */ }
      openSessions = Math.max(0, openSessions - 1);
    }
    continuations.delete(oldest);
  }
}

function continuationKey(principalId: string, token: string): string {
  return `${principalId}|${token}`;
}

/** 生成不透明令牌：24 位十六进制，不含 principal，不含可解析结构。 */
function newContinuationToken(): string {
  return randomBytes(12).toString("hex");
}

/** 把令牌编进 tool call id：客户端原样回放即可续跑，无需自定义头。 */
function continuationCallId(token: string, callId: string): string {
  return `keyruo-${token}-${callId}`;
}

/** 从客户端回放的 call_id 解出令牌；格式不符返回 null（严格 24 位 hex）。 */
function parseContinuationCallId(callId: string): { token: string; callId: string } | null {
  if (typeof callId !== "string" || !callId.startsWith("keyruo-")) return null;
  const rest = callId.slice("keyruo-".length);
  const separator = rest.indexOf("-");
  if (separator !== 24) return null;
  const token = rest.slice(0, separator);
  const id = rest.slice(separator + 1);
  if (!CONTINUATION_TOKEN.test(token) || !id) return null;
  return { token, callId: id };
}

/** 会话打开计数：spawn 前检查上限，返回 false 表示超限。 */
function claimSessionSlot(): boolean {
  if (openSessions >= KEYRUO_CODEX_MAX_SESSIONS) return false;
  openSessions += 1;
  return true;
}

function releaseSessionSlot(): void {
  openSessions = Math.max(0, openSessions - 1);
}

function registerContinuation(principalId: string, token: string, session: KeyruoCodexSession, turnId: string, pendingCallId: string, pendingTool: KeyruoCodexContinuation["pendingTool"], fingerprint: string): KeyruoCodexContinuation {
  pruneContinuations();
  const entry: KeyruoCodexContinuation = {
    principalId, token, session, turnId, pendingCallId, pendingTool, fingerprint,
    expiresAt: Date.now() + CONTINUATION_TTL_MS, ttlTimer: null as unknown as NodeJS.Timeout,
  };
  continuations.set(continuationKey(principalId, token), entry);
  scheduleContinuationExpiry(entry);
  return entry;
}

function takeContinuation(principalId: string, token: string): KeyruoCodexContinuation | null {
  pruneContinuations();
  const entry = continuations.get(continuationKey(principalId, token));
  if (!entry || entry.principalId !== principalId) return null;
  return entry;
}

/** 释放注册表条目并关闭会话；回合自然结束或出错时调用。 */
function closeContinuation(entry: KeyruoCodexContinuation): void {
  clearTimeout(entry.ttlTimer);
  continuations.delete(continuationKey(entry.principalId, entry.token));
  try { entry.session.close(); } catch { /* already closed */ }
  releaseSessionSlot();
}

/**
 * 显式命名空间 `keyruo-codex/`：只命中 KeyRuo 官方 Codex 这一条入口。
 *
 * KeyRuo 已停用 Chat Completions，且只放行最新官方交互式编程客户端；这里
 * 跑的是真实官方 Codex app-server（见 keyruo-codex.ts）。模型名照上游原样
 * （`keyruo-codex/gpt-6.1-sol`）；`keyruo-codex/gpt-6.3-astra` 也保留，但上游
 * 对这把 Key 的分组返回 404，网关会如实回给客户端而不是假装成功。
 */
export const KEYRUO_GATEWAY_MODELS = [`keyruo-codex/${KEYRUO_CODEX_MODEL}`, "keyruo-codex/gpt-6.3-astra"] as const;
/** 对外公布的模型（ZCode 目录用）：只列本分组真正可用的那个。 */
export const KEYRUO_PUBLIC_MODEL = KEYRUO_GATEWAY_MODELS[0];
export const KEYRUO_GATEWAY_MODEL = KEYRUO_GATEWAY_MODELS[0];
export const KEYRUO_GATEWAY_ACCOUNT = "custom-acct-ae6ac9d16e0e";
export const KEYRUO_MAX_BODY_BYTES = 64 * 1024;

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface KeyruoCodexToolDeclaration {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface KeyruoCodexPreparedRequest {
  prompt: string;
  stream: boolean;
  /** 客户端工具声明（已校验）；为空表示走内置 read_file 模式。 */
  clientTools: KeyruoCodexToolDeclaration[];
  /** 续跑请求：客户端回放的上一次 assistant tool_calls 与对应 tool 结果。 */
  continuation?: { token: string; callId: string; result: string; name: string; argsDigest: string };
  /** 回合指纹：模型 + 规范化工具声明 + 回放历史前缀；续跑必须一致，防任意回放。 */
  fingerprint: string;
}

/** 从 OpenAI tool 消息的正文里取文本（content 可能是 string 或 parts 数组）。 */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content.map((part) => {
      if (!part || typeof part !== "object") return "";
      const record = part as Record<string, unknown>;
      return typeof record.text === "string" ? record.text : "";
    }).join("");
    return parts;
  }
  return "";
}

/**
 * 工具参数摘要：Codex 给的是对象，客户端回放的是字符串。统一把字符串解析
 * 回对象再规范化键序后求 sha256，两种来源才能得到同一个摘要。
 */
function canonicalArgsDigest(raw: unknown): string {
  let value: unknown = raw ?? {};
  if (typeof raw === "string") {
    try { value = raw.trim() ? JSON.parse(raw) : {}; } catch { value = raw; }
  }
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (!input || typeof input !== "object") return input;
    const record = input as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, normalize(record[key])]));
  };
  return createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex");
}

/**
 * 接受纯文本对话，或带客户端 function tools 的对话。
 * tools 存在时：消息可以是 assistant(tool_calls) + tool 结果的续跑形态，也可以仍是
 * 以 user 结束的新回合。工具、图片和生成参数仍明确拒绝，而不是静默丢弃。
 */
export function prepareKeyruoCodexRequest(payload: unknown): KeyruoCodexPreparedRequest {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new KeyruoCodexError("请求体必须是 JSON 对象", 400, "keyruo_codex_invalid_request");
  const body = payload as Record<string, unknown>;
  const allowed = new Set(["model", "messages", "stream", "tools"]);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    throw new KeyruoCodexError("KeyRuo Codex 入口只接受 model、messages、stream、tools；生成参数暂不支持", 400, "keyruo_codex_invalid_request");
  }
  if (!KEYRUO_GATEWAY_MODELS.includes(body.model as typeof KEYRUO_GATEWAY_MODELS[number])) throw new KeyruoCodexError(`只支持 ${KEYRUO_GATEWAY_MODELS.join("、")}`, 400, "keyruo_codex_invalid_request");
  if (body.stream !== undefined && typeof body.stream !== "boolean") throw new KeyruoCodexError("stream 必须是布尔值", 400, "keyruo_codex_invalid_request");
  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 32) {
    throw new KeyruoCodexError("messages 需要 1 到 32 条", 400, "keyruo_codex_invalid_request");
  }
  // 无 tools：保持原有纯文本限制；有 tools：校验声明（最多 32、安全标识符）。
  const clientTools = body.tools === undefined ? [] : keyruoCodexDynamicTools(body.tools);
  const system: string[] = [];
  const conversation: ChatMessage[] = [];
  /** 续跑形态：最近一条 assistant 的 tool_calls 与最后一条 tool 结果。 */
  let lastAssistantToolCalls: Array<{ id: string; name: string; arguments: unknown }> | null = null;
  let pendingToolName = "";
  let pendingToolArgsDigest = "";
  let continuation: KeyruoCodexPreparedRequest["continuation"] | undefined;
  for (const message of body.messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) throw new KeyruoCodexError("消息格式不正确", 400, "keyruo_codex_invalid_request");
    const record = message as Record<string, unknown>;
    const role = String(record.role ?? "");
    if (role === "system") {
      if (Object.keys(record).some((key) => key !== "role" && key !== "content")) throw new KeyruoCodexError("system 消息不支持元数据", 400, "keyruo_codex_invalid_request");
      if (conversation.length) throw new KeyruoCodexError("system 消息必须出现在对话之前", 400, "keyruo_codex_invalid_request");
      if (typeof record.content !== "string") throw new KeyruoCodexError("system 消息必须是文本", 400, "keyruo_codex_invalid_request");
      system.push(record.content);
      continue;
    }
    if (role === "tool") {
      // tool 消息只允许出现在 assistant tool_calls 之后，且必须带 tool_call_id。
      if (!record.tool_call_id || typeof record.tool_call_id !== "string") throw new KeyruoCodexError("tool 消息缺少 tool_call_id", 400, "keyruo_codex_invalid_request");
      if (Object.keys(record).some((key) => key !== "role" && key !== "content" && key !== "tool_call_id")) throw new KeyruoCodexError("tool 消息不支持元数据", 400, "keyruo_codex_invalid_request");
      if (!lastAssistantToolCalls) throw new KeyruoCodexError("tool 结果必须跟在 assistant tool_calls 之后", 400, "keyruo_codex_invalid_request");
      const parsed = parseContinuationCallId(record.tool_call_id);
      if (!parsed) throw new KeyruoCodexError("tool_call_id 不是本桥发出的续跑调用", 400, "keyruo_codex_invalid_request");
      const match = lastAssistantToolCalls.find((call) => call.id === record.tool_call_id);
      if (!match) throw new KeyruoCodexError("tool 结果的 tool_call_id 与上一条 assistant tool_calls 不匹配", 400, "keyruo_codex_invalid_request");
      pendingToolName = match.name;
      pendingToolArgsDigest = canonicalArgsDigest(match.arguments);
      continuation = {
        token: parsed.token,
        callId: parsed.callId,
        result: toolResultText(record.content),
        name: match.name,
        argsDigest: pendingToolArgsDigest,
      };
      continue;
    }
    if (role === "assistant") {
      // assistant 可以是纯文本，也可以带 tool_calls（续跑形态）。
      if (record.tool_calls !== undefined) {
        if (!Array.isArray(record.tool_calls) || record.tool_calls.length === 0) throw new KeyruoCodexError("assistant tool_calls 必须是非空数组", 400, "keyruo_codex_invalid_request");
        const calls: Array<{ id: string; name: string; arguments: unknown }> = [];
        for (const call of record.tool_calls) {
          if (!call || typeof call !== "object" || Array.isArray(call)) throw new KeyruoCodexError("assistant tool_calls 格式不正确", 400, "keyruo_codex_invalid_request");
          const fn = (call as Record<string, unknown>).function;
          if (!fn || typeof fn !== "object" || Array.isArray(fn)) throw new KeyruoCodexError("assistant tool_calls 缺少 function", 400, "keyruo_codex_invalid_request");
          const fnRecord = fn as Record<string, unknown>;
          if (typeof (call as Record<string, unknown>).id !== "string" || typeof fnRecord.name !== "string" || fnRecord.arguments === undefined) {
            throw new KeyruoCodexError("assistant tool_calls 缺少 id/name/arguments", 400, "keyruo_codex_invalid_request");
          }
          calls.push({ id: (call as Record<string, unknown>).id as string, name: fnRecord.name, arguments: fnRecord.arguments });
        }
        lastAssistantToolCalls = calls;
        if (Object.keys(record).some((key) => key !== "role" && key !== "content" && key !== "tool_calls")) throw new KeyruoCodexError("assistant 消息不支持元数据", 400, "keyruo_codex_invalid_request");
        continue;
      }
      if (Object.keys(record).some((key) => key !== "role" && key !== "content")) throw new KeyruoCodexError("assistant 消息不支持元数据", 400, "keyruo_codex_invalid_request");
      if (typeof record.content !== "string") throw new KeyruoCodexError("assistant 消息必须是文本", 400, "keyruo_codex_invalid_request");
      conversation.push({ role: "assistant", content: record.content });
      continue;
    }
    if (role !== "user") throw new KeyruoCodexError("只支持 system/user/assistant/tool 消息", 400, "keyruo_codex_invalid_request");
    if (Object.keys(record).some((key) => key !== "role" && key !== "content")) throw new KeyruoCodexError("user 消息不支持元数据", 400, "keyruo_codex_invalid_request");
    if (typeof record.content !== "string") throw new KeyruoCodexError("user 消息必须是文本", 400, "keyruo_codex_invalid_request");
    conversation.push({ role: "user", content: record.content });
  }

/** 回合指纹：模型 + 规范化工具声明 + assistant tool_calls 之前的全部历史。
 *  发起回合与续跑请求都用同一算法，续跑必须重放同一历史与同一工具清单。 */
  // 指纹只覆盖发起回合就能确定的输入：助手 tool_calls 之前的历史与工具清单。
  // 发起回合没有 pendingTool 维度，续跑时也不能加，否则两边永远对不上；待处理
  // 调用的名字与参数摘要由续跑时的 pendingTool 单独比对。
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ model: body.model, tools: clientTools, history: conversation }))
    .digest("hex");

  if (continuation) {
    if (!continuation.result) throw new KeyruoCodexError("tool 结果不能为空", 400, "keyruo_codex_invalid_request");
    return { prompt: "", stream: body.stream === true, clientTools, continuation, fingerprint };
  }
  if (conversation.at(-1)?.role !== "user") throw new KeyruoCodexError("对话必须以 user 消息结束", 400, "keyruo_codex_invalid_request");
  if (lastAssistantToolCalls) throw new KeyruoCodexError("assistant tool_calls 之后必须有 tool 结果", 400, "keyruo_codex_invalid_request");
  // Codex 线程自带系统提示；调用方的 system 作为首段要求附在用户消息前面。
  const prompt = system.length
    ? `${system.join("\n\n")}\n\n---\n\n${JSON.stringify(conversation)}`
    : JSON.stringify(conversation);
  return { prompt, stream: body.stream === true, clientTools, fingerprint };
}


/** 该入口的真实上游编码：官方 Codex app-server 的 README 式配置，不继承 ~/.codex。 */
export function keyruoCodexRuntime(service: PlatformService): { binary: string; codexHome: string; workspace: string } | null {
  const binary = service.config.keyruoCodex?.binary?.trim();
  if (!binary) return null;
  return {
    binary,
    codexHome: join(service.config.dataDir, "keyruo-codex", "home"),
    workspace: join(service.config.dataDir, "keyruo-codex", "workspace"),
  };
}

export async function handleKeyruoCodexGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<boolean> {
  const body = typeof request.body === "string" ? Buffer.from(request.body, "utf8") : rawBody(request);
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return false; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const model = (parsed as Record<string, unknown>).model;
  if (typeof model !== "string" || !model.startsWith("keyruo-codex/")) return false;

  const principal = authenticateGateway(request, service);
  if (!principal) {
    gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
    return true;
  }
  const started = Date.now();
  let status = 500;
  try {
    if (request.method !== "POST" || gatewayEndpoint(request) !== "/v1/chat/completions") {
      throw new KeyruoCodexError("KeyRuo Codex 入口只支持 POST /v1/chat/completions", 400, "keyruo_codex_unsupported_endpoint");
    }
    if (String(request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new KeyruoCodexError("KeyRuo Codex 入口需要 application/json", 415, "keyruo_codex_invalid_request");
    }
    if (body.length > KEYRUO_MAX_BODY_BYTES) throw new KeyruoCodexError("KeyRuo Codex 请求体上限 64 KiB", 413, "keyruo_codex_body_too_large");
    const input = prepareKeyruoCodexRequest(parsed);
    const runtime = keyruoCodexRuntime(service);
    if (!runtime) throw new KeyruoCodexError("KeyRuo Codex 后端未启用（设置 PLATFORM_KEYRUO_CODEX_BIN）", 503, "keyruo_codex_unavailable");
    const apiKey = readKeyruoApiKey(service.config.dataDir, KEYRUO_GATEWAY_ACCOUNT);
    const upstreamModel = String((parsed as Record<string, unknown>).model).slice("keyruo-codex/".length);
    const clientPublicModel = String((parsed as Record<string, unknown>).model);
    let continuationEntry: KeyruoCodexContinuation | null = null;
    let session: KeyruoCodexSession | null = null;
    let turn: KeyruoCodexTurn;
    if (input.continuation) {
      // 续跑：principal + 令牌从回放的 call_id 里取，绝不执行工具，直接把结果喂回同一回合。
      continuationEntry = takeContinuation(principal.id, input.continuation.token);
      if (!continuationEntry) throw new KeyruoCodexError("客户端工具回合已过期或无效（续跑令牌 5 分钟内有效）", 409, "keyruo_codex_continuation_expired");
      if (continuationEntry.pendingCallId !== input.continuation.callId) {
        closeContinuation(continuationEntry);
        throw new KeyruoCodexError("续跑调用 id 与当前待处理调用不匹配", 409, "keyruo_codex_continuation_mismatch");
      }
      if (continuationEntry.fingerprint !== input.fingerprint) {
        closeContinuation(continuationEntry);
        throw new KeyruoCodexError("续跑请求的历史/工具清单与发起回合不一致，拒绝回放", 409, "keyruo_codex_continuation_mismatch");
      }
      if (continuationEntry.pendingTool.name !== input.continuation.name || continuationEntry.pendingTool.argsDigest !== input.continuation.argsDigest) {
        closeContinuation(continuationEntry);
        throw new KeyruoCodexError("续跑调用的工具名或参数与待处理调用不一致", 409, "keyruo_codex_continuation_mismatch");
      }
      session = continuationEntry.session;
      turn = await session.continueWithToolResult(input.continuation.callId, input.continuation.result);
    } else {
      // spawn 前先占会话名额，超限直接拒绝，不先起进程。
      if (!claimSessionSlot()) throw new KeyruoCodexError("KeyRuo Codex 会话数已达上限", 503, "keyruo_codex_sessions_exhausted");
      try {
        session = await openKeyruoCodexSession({ ...runtime, apiKey, model: upstreamModel, dynamicTools: input.clientTools, principalId: principal.id, turnTimeoutMs: 10 * 60_000 });
        turn = await session.prompt(input.prompt);
      } catch (error) {
        releaseSessionSlot();
        throw error;
      }
    }
    if (!session) throw new KeyruoCodexError("Codex 会话缺失", 502, "keyruo_codex_protocol_error");
    // 续跑会把会话从一个回合挪到下一段：旧条目的 TTL 必须清掉，否则会在新回合
    // 等进行中把会话关掉；新的一段重新登记。
    if (continuationEntry) {
      clearTimeout(continuationEntry.ttlTimer);
      continuations.delete(continuationKey(continuationEntry.principalId, continuationEntry.token));
    }
    if (turn.status === "clientTool") {
      // 停在客户端工具：登记续跑（令牌编进 tool call id），回 tool_calls，finish_reason=tool_calls。
      const token = newContinuationToken();
      const callId = continuationCallId(token, turn.toolCalls[0]?.callId ?? turn.turnId);
      // 注册表按 Codex 原始 callId 记录；客户端看到的是带令牌的 callId。
      registerContinuation(principal.id, token, session, turn.turnId, turn.toolCalls[0]?.callId ?? "", {
        name: turn.toolCalls[0]?.tool ?? "",
        argsDigest: canonicalArgsDigest(turn.toolCalls[0]?.arguments),
      }, input.fingerprint);
      const toolCall = {
        id: callId,
        index: 0,
        type: "function",
        function: { name: turn.toolCalls[0]?.tool ?? "", arguments: JSON.stringify(turn.toolCalls[0]?.arguments ?? {}) },
      };
      const id = `chatcmpl-keyruo-${randomBytes(12).toString("hex")}`;
      const created = Math.floor(Date.now() / 1000);
      status = 200;
      reply.header("cache-control", "no-store").header("x-keyruo-codex-turn", turn.turnId);
      if (!input.stream) {
        reply.send({
          id, object: "chat.completion", created, model: clientPublicModel,
          choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
        });
      } else {
        const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
          id, object: "chat.completion.chunk", created, model: clientPublicModel,
          choices: [{ index: 0, delta, finish_reason: finish }],
        });
        reply.type("text/event-stream; charset=utf-8").send([
          `data: ${JSON.stringify(chunk({ role: "assistant", tool_calls: [toolCall] }, null))}\n\n`,
          `data: ${JSON.stringify(chunk({}, "tool_calls"))}\n\n`,
          "data: [DONE]\n\n",
        ].join(""));
      }
      return true;
    }
    if (turn.status !== "completed" || !turn.text.trim()) {
      if (continuationEntry) closeContinuation(continuationEntry);
      else { session.close(); releaseSessionSlot(); }
      throw new KeyruoCodexError(turn.error ? `Codex 回合失败：${turn.error}` : `Codex 未完成本轮（${turn.status}）`, 502, "keyruo_codex_turn_failed");
    }
    const id = `chatcmpl-keyruo-${randomBytes(12).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);
    status = 200;
    reply.header("cache-control", "no-store").header("x-keyruo-codex-turn", turn.turnId);
    if (!input.stream) {
      reply.send({
        id, object: "chat.completion", created, model: clientPublicModel,
        choices: [{ index: 0, message: { role: "assistant", content: turn.text }, finish_reason: "stop" }],
      });
    } else {
      // 官方 Codex 只在回合结束时给出完整文本：这里如实标记为缓冲 SSE。
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
        id, object: "chat.completion.chunk", created, model: clientPublicModel,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      reply.type("text/event-stream; charset=utf-8").send([
        `data: ${JSON.stringify(chunk({ role: "assistant", content: turn.text }, null))}\n\n`,
        `data: ${JSON.stringify(chunk({}, "stop"))}\n\n`,
        "data: [DONE]\n\n",
      ].join(""));
    }
    // 回合完成：释放续跑会话（close 会结束 app-server 子进程）。
    if (continuationEntry) closeContinuation(continuationEntry);
    else { session.close(); releaseSessionSlot(); }
  } catch (error) {
    const failure = error instanceof KeyruoCodexError ? error : new KeyruoCodexError("KeyRuo Codex 请求未完成");
    status = failure.status;
    if (!reply.raw.writableEnded) gatewayError(reply, status, failure.message, failure.code);
  } finally {
    // 只记元数据：模型、状态、耗时、是否流式；不记提示词与正文。
    service.store.recordGatewayRequest({
      ts: started, tokenId: principal.id, engine: "direct", model: typeof model === "string" ? model : KEYRUO_GATEWAY_MODEL,
      status, ms: Date.now() - started, stream: (parsed as Record<string, unknown>).stream === true,
    });
  }
  return true;
}
