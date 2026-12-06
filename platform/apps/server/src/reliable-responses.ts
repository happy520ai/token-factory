export type JsonObject = Record<string, any>;

export class RelayFailure extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "RelayFailure";
  }
}

export interface RelayOptions {
  signal: AbortSignal;
  fetchAttempt(input: JsonObject, signal: AbortSignal): Promise<Response>;
  emit(event: JsonObject): Promise<void>;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  retryDelayMs?(attempt: number, retryAfterMs: number | null): number;
  onRecovery?(event: { kind: "retry" | "continue"; attempt: number; delayMs: number; reason: string }): void;
  maxBufferedBytes?: number;
}

const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const PERMANENT_ERROR = /usage.?policy|flagged|content.?filter|content.?policy|safety|invalid.?prompt|invalid.?api.?key|incorrect.?api.?key|unauthori[sz]ed|forbidden|insufficient.?quota|insufficient.?balance|payment.?required|context.?length|maximum.?context|invalid.?request|invalid.?parameter|not.?supported|request.?loop.?detected|loop.?detected|request.?looped.?back/i;
const TRANSIENT_ERROR = /temporar|unavailable|overload|rate.?limit|too.?many.?requests|timeout|timed.?out|HTTP\/2|network|terminated|aborted|reset|connection|socket|ECONN|EPIPE|ENET|EAI_AGAIN|UND_ERR|fetch failed|stream.*(fail|closed|reset|interrupt)|server.?error|internal.?error|upstream.?error/i;

export function isPermanentUpstreamError(description: string): boolean {
  return PERMANENT_ERROR.test(description);
}

export function retryDelayMs(attempt: number, retryAfterMs: number | null): number {
  // No attempt limit, but never a busy loop. Honour Retry-After, including dates.
  const backoff = Math.min(30_000, 1000 * 2 ** Math.min(Math.max(0, attempt - 1), 5));
  return Math.max(backoff + Math.floor(Math.random() * 250), retryAfterMs ?? 0);
}

export function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function retryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

function failure(error: unknown, status = 0, after: number | null = null): RelayFailure {
  if (error instanceof RelayFailure) return error;
  const object = error && typeof error === "object" ? error as JsonObject : {};
  const nested = object.error && typeof object.error === "object" ? object.error : object;
  const message = String(nested.message ?? (typeof object.error === "string" ? object.error : null) ?? (error instanceof Error ? error.message : error) ?? "Upstream request failed");
  const defaultCode = error instanceof Error ? error.name : "unknown_upstream_error";
  const code = String(nested.code ?? nested.type ?? defaultCode);
  const description = `${code} ${message}`;
  if (isPermanentUpstreamError(description) || (status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status))) {
    return new RelayFailure(message, code, status >= 400 && status < 500 ? status : 400, false);
  }
  const transient = [408, 409, 425, 429].includes(status) || status >= 500 || (!status && TRANSIENT_ERROR.test(description));
  return new RelayFailure(message, code, status || (transient ? 502 : 400), transient, after);
}

class DownstreamFailure extends Error {
  constructor(readonly original: unknown) { super("Downstream write failed"); }
}

/** Decode whole SSE events, not network chunks (UTF-8 and CRLF can split anywhere). */
async function* responseEvents(response: Response, signal: AbortSignal, limit: number): AsyncGenerator<JsonObject> {
  if (!response.body) throw new RelayFailure("Upstream returned no body", "empty_stream", 502, true);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let lines: string[] = [];
  let eventName = "";
  let eventBytes = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const consume = (line: string): JsonObject | null => {
    if (!line) {
      const data = lines.join("\n");
      lines = [];
      const name = eventName;
      eventName = "";
      eventBytes = 0;
      if (!data || data === "[DONE]") return null;
      try {
        const parsed = JSON.parse(data);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        if (!parsed.type && name) parsed.type = name;
        return parsed;
      } catch {
        throw new RelayFailure("Invalid upstream SSE JSON", "invalid_upstream_event", 502, true);
      }
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5).replace(/^ /, "");
      eventBytes += Buffer.byteLength(value);
      if (eventBytes > limit) throw new RelayFailure("Upstream event exceeds relay buffer limit", "relay_buffer_limit", 413, false);
      lines.push(value);
    } else if (line.startsWith("event:")) eventName = line.slice(6).trim();
    return null;
  };
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (Buffer.byteLength(pending) > limit) throw new RelayFailure("Upstream event exceeds relay buffer limit", "relay_buffer_limit", 413, false);
      for (;;) {
        const at = pending.search(/[\r\n]/);
        if (at < 0 || (!done && pending[at] === "\r" && at === pending.length - 1)) break;
        const line = pending.slice(0, at);
        const width = pending[at] === "\r" && pending[at + 1] === "\n" ? 2 : 1;
        pending = pending.slice(at + width);
        const event = consume(line);
        if (event) yield event;
      }
      if (done) {
        if (pending) { const event = consume(pending); if (event) yield event; }
        const event = consume("");
        if (event) yield event;
        break;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function addUsage(target: JsonObject, source: JsonObject): void {
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "number" && Number.isFinite(value)) target[key] = (target[key] ?? 0) + value;
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      target[key] ??= {};
      addUsage(target[key], value);
    }
  }
}

