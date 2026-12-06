import { MaiaClientError } from "./maia-errors.js";
import { MaiaPollingSocket, type MaiaSocketLike, type MaiaSocketMessageEvent } from "./maia-polling.js";
import { MaiaSocketError, encodeSocketIoEvent, parseSocketIoPacket } from "./maia-socket.js";

/**
 * MAIA chat client.
 *
 * MAIA (`app.getmaia.ai`) has no OpenAI-compatible surface. The only way to
 * run a model is its Socket.IO `/chat` namespace on `core.getmaia.ai`, where
 * every message carries a Supabase `access_token` for the workspace. This
 * client speaks that protocol and turns one agent query into an OpenAI-shaped
 * completion.
 *
 * Design constraints taken from the observed upstream (see
 * `maia-protocol.md` in this directory for the captured frame catalog):
 *
 * - One query per request id; the server streams `MAIA_STREAM` frames keyed by
 *   `{chatId, requestId, msgId}` and closes with `MAIA_REQUEST_FINISH`.
 * - `MAIA_PENDING_ACTION` is a *write-tool approval gate*. It is never
 *   auto-approved here: the default decision is `"decline"` and the caller must
 *   pass an explicit `approveTools` callback. Without one the request still
 *   completes, with the tool call refused — MAIA treats that as a normal
 *   outcome, not an error.
 * - `USER_ABORT` is honoured via `AbortSignal`; the socket is closed after the
 *   query finishes so one session never leaks a connection.
 * - Nothing is persisted. The token lives for the lifetime of this object.
 */

export interface MaiaSession {
  accessToken: string;
  workspaceId: string;
  /** Supabase user id; MAIA echoes it in `CHAT_AUTHENTICATE`. */
  userId: string;
}

export interface MaiaQueryInput {
  chatId: string;
  /** Prompt. MAIA stores `msg` as plain text for agent queries. */
  msg: string;
  /** Model id from the picker catalog; `"auto"` lets MAIA choose. */
  model?: string;
  /** Reasoning effort; only meaningful for thinking models. */
  effort?: "low" | "standard" | "high" | "maximum";
  /** Let MAIA search the web for this answer. */
  enableWebSearch?: boolean;
  /** High-precision mode (fact verification pass). Off by default. */
  hpmEnabled?: boolean;
  /** Restrict the answer to the workspace's uploaded files. */
  selectedProjectIds?: string[];
}

export interface MaiaToolCall {
  id: string;
  name: string;
  args: unknown;
}

export interface MaiaQueryResult {
  chatId: string;
  requestId: string;
  msgId: string;
  text: string;
  reasoning: string;
  model: string;
  finishReason: string;
  /** Tool calls MAIA asked approval for, and how each was decided. */
  approvals: Array<{ id: string; name: string; decision: string }>;
  /** Frames the client did not fold into the answer, for diagnostics. */
  events: Array<{ type: string; payload: unknown }>;
}

export interface MaiaQueryOptions {
  signal?: AbortSignal;
  /**
   * Decide a `MAIA_PENDING_ACTION`. Return `true` to approve, anything else
   * to decline. Omit to decline every write tool.
   */
  approveTools?: (call: MaiaToolCall) => boolean | Promise<boolean>;
}

export interface MaiaClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Injectable HTTP transport; used for Engine.IO polling and Supabase refresh. */
  fetch?: typeof globalThis.fetch;
  /** Injectable socket for tests; production defaults to credentialed polling. */
  webSocket?: (url: string) => MaiaSocketLike;
}

const NAMESPACE = "/chat";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STREAM_TYPES = new Set([
  "MAIA_STREAM",
  "MAIA_REASONING_STREAM",
  "MAIA_HPM_ORIGINAL_ANSWER_STREAM",
  "MAIA_HPM_VERIFIED_ANSWER_STREAM",
]);
const STREAM_END_TYPES = new Set([
  "MAIA_STREAM_END",
  "MAIA_REASONING_STREAM_END",
  "MAIA_HPM_ORIGINAL_ANSWER_STREAM_END",
  "MAIA_HPM_VERIFIED_ANSWER_STREAM_END",
]);
/** Codes MAIA sends when the account's allowance is exhausted. */
const USAGE_LIMIT_CODES = new Set([520, 521, 528, 531, 533]);

