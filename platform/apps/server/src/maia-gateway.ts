import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { MaiaClientError, MAIA_EFFORTS, maiaModelName, type MaiaEffort, type MaiaToolCall } from "@coding-hub/engines";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import type { PlatformService } from "./service.js";

/**
 * MAIA chat gateway.
 *
 * MAIA is a direct upstream, not a supervised engine: it has no API keys, no
 * OAuth and no account pool. One logged-in session is one upstream identity,
 * and every `MAIA_AGENT_QUERY` carries that session's Supabase
 * `access_token`. So this route works like the Arena gateway — explicit
 * namespace, explicit model prefix, nothing stored.
 *
 * Two ways in:
 *
 *   POST /gw/maia/accounts            log in with email/password/workspaceId (admin only)
 *   GET  /gw/maia/accounts            list account status without credentials
 *   POST /gw/maia/accounts/:id/refresh refresh a token (admin only)
 *   DELETE /gw/maia/accounts/:id      remove one account (admin only)
 *   GET  /gw/maia/capabilities        protocol description, no upstream call
 *   POST /gw/v1/chat/completions      model `maia/<model-id>` (OpenAI shaped)
 *
 * A session is supplied per registration, never persisted, and never
 * refreshed here: Supabase refresh tokens belong to the browser that owns the
 * login. A restart asks for the session again.
 */

const MAIA_MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAIA_NAMESPACE = "/maia";

/** Describes the protocol to callers without making a single outbound request. */
const CAPABILITIES = {
  protocol: {
    kind: "maia-socketio-chat",
    transport: "websocket",
    endpoint: "wss://core.getmaia.ai/socket.io/",
    namespace: "/chat",
    engineIo: "4",
    socketIo: "4",
    notSse: true,
    streaming: false,
    notOpenAiCompatible: true,
    query: "MAIA_AGENT_QUERY",
    streamFrames: [
      "MAIA_STREAM",
      "MAIA_STREAM_END",
      "MAIA_REASONING_STREAM",
      "MAIA_REASONING_STREAM_END",
      "MAIA_REQUEST_FINISH",
    ],
    errors: ["MAIA_STREAM_ERROR", "MAIA_MESSAGE_INTERRUPTED", "MAIA_ABORTED"],
  },
  auth: {
    kind: "supabase-access-token",
    perMessage: true,
    header: "none — the token rides inside every Socket.IO frame",
    oauthAvailable: false,
    apiKeysAvailable: false,
    login: "admin-managed Supabase email/password sign-in with encrypted refresh-token persistence",
    note: "No OAuth/API key exists; gateway uses MAIA's normal email login and user-scoped Supabase access token",
  },
  toolCalls: {
    gate: "MAIA_PENDING_ACTION",
    defaultDecision: "decline",
    neverAutoApproved: true,
    note: "Write tools require an explicit approveTools callback; without one every tool call is refused and the answer still completes",
  },
  limits: { requestBytes: MAIA_MAX_REQUEST_BYTES, msgChars: 100_000 },
  endpoints: {
    accounts: "POST/GET/DELETE /gw/maia/accounts",
    refresh: "POST /gw/maia/accounts/:id/refresh",
    sessions: "MAIA auth sessions are managed by the gateway; client tokens never carry upstream credentials",
    capabilities: "GET /gw/maia/capabilities",
    chat: "POST /gw/v1/chat/completions with model maia/<model-id>; stream:false only", 
  },
};

interface MaiaFailure {
  status: number;
  code: string;
  message: string;
}