/** Hold only a possible repeated prefix; arbitrary short repeats are legitimate text. */
class PrefixOverlap {
  private pending = "";
  private decided: boolean;
  constructor(private readonly previous: string) { this.decided = !previous; }
  push(text: string, final = false): string {
    if (this.decided) return text;
    this.pending += text;
    let best = 0;
    let ambiguous = false;
    if (this.previous.startsWith(this.pending) && this.pending.length < this.previous.length) ambiguous = true;
    if (this.pending.startsWith(this.previous)) best = this.previous.length;
    for (let size = Math.min(this.previous.length, 8192); size >= 16; size -= 1) {
      const suffix = this.previous.slice(-size);
      if (suffix.startsWith(this.pending) && this.pending.length < size) ambiguous = true;
      if (this.pending.startsWith(suffix)) { best = Math.max(best, size); break; }
    }
    if (ambiguous && !final) return "";
    const result = this.pending.slice(best);
    this.pending = "";
    this.decided = true;
    return result;
  }
}

function continuation(input: JsonObject, text: string): JsonObject {
  const original = typeof input.input === "string"
    ? [{ role: "user", content: [{ type: "input_text", text: input.input }] }]
    : Array.isArray(input.input) ? input.input : [];
  // previous_response_id cannot represent an interrupted generation. Keep the
  // original history plus the exact public prefix; never invent tool results.
  const result: JsonObject = {
    ...input,
    input: [
      ...original,
      { role: "assistant", content: [{ type: "output_text", text }] },
      { role: "user", content: [{ type: "input_text", text: "The previous response was interrupted. Continue exactly after the assistant text above. Do not repeat its prefix, restart the answer, or redo any tool calls already present in the conversation. Complete the original request." }] },
    ],
    stream: true,
  };
  delete result.previous_response_id;
  return result;
}

/**
 * One downstream response, any number of upstream attempts. Only public text
 * streams immediately. Function calls are committed after a successful terminal
 * event, so an interrupted attempt cannot cause a client to execute half a tool.
 */