function newId(): string {
  return crypto.randomUUID();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class MaiaClient {
  readonly baseUrl: string;
  /** Workspace the session belongs to; surfaced for diagnostics and listing. */
  get workspaceId(): string {
    return this.session.workspaceId;
  }
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly request: typeof globalThis.fetch;
  private readonly openSocket: (url: string) => MaiaSocketLike;

  constructor(
    private readonly session: MaiaSession,
    options: MaiaClientOptions = {},
  ) {
    let url: URL;
    try {
      url = new URL(options.baseUrl ?? "https://core.getmaia.ai");
    } catch {
      throw new MaiaClientError("invalid_request", "MAIA baseUrl is not a URL", 400);
    }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
      throw new MaiaClientError("invalid_request", "MAIA baseUrl must be an HTTPS origin without credentials, path, query or fragment", 400);
    }
    if (!UUID.test(session.workspaceId) || !UUID.test(session.userId)) {
      throw new MaiaClientError("invalid_request", "MAIA session requires workspaceId and userId as UUIDs", 400);
    }
    if (typeof session.accessToken !== "string" || !session.accessToken.trim() || session.accessToken.length > 65_536) {
      throw new MaiaClientError("invalid_request", "MAIA session requires a non-empty accessToken", 400);
    }
    this.baseUrl = url.origin;
    this.timeoutMs = Number.isSafeInteger(options.timeoutMs) && (options.timeoutMs as number) > 0 ? (options.timeoutMs as number) : 180_000;
    this.maxResponseBytes = Number.isSafeInteger(options.maxResponseBytes) && (options.maxResponseBytes as number) > 0 ? (options.maxResponseBytes as number) : 8_388_608;
    this.request = options.fetch ?? globalThis.fetch;
    this.openSocket = options.webSocket ?? (() => {
      const socket = new MaiaPollingSocket(this.baseUrl, { fetch: this.request, maxResponseBytes: this.maxResponseBytes });
      return socket as unknown as MaiaSocketLike;
    });
  }

  /**
   * Liveness of the Core polling endpoint only; it does not validate the
   * Supabase session. A full account health check is `refresh()` in the auth
   * manager followed by a real MAIA query.
   */
  async ping(): Promise<boolean> {
    try {
      const response = await this.request(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(10_000) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async query(input: MaiaQueryInput, options: MaiaQueryOptions = {}): Promise<MaiaQueryResult> {
    this.validate(input);
    if (!this.openSocket) throw new MaiaClientError("transport_unavailable", "No MAIA transport available", 500);

    const controller = new AbortController();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = anySignal([controller.signal, timeout, ...(options.signal ? [options.signal] : [])]);

    const chatId = input.chatId;
    const requestId = newId();
    const msgId = newId();
    const authenticationId = newId();

    const text: string[] = [];
    const reasoning: string[] = [];
    const approvals: MaiaQueryResult["approvals"] = [];
    const events: MaiaQueryResult["events"] = [];
    let model = input.model ?? "auto";
    let finishReason = "stop";
    let streamError: string | undefined;

    let socket: MaiaSocketLike;
    try {
      socket = await this.connect(signal);
    } catch (error) {
      if (error instanceof MaiaClientError) throw error;
      if (signal.aborted) throw new MaiaClientError("aborted", "MAIA request was cancelled", 499);
      throw new MaiaClientError("upstream_error", "MAIA polling transport failed", 502);
    }
    const frames = this.readFrames(socket, signal);
    // Arm the frame reader before sending CHAT_AUTHENTICATE: the upstream can
    // reply immediately, and a listener registered afterward loses that ack.
    let nextFrame = frames.next();
    try {
      await this.emit(socket, "message", {
        type: "CHAT_AUTHENTICATE",
        workspaceId: this.session.workspaceId,
        token: this.session.accessToken,
        userId: this.session.userId,
        authenticationId,
      });
      let authenticated = false;
      let subscribeSent = false;
      let subscribed = false;
      let querySent = false;
      let finished = false;
      let sawStreamEnd = false;

      const sendQuery = (): void => {
        void this.emit(socket, "message", {
          type: "MAIA_AGENT_QUERY",
          chatId,
          requestId,
          msgId,
          msg: input.msg,
          workspaceId: this.session.workspaceId,
          token: this.session.accessToken,
          model,
          isAutoModelSelection: model === "auto",
          isPrivate: true,
          enableWebSearch: input.enableWebSearch === true,
          enableInsightHub: false,
          hpmEnabled: input.hpmEnabled === true,
          effort: input.effort ?? "standard",
          ...(input.selectedProjectIds?.length ? { selectedProjectIds: input.selectedProjectIds } : {}),
        });
        querySent = true;
      };

      while (true) {
        const next = await nextFrame;
        if (next.done) break;
        const frame = next.value;
        nextFrame = frames.next();
        if (frame.namespace !== NAMESPACE) continue;
        const payload = frame.args[0];
        if (!isRecord(payload)) continue;
        const type = typeof payload.type === "string" ? payload.type : "";

        // A subscribe failure is fatal for this chat; keep the socket for the
        // error frame, then stop.
        if (type === "CHAT_SUBSCRIBE_FAILED") {
          throw new MaiaClientError("upstream_error", `MAIA refused to subscribe to the chat: ${String(payload.msg ?? "unknown")}`, 502);
        }
        if (type === "CHAT_AUTHENTICATED") {
          if (payload.authenticationId !== authenticationId) continue;
          authenticated = true;
          if (!subscribeSent) {
            await this.emit(socket, "message", {
              type: "CHAT_SUBSCRIBE",
              chatId,
              workspaceId: this.session.workspaceId,
              token: this.session.accessToken,
            });
            subscribeSent = true;
          }
          continue;
        }
        if (type === "CHAT_AUTHENTICATION_REQUIRED") {
          const reason = typeof payload.reason === "string" ? payload.reason : "unknown";
          throw new MaiaClientError("unauthorized", `MAIA rejected the session (${reason}); a fresh access token is required`, 401);
        }
        if (type === "MAIA_UNAUTHORIZED_ERROR") {
          throw new MaiaClientError("unauthorized", "MAIA closed the socket as unauthorized", 401);
        }
        if (type === "MAIA_INACTIVE_WORKSPACE_ERROR") {
          throw new MaiaClientError("forbidden", "MAIA reports the workspace as inactive", 403);
        }
        if (type === "MAIA_CHAT_DOES_NOT_EXIST_ERROR") {
          throw new MaiaClientError("not_found", "MAIA reports the chat does not exist; create it first", 404);
        }
        if (type === "MAIA_SPAM_PROTECTION_ERROR") {
          throw new MaiaClientError("rate_limited", "MAIA spam protection blocked the request", 429);
        }
        if (type === "MAIA_DB_ERROR") {
          throw new MaiaClientError("upstream_error", "MAIA reported a database error", 502);
        }
        if (type === "WS_ERROR") {
          throw new MaiaClientError("upstream_error", `MAIA socket error: ${String(payload.msg ?? "unknown")}`, 502);
        }

        if (type === "CHAT_SUBSCRIBED") {
          if (payload.chatId !== chatId) continue;
          subscribed = true;
          if (!querySent) sendQuery();
          continue;
        }
        if (!authenticated || !subscribed) continue;

        // Frames outside our request are another conversation's traffic.
        if (typeof payload.requestId === "string" && payload.requestId !== requestId) continue;

        if (STREAM_TYPES.has(type)) {
          const chunk = payload.msg;
          if (typeof chunk === "string") {
            (type === "MAIA_REASONING_STREAM" ? reasoning : text).push(chunk);
          } else if (chunk !== undefined) {
            events.push({ type, payload });
          }
          continue;
        }
        if (STREAM_END_TYPES.has(type)) {
          sawStreamEnd = true;
          continue;
        }
        if (type === "MAIA_AUTO_MODEL_SELECTED") {
          const selected = payload.selectedModel;
          if (typeof selected === "string" && selected) model = selected;
          continue;
        }

        if (type === "MAIA_PENDING_ACTION") {
          const decision = await this.decide(payload.action, options.approveTools);
          approvals.push(decision);
          void this.emit(socket, "message", {
            type: "MAIA_AGENT_CONTINUE",
            chatId,
            requestId,
            pendingActionId: decision.id,
            expectedRevision: typeof (payload.action as Record<string, unknown>)?.revision === "number"
              ? (payload.action as Record<string, unknown>).revision
              : 0,
            decision: decision.decision,
            alwaysAllow: false,
            workspaceId: this.session.workspaceId,
            token: this.session.accessToken,
          });
          continue;
        }

        if (type === "MAIA_STREAM_ERROR") {
          const code = typeof payload.code === "number" ? payload.code : 0;
          streamError = String(payload.msg ?? `MAIA stream error ${code}`);
          if (USAGE_LIMIT_CODES.has(code)) {
            throw new MaiaClientError("quota_exhausted", streamError, 429);
          }
          throw new MaiaClientError("upstream_error", streamError, 502);
        }
        if (type === "MAIA_MESSAGE_INTERRUPTED") {
          finishReason = "interrupted";
          finished = true;
          break;
        }
        if (type === "MAIA_ABORTED") {
          finishReason = "aborted";
          finished = true;
          break;
        }
        if (type === "MAIA_REQUEST_FINISH") {
          finished = true;
          break;
        }

        if (type === "CHAT_STATUS_CHANGED" || type === "CHAT_GENERATION_KEEPALIVE" || type === "CHAT_REPLAY_DONE" ||
            type === "MAIA_VISUAL_STARTED" || type === "MAIA_WEB_SEARCH_RESULTS" || type === "MAIA_KNOWLEDGE_STATEMENTS" ||
            type === "MAIA_CHAT_ARTIFACTS" || type === "MAIA_GLOSSARY_USED" || type === "PIPELINE_EVENT") {
          events.push({ type, payload });
          continue;
        }
        // Everything else is protocol we do not model; keep it out of the
        // answer but leave it available for diagnostics.
        events.push({ type, payload });
      }

      if (!subscribed) throw new MaiaClientError("upstream_error", "MAIA socket closed before the chat was subscribed", 502);
      if (streamError) throw new MaiaClientError("upstream_error", streamError, 502);
      if (!finished && !sawStreamEnd) {
        throw new MaiaClientError("invalid_stream", "MAIA closed the socket without finishing the request", 502);
      }

      return {
        chatId,
        requestId,
        msgId,
        text: text.join(""),
        reasoning: reasoning.join(""),
        model,
        finishReason,
        approvals,
        events,
      };
    } catch (error) {
      if (error instanceof MaiaClientError) throw error;
      if (signal.aborted) throw new MaiaClientError("aborted", "MAIA request was cancelled", 499);
      throw new MaiaClientError("upstream_error", `MAIA transport failed: ${(error as Error).message}`, 502);
    } finally {
      controller.abort();
      socket.close();
      await frames.return(undefined).catch(() => undefined);
    }
  }

  /**
   * Approval gate. The default is *decline*: a missing callback, a payload we
   * cannot read, or a tool we do not recognise all refuse the action. MAIA
   * continues the answer either way, so declining is always safe.
   */
  private async decide(
    action: unknown,
    approveTools: MaiaQueryOptions["approveTools"],
  ): Promise<{ id: string; name: string; decision: string }> {
    const record = isRecord(action) ? action : {};
    const id = typeof record.id === "string" ? record.id : "";
    const name = typeof record.name === "string" ? record.name
      : isRecord(record.tool) && typeof record.tool.name === "string" ? record.tool.name
        : "unknown";
    if (!id || !approveTools) return { id, name, decision: "decline" };
    let approved = false;
    try {
      approved = (await approveTools({ id, name, args: record.args ?? record.input ?? null })) === true;
    } catch {
      approved = false;
    }
    return { id, name, decision: approved ? "approve" : "decline" };
  }

  private validate(input: MaiaQueryInput): void {
    if (!UUID.test(input.chatId)) throw new MaiaClientError("invalid_request", "MAIA chatId must be a UUID", 400);
    if (typeof input.msg !== "string" || !input.msg.trim() || input.msg.length > 100_000) {
      throw new MaiaClientError("invalid_request", "MAIA msg must contain between 1 and 100000 characters", 400);
    }
    if (input.effort !== undefined && !["low", "standard", "high", "maximum"].includes(input.effort)) {
      throw new MaiaClientError("invalid_request", "MAIA effort must be low, standard, high or maximum", 400);
    }
    if (input.model !== undefined && (typeof input.model !== "string" || input.model.length > 120)) {
      throw new MaiaClientError("invalid_request", "MAIA model must be a short string", 400);
    }
  }

  // ── transport ────────────────────────────────────────────────────────────

  /** Open the credentialed Engine.IO polling transport and /chat namespace. */
  private async connect(signal: AbortSignal): Promise<MaiaSocketLike> {
    const socket = this.openSocket(this.baseUrl);
    if (socket instanceof MaiaPollingSocket) {
      await socket.connect(signal);
      return socket;
    }
    // Unit tests may inject an already-connected socket; production defaults
    // to polling so it preserves MAIA's server_id affinity cookie.
    if (socket.readyState !== 1) {
      await new Promise<void>((resolve, reject) => {
        const onError = (): void => { cleanup(); reject(new MaiaClientError("upstream_error", "MAIA socket failed to open", 502)); };
        const onOpen = (): void => { cleanup(); resolve(); };
        const cleanup = (): void => {
          socket.removeEventListener("open", onOpen);
          socket.removeEventListener("error", onError);
        };
        socket.addEventListener("open", onOpen);
        socket.addEventListener("error", onError);
        signal.addEventListener("abort", () => { cleanup(); socket.close(); reject(new MaiaClientError("aborted", "MAIA request was cancelled", 499)); }, { once: true });
      });
    }
    return socket;
  }

  private emit(socket: MaiaSocketLike, event: string, payload: unknown): Promise<void> {
    if (socket.readyState !== 1) return Promise.reject(new MaiaClientError("upstream_error", "MAIA socket is not open", 502));
    try {
      const socketPacket = encodeSocketIoEvent(NAMESPACE, event, [payload]);
      socket.send(socketPacket.slice(1));
      return Promise.resolve();
    } catch {
      return Promise.reject(new MaiaClientError("upstream_error", "MAIA socket send failed", 502));
    }
  }

  /** Read Socket.IO events from the selected transport. */
  private async *readFrames(socket: MaiaSocketLike, signal: AbortSignal): AsyncGenerator<{
    namespace: string;
    event: string;
    args: unknown[];
  }> {
    const queue: Array<{ namespace: string; event: string; args: unknown[] } | { error: Error }> = [];
    let closed = false;
    let notify: (() => void) | undefined;
    const wake = (): void => {
      const resume = notify;
      notify = undefined;
      resume?.();
    };
    const onMessage = (raw: MaiaSocketMessageEvent): void => {
      try {
        const text = typeof raw.data === "string" ? raw.data : String(raw.data);
        if (text.length > this.maxResponseBytes) throw new MaiaSocketError("frame exceeds configured response limit");
        const packet = parseSocketIoPacket(text);
        if (packet.type === "connect_error") {
          queue.push({ error: new MaiaClientError("unauthorized", "MAIA refused the namespace connection", 401) });
        } else if (packet.type === "event") {
          queue.push({ namespace: packet.namespace, event: packet.event, args: packet.args });
        }
        wake();
      } catch (error) {
        queue.push({ error: error instanceof MaiaSocketError
          ? new MaiaClientError("invalid_stream", error.message, 502)
          : new MaiaClientError("upstream_error", "MAIA frame decode failed", 502) });
        wake();
      }
    };
    const onClose = (): void => { closed = true; wake(); };
    const onAbort = (): void => { socket.close(); };
    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        while (queue.length) {
          const item = queue.shift()!;
          if ("error" in item) throw item.error;
          yield item;
        }
        if (closed || signal.aborted) return;
        await new Promise<void>((resolve) => { notify = resolve; });
      }
    } finally {
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/** Combine signals without assuming `AbortSignal.any` exists. */
function anySignal(signals: AbortSignal[]): AbortSignal {
  const any = (AbortSignal as { any?: (list: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === "function") return any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) { controller.abort(); break; }
    signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}