function fail(status: number, code: string, message: string): MaiaFailure {
  return { status, code, message };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeError(error: unknown): MaiaFailure {
  if (error instanceof MaiaClientError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  return fail(502, "upstream_error", (error as Error).message);
}

/** MAIA errors are 5xx-shaped upstream refusals; never echo the raw text. */
function completionError(reply: FastifyReply, failure: MaiaFailure, model: string): void {
  gatewayError(reply, failure.status, failure.message, failure.code);
  void model;
}

/** OpenAI-shaped finish reason for a MAIA completion. */
function openAiFinish(reason: string): "stop" | "length" {
  return reason === "interrupted" || reason === "aborted" ? "stop" : "stop";
}

interface ChatBody {
  messages: Array<{ role?: string; content?: string }>;
  model: string;
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  /** MAIA extensions: a real chat id and an effort level. */
  chatId?: string;
  effort?: string;
}

/** Flatten an OpenAI `messages` array into MAIA's single `msg` string. */
function flattenMessages(messages: ChatBody["messages"]): string {
  const parts: string[] = [];
  for (const message of messages ?? []) {
    const role = typeof message?.role === "string" ? message.role : "user";
    const content = typeof message?.content === "string" ? message.content : "";
    if (!content.trim()) continue;
    if (role === "system") parts.push(content);
    else if (role === "assistant") parts.push(`Assistant: ${content}`);
    else parts.push(content);
  }
  return parts.join("\n\n").trim();
}

/**
 * A stable chat id for callers that do not supply one.
 *
 * MAIA keeps conversation state (and a 20-turn cap) per chat, so a random id
 * per request would start a new conversation every time and burn the cap
 * faster. One id per platform instance is the honest default; callers that
 * want fresh threads pass their own `chatId`.
 */
function defaultChatId(service: PlatformService): string {
  const stored = service.store.kvGetJson<string | null>("maia:defaultChatId", null);
  if (stored && UUID.test(stored)) return stored;
  const created = randomUUID();
  service.store.kvSetJson("maia:defaultChatId", created);
  return created;
}

/**
 * Model ids are `maia/<model-id>` (e.g. `maia/gpt-6.2-sol`). `MAIA_NAMESPACE`
 * carries the leading slash because it is also the route prefix; strip it here
 * so the comparison is against `maia/` and not `/maia/`.
 */
function maiaModelOf(requested: string): string | null {
  const prefix = `${MAIA_NAMESPACE.slice(1)}/`;
  if (!requested.startsWith(prefix)) return null;
  const model = requested.slice(prefix.length);
  return model || null;
}

/**
 * Handle a MAIA request. Returns `false` when the request is not in the MAIA
 * namespace, so the caller keeps its existing routing untouched.
 */
export async function handleMaiaGateway(
  request: FastifyRequest,
  reply: FastifyReply,
  service: PlatformService,
): Promise<boolean> {
  const endpoint = gatewayEndpoint(request);
  const inNamespace = endpoint === MAIA_NAMESPACE || endpoint.startsWith(`${MAIA_NAMESPACE}/`);
  const isChat = endpoint === "/v1/chat/completions" && request.method === "POST";
  if (!inNamespace && !isChat) return false;

  // Peek at the model before anything else so a non-MAIA chat request is
  // returned to the engine path untouched.
  let chatModel = "";
  if (isChat) {
    try {
      const parsed = JSON.parse(rawBody(request).toString("utf8")) as Record<string, unknown>;
      chatModel = typeof parsed?.model === "string" ? parsed.model : "";
    } catch {
      gatewayError(reply, 400, "Request body is not valid JSON", "invalid_json");
      return true;
    }
    if (!maiaModelOf(chatModel)) return false;
  }

  const principal = authenticateGateway(request, service);
  if (!principal || principal.via !== "token") {
    gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
    return true;
  }

  const started = Date.now();
  const record = (status: number, model: string, stream: boolean): void => {
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: principal.id,
      engine: "direct",
      model,
      status,
      ms: Date.now() - started,
      stream,
    });
  };

  if (inNamespace && endpoint === `${MAIA_NAMESPACE}/capabilities` && request.method === "GET") {
    reply.send(CAPABILITIES);
    return true;
  }

  // MAIA account setup uses the ordinary email/password login endpoint and
  // keeps refresh tokens encrypted at rest. A gateway client bearer token is
  // never interpreted as an upstream MAIA credential.
  if (inNamespace && (endpoint === `${MAIA_NAMESPACE}/accounts` || endpoint === MAIA_NAMESPACE)) {
    if (principal.kind !== "admin") {
      gatewayError(reply, 403, "MAIA account management requires an admin token", "forbidden");
      return true;
    }
    if (request.method === "GET") {
      reply.send({ accounts: service.maiaAuth.list() });
      return true;
    }
    if (request.method === "POST") {
      let body: Record<string, unknown>;
      try { body = JSON.parse(rawBody(request).toString("utf8")) as Record<string, unknown>; }
      catch { gatewayError(reply, 400, "Request body is not valid JSON", "invalid_json"); return true; }
      if (rawBody(request).length > 64 * 1024) {
        gatewayError(reply, 413, "MAIA login request is too large", "request_too_large");
        return true;
      }
      const email = typeof body.email === "string" ? body.email : "";
      const password = typeof body.password === "string" ? body.password : "";
      const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
      if (!email.trim() || !password || !UUID.test(workspaceId)) {
        gatewayError(reply, 400, "MAIA email, password and workspaceId UUID are required", "invalid_request");
        return true;
      }
      try {
        const account = await service.maiaAuth.login({
          ...(typeof body.id === "string" ? { id: body.id } : {}),
          ...(typeof body.label === "string" ? { label: body.label } : {}),
          email,
          password,
          workspaceId,
        });
        record(201, "maia/session", false);
        reply.code(201).send({ account });
      } catch (error) {
        const message = (error as Error).message;
        const status = /credentials|login rejected/i.test(message) ? 401 : 502;
        record(status, "maia/session", false);
        gatewayError(
          reply,
          status,
          status === 401 ? "MAIA rejected the email/password login" : "MAIA login or workspace discovery failed; check server logs",
          status === 401 ? "maia_login_failed" : "maia_auth_error",
        );
      }
      return true;
    }
    gatewayError(reply, 405, "Method not allowed", "method_not_allowed");
    return true;
  }

  const accountIdMatch = endpoint.match(/^\/maia\/accounts\/([^/]+)(?:\/(refresh))?$/);
  if (inNamespace && accountIdMatch) {
    if (principal.kind !== "admin") {
      gatewayError(reply, 403, "MAIA account management requires an admin token", "forbidden");
      return true;
    }
    const id = decodeURIComponent(accountIdMatch[1]!);
    if (request.method === "POST" && accountIdMatch[2] === "refresh") {
      try {
        const account = await service.maiaAuth.refresh(id);
        record(200, "maia/session-refresh", false);
        reply.send({ account });
      } catch (error) {
        record(502, "maia/session-refresh", false);
        gatewayError(reply, 502, (error as Error).message, "maia_refresh_failed");
      }
      return true;
    }
    if (request.method === "DELETE" && !accountIdMatch[2]) {
      const removed = await service.maiaAuth.delete(id);
      record(removed ? 200 : 404, "maia/session-delete", false);
      if (!removed) gatewayError(reply, 404, "No such MAIA account", "not_found");
      else reply.send({ id, removed: true });
      return true;
    }
    gatewayError(reply, 405, "Method not allowed", "method_not_allowed");
    return true;
  }

  // ── chat completions ───────────────────────────────────────────────────
  if (!isChat) {
    gatewayError(reply, 404, "Unknown MAIA endpoint", "not_found");
    return true;
  }

  let parsed: ChatBody;
  try {
    parsed = JSON.parse(rawBody(request).toString("utf8")) as ChatBody;
  } catch {
    gatewayError(reply, 400, "Request body is not valid JSON", "invalid_json");
    return true;
  }
  if (rawBody(request).length > MAIA_MAX_REQUEST_BYTES) {
    record(413, chatModel, false);
    gatewayError(reply, 413, "MAIA request body exceeds the 2 MiB limit", "request_too_large");
    return true;
  }

  if (parsed.stream === true) {
    record(400, chatModel, true);
    gatewayError(reply, 400, "MAIA currently supports non-stream chat completions only", "stream_not_supported");
    return true;
  }

  const model = maiaModelOf(chatModel)!;
  const msg = flattenMessages(parsed.messages);
  if (!msg) {
    record(400, chatModel, false);
    gatewayError(reply, 400, "MAIA requires at least one non-empty message", "invalid_request");
    return true;
  }

  // A chat id is required by the protocol. MAIA does not create chats over
  // HTTP, so the caller either supplies one or the gateway reuses a stable
  // per-session id. Supplying a real chat id is preferred: MAIA keeps the
  // conversation and its 20-turn cap on the server side.
  const chatId = parsed.chatId && UUID.test(parsed.chatId) ? parsed.chatId : defaultChatId(service);

  const client = service.maiaSessions.default;
  if (!client) {
    record(503, chatModel, false);
    gatewayError(reply, 503, "No MAIA account is connected; POST /gw/maia/accounts first", "maia_no_session");
    return true;
  }

  const controller = new AbortController();
  const onClose = (): void => controller.abort();
  reply.raw.on("close", onClose);

  const effort = MAIA_EFFORTS.includes(parsed.effort as never)
    ? (parsed.effort as MaiaEffort)
    : undefined;
  try {
    const result = await client.query(
      {
        chatId,
        msg,
        model,
        ...(effort ? { effort } : {}),
      },
      { signal: controller.signal },
    );
    reply.raw.off("close", onClose);
    record(200, chatModel, false);
    reply.send({
      id: `chatcmpl-${result.requestId}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: chatModel,
      choices: [{
        index: 0,
        message: { role: "assistant", content: result.text },
        finish_reason: openAiFinish(result.finishReason),
      }],
      maia: {
        chatId: result.chatId,
        requestId: result.requestId,
        msgId: result.msgId,
        selectedModel: result.model,
        modelName: maiaModelName(result.model),
        finishReason: result.finishReason,
        reasoning: result.reasoning || undefined,
        approvals: result.approvals,
        note: result.approvals.length
          ? "MAIA tool calls were declined unless approveTools was set; the answer reflects those decisions"
          : undefined,
      },
    });
  } catch (error) {
    reply.raw.off("close", onClose);
    const failure = safeError(error);
    const aborted = controller.signal.aborted;
    record(aborted ? 499 : failure.status, chatModel, false);
    completionError(reply, aborted ? fail(499, "aborted", "Client disconnected") : failure, chatModel);
  }
  return true;
}

export type { MaiaToolCall };