export async function relayResponses(input: JsonObject, options: RelayOptions): Promise<JsonObject> {
  const { signal } = options;
  const limit = options.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  const wait = options.wait ?? abortableWait;
  const delay = options.retryDelayMs ?? retryDelayMs;
  const original = structuredClone(input);
  if (original.previous_response_id) throw new RelayFailure("Reliable continuation requires explicit input history, not previous_response_id", "unsupported_continuation", 400, false);
  if ((original.tools ?? []).some((tool: JsonObject) => tool.type !== "function")) {
    throw new RelayFailure("Reliable relay supports client function tools only; server-side tool execution cannot safely be replayed", "unsupported_relay_tool", 400, false);
  }
  let text = "";
  let sequence = 0;
  let messageStarted = false;
  let responseId = "";
  let messageId = "";
  let envelope: JsonObject = {};
  const usage: JsonObject = {};
  const send = async (event: JsonObject): Promise<void> => {
    signal.throwIfAborted();
    try { await options.emit({ ...event, sequence_number: sequence++ }); }
    catch (error) { throw new DownstreamFailure(error); }
  };
  const begin = async (source: JsonObject = {}) => {
    if (responseId) return;
    responseId = String(source.id ?? `resp_relay_${crypto.randomUUID().replaceAll("-", "")}`);
    messageId = `msg_relay_${crypto.randomUUID().replaceAll("-", "")}`;
    envelope = { id: responseId, object: "response", created_at: source.created_at ?? Math.floor(Date.now() / 1000), model: source.model ?? original.model, status: "in_progress", output: [], error: null };
    await send({ type: "response.created", response: { ...envelope } });
    await send({ type: "response.in_progress", response: { ...envelope } });
  };
  const outputText = async (delta: string) => {
    if (!delta) return;
    if (Buffer.byteLength(text) + Buffer.byteLength(delta) > limit) throw new RelayFailure("Response exceeds relay buffer limit", "relay_buffer_limit", 413, false);
    await begin();
    if (!messageStarted) {
      await send({ type: "response.output_item.added", output_index: 0, item: { id: messageId, type: "message", role: "assistant", status: "in_progress", content: [] } });
      await send({ type: "response.content_part.added", output_index: 0, item_id: messageId, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      messageStarted = true;
    }
    await send({ type: "response.output_text.delta", response_id: responseId, output_index: 0, item_id: messageId, content_index: 0, delta });
    text += delta;
  };
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    const request = text ? continuation(original, text) : { ...structuredClone(original), stream: true };
    const overlap = new PrefixOverlap(text);
    const items = new Map<string, JsonObject>();
    let bufferedBytes = 0;
    let sourceText = "";
    let attemptUsage: JsonObject = {};
    let terminal: JsonObject | null = null;
    let recover: RelayFailure | null = null;
    let continuationNeeded = false;
    try {
      const response = await options.fetchAttempt(request, signal);
      signal.throwIfAborted();
      if (!response.ok) {
        const reader = response.body?.getReader();
        let errorText = "";
        if (reader) {
          try {
            while (errorText.length < 16_384) {
              signal.throwIfAborted();
              const { done, value } = await reader.read();
              if (done) break;
              errorText += new TextDecoder().decode(value);
            }
          } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        }
        let error: unknown = errorText || `Upstream HTTP ${response.status}`;
        try { error = JSON.parse(errorText); } catch { /* Preserve a non-JSON error message. */ }
        throw failure(error, response.status, retryAfter(response.headers.get("retry-after")));
      }
      if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
        await response.body?.cancel().catch(() => {});
        throw new RelayFailure("Expected Responses event stream", "invalid_upstream_protocol", 502, false);
      }
      for await (const event of responseEvents(response, signal, limit)) {
        if (event.response?.usage) attemptUsage = event.response.usage;
        else if (event.usage) attemptUsage = event.usage;
        if (event.type === "error" || event.error || event.type === "response.failed") throw failure(event.response?.error ?? event.error ?? event);
        if (event.type === "response.created") await begin(event.response);
        if (event.type === "response.refusal.delta" || event.type === "response.refusal.done") {
          throw new RelayFailure("Upstream declined this request", "content_policy_violation", 400, false);
        }
        if (event.type === "response.output_text.delta") {
          const delta = String(event.delta ?? "");
          sourceText += delta;
          if (Buffer.byteLength(sourceText) > limit) throw new RelayFailure("Response exceeds relay buffer limit", "relay_buffer_limit", 413, false);
          await outputText(overlap.push(delta));
        }
        if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
          const item = event.item;
          if (item?.type === "function_call") {
            const key = String(item.id ?? event.output_index);
            const old = items.get(key);
            bufferedBytes += Buffer.byteLength(JSON.stringify(item)) - (old ? Buffer.byteLength(JSON.stringify(old)) : 0);
            if (bufferedBytes + Buffer.byteLength(text) > limit) throw new RelayFailure("Tool buffer exceeds relay buffer limit", "relay_buffer_limit", 413, false);
            items.set(key, structuredClone(item));
          } else if (item?.type && !["message", "reasoning"].includes(item.type)) {
            throw new RelayFailure(`Unsupported relay output type: ${item.type}`, "unsupported_relay_output", 422, false);
          }
        }
        if (event.type === "response.function_call_arguments.delta" || event.type === "response.function_call_arguments.done") {
          const key = String(event.item_id ?? event.output_index);
          const item = items.get(key);
          if (!item) throw new RelayFailure("Function arguments without a call item", "invalid_upstream_event", 502, false);
          const old = String(item.arguments ?? "");
          item.arguments = event.type.endsWith(".done") ? String(event.arguments ?? old) : old + String(event.delta ?? "");
          bufferedBytes += Buffer.byteLength(item.arguments) - Buffer.byteLength(old);
          if (bufferedBytes + Buffer.byteLength(text) > limit) throw new RelayFailure("Tool buffer exceeds relay buffer limit", "relay_buffer_limit", 413, false);
        }
        if (["response.completed", "response.incomplete"].includes(event.type)) {
          const value = event.response ?? {};
          if (value.error) throw failure(value.error);
          if (value.status && !["completed", "incomplete"].includes(value.status)) throw failure({ message: `Upstream response ended with status ${value.status}` });
          for (const item of value.output ?? []) {
            if (!["message", "reasoning", "function_call"].includes(item.type)) throw new RelayFailure(`Unsupported relay output type: ${item.type}`, "unsupported_relay_output", 422, false);
            if ((item.content ?? []).some((part: JsonObject) => part.type === "refusal")) throw new RelayFailure("Upstream declined this request", "content_policy_violation", 400, false);
          }
          const finalText = (value.output ?? []).filter((item: JsonObject) => item.type === "message")
            .flatMap((item: JsonObject) => item.content ?? []).filter((part: JsonObject) => part.type === "output_text")
            .map((part: JsonObject) => String(part.text ?? "")).join("");
          if (finalText && !sourceText) await outputText(overlap.push(finalText));
          else if (finalText.startsWith(sourceText) && finalText.length > sourceText.length) await outputText(overlap.push(finalText.slice(sourceText.length)));
          await outputText(overlap.push("", true));
          if (event.type === "response.incomplete" || value.status === "incomplete") {
            if (!["max_output_tokens", "length"].includes(value.incomplete_details?.reason)) throw failure(value.error ?? { message: `Upstream response incomplete: ${value.incomplete_details?.reason ?? "unknown"}` });
            continuationNeeded = true;
          } else terminal = value;
          break;
        }
      }
      if (!terminal && !continuationNeeded) {
        await outputText(overlap.push("", true));
        throw new RelayFailure("Upstream stream ended before response.completed", "upstream_stream_interrupted", 502, true);
      }
    } catch (error) {
      if (error instanceof DownstreamFailure) throw error.original;
      signal.throwIfAborted();
      recover = failure(error);
      if (!recover.retryable) throw recover;
      try { await outputText(overlap.push("", true)); }
      catch (writeError) { if (writeError instanceof DownstreamFailure) throw writeError.original; throw writeError; }
    } finally {
      addUsage(usage, attemptUsage);
    }
    signal.throwIfAborted();
    if (!terminal) {
      const delayMs = delay(attempt, recover?.retryAfterMs ?? null);
      options.onRecovery?.({ kind: text || continuationNeeded ? "continue" : "retry", attempt, delayMs, reason: recover?.code ?? "max_output_tokens" });
      await wait(delayMs, signal);
      continue;
    }
    await begin(terminal);
    const calls: JsonObject[] = (terminal.output ?? []).filter((item: JsonObject) => item.type === "function_call");
    const committedCalls = calls.length ? calls : [...items.values()];
    if (!text && !committedCalls.length) {
      const delayMs = delay(attempt, null);
      options.onRecovery?.({ kind: "retry", attempt, delayMs, reason: "empty_response" });
      await wait(delayMs, signal);
      continue;
    }
    const output: JsonObject[] = [];
    if (messageStarted) {
      const part = { type: "output_text", text, annotations: [] };
      const message = { id: messageId, type: "message", role: "assistant", status: "completed", content: [part] };
      await send({ type: "response.output_text.done", output_index: 0, item_id: messageId, content_index: 0, text });
      await send({ type: "response.content_part.done", output_index: 0, item_id: messageId, content_index: 0, part });
      await send({ type: "response.output_item.done", output_index: 0, item: message });
      output.push(message);
    }
    if (Buffer.byteLength(JSON.stringify(committedCalls)) + Buffer.byteLength(text) > limit) throw new RelayFailure("Response exceeds relay buffer limit", "relay_buffer_limit", 413, false);
    for (const item of committedCalls) {
      if (!item.call_id || !item.name || typeof item.arguments !== "string") throw new RelayFailure("Incomplete function call", "invalid_upstream_tool", 502, false);
      try { JSON.parse(item.arguments); } catch { throw new RelayFailure("Invalid function arguments", "invalid_upstream_tool", 502, false); }
    }
    for (const item of committedCalls) {
      const index = output.length;
      const call: JsonObject = { ...item, status: "completed" };
      await send({ type: "response.output_item.added", output_index: index, item: { ...call, arguments: "", status: "in_progress" } });
      await send({ type: "response.function_call_arguments.delta", output_index: index, item_id: call.id, delta: call.arguments });
      await send({ type: "response.function_call_arguments.done", output_index: index, item_id: call.id, arguments: call.arguments });
      await send({ type: "response.output_item.done", output_index: index, item: call });
      output.push(call);
    }
    const result = { ...envelope, status: "completed", output, usage, incomplete_details: null };
    await send({ type: "response.completed", response: result });
    return result;
  }
}
