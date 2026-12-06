// 恢复说明（2026-12-06）：原 arena.ts 随未跟踪文件误删、无 git 副本，
// 本文件由 apps/server/dist/server.cjs（2026-12-05 14:46 构建）内模块切片还原为 JS。
var ArenaClientError = class extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = "ArenaClientError";
  }
};
function invalid(message) {
  throw new ArenaClientError("invalid_request", message, 400);
}
function positiveInteger(value, name, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) invalid(`Invalid Arena ${name}`);
  return value;
}
function validateInput(input, session, options2) {
  if (options2?.allowSideEffects !== true) {
    throw new ArenaClientError("side_effects_not_allowed", "Arena webdev can deploy projects; explicit allowSideEffects: true is required", 400);
  }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const ids = [input?.id, input?.userMessageId, input?.modelAMessageId, input?.modelBMessageId];
  if (ids.some((id) => typeof id !== "string" || !uuid.test(id)) || new Set(ids.map((id) => id.toLowerCase())).size !== 4) {
    invalid("Arena requires four distinct conversation/message UUIDs");
  }
  if (typeof input?.userMessage?.content !== "string" || !input.userMessage.content.trim() || input.userMessage.content.length > 1e5) {
    invalid("Arena content must contain between 1 and 100000 characters");
  }
  for (const key of ["cookie", "recaptchaV3Token"]) {
    const value = session?.[key];
    if (typeof value !== "string" || !value.trim() || value.length > 65536 || /[\r\n\x00]/.test(value)) {
      invalid(`Arena session requires a valid ${key}`);
    }
  }
  const cx = session?.cx;
  if (typeof cx !== "string" && (cx === null || typeof cx !== "object") || typeof cx === "string" && (!cx.trim() || /[\r\n\x00]/.test(cx))) {
    invalid("Arena session requires a valid cx context");
  }
  try {
    if (JSON.stringify(cx).length > 65536) invalid("Arena cx context exceeds the size limit");
  } catch (error) {
    if (error instanceof ArenaClientError) throw error;
    invalid("Arena cx context must be JSON serializable");
  }
}
var ArenaClient = class {
  baseUrl;
  timeoutMs;
  maxResponseBytes;
  maxLineLength;
  request;
  constructor(options2 = {}) {
    let url;
    try {
      url = new URL(options2.baseUrl ?? "https://arena.ai");
    } catch {
      invalid("Invalid Arena baseUrl");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
      invalid("Arena baseUrl must be an HTTPS origin without credentials, path, query or fragment");
    }
    this.baseUrl = url.origin;
    this.timeoutMs = positiveInteger(options2.timeoutMs ?? 12e4, "timeoutMs", 6e5);
    this.maxResponseBytes = positiveInteger(options2.maxResponseBytes ?? 8388608, "maxResponseBytes");
    this.maxLineLength = positiveInteger(options2.maxLineLength ?? 1048576, "maxLineLength");
    this.request = options2.fetch ?? globalThis.fetch;
  }
  async *stream(input, session, options2) {
    validateInput(input, session, options2);
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = AbortSignal.any([controller.signal, timeout, ...options2.signal ? [options2.signal] : []]);
    let reader;
    try {
      signal.throwIfAborted();
      const response = await this.request(`${this.baseUrl}/nextjs-api/stream/post-to-evaluation/${input.id}`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", accept: "text/plain", origin: this.baseUrl, cookie: session.cookie },
        body: JSON.stringify({
          id: input.id,
          userMessageId: input.userMessageId,
          modelAMessageId: input.modelAMessageId,
          modelBMessageId: input.modelBMessageId,
          modality: "webdev",
          userMessage: { content: input.userMessage.content, experimental_attachments: [], metadata: {} },
          cx: session.cx,
          recaptchaV3Token: session.recaptchaV3Token
        }),
        signal
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => void 0);
        if (response.status === 401) throw new ArenaClientError("unauthorized", "Arena session is unauthorized; supply a valid session", 401);
        if (response.status === 403) throw new ArenaClientError("forbidden", "Arena rejected the session or challenge; complete verification through the normal site flow", 403);
        if (response.status === 429) throw new ArenaClientError("rate_limited", "Arena rate limit reached; no retry was attempted", 429);
        throw new ArenaClientError("upstream_error", `Arena upstream returned HTTP ${response.status}`, 502);
      }
      if (!response.body) throw new ArenaClientError("invalid_stream", "Arena returned no response body", 502);
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType && !["text/plain", "text/event-stream", "application/octet-stream", "application/x-ndjson"].includes(contentType)) {
        await response.body.cancel().catch(() => void 0);
        throw new ArenaClientError("invalid_stream", "Arena returned an unsupported response content type", 502);
      }
      reader = response.body.getReader();
      const activeReader = reader;
      const maxBytes = this.maxResponseBytes;
      let bytes = 0;
      async function* chunks() {
        while (true) {
          signal.throwIfAborted();
          const result = await activeReader.read();
          if (result.done) break;
          bytes += result.value.byteLength;
          if (bytes > maxBytes) throw new ArenaClientError("response_too_large", "Arena response exceeds the configured byte limit", 502);
          yield result.value;
        }
      }
      const finished = /* @__PURE__ */ new Set();
      for await (const frame of parseArenaStream(chunks(), { maxLineLength: this.maxLineLength })) {
        signal.throwIfAborted();
        if (frame.type === "finish") finished.add(frame.channel);
        yield frame;
      }
      signal.throwIfAborted();
      if (!finished.has("a") || !finished.has("b")) {
        throw new ArenaClientError("invalid_stream", "Arena did not finish both evaluation channels", 502);
      }
    } catch (error) {
      if (options2.signal?.aborted) throw new ArenaClientError("aborted", "Arena request was cancelled", 499);
      if (timeout.aborted) throw new ArenaClientError("timeout", "Arena request timed out", 504);
      if (error instanceof ArenaClientError) throw error;
      if (error instanceof ArenaStreamError) throw new ArenaClientError("invalid_stream", error.message, 502);
      throw new ArenaClientError("upstream_error", "Arena upstream transport failed", 502);
    } finally {
      controller.abort();
      if (reader) {
        await reader.cancel().catch(() => void 0);
        reader.releaseLock();
      }
    }
  }
  async evaluate(input, session, options2) {
    const channels = {
      a: { text: "", finishReason: "", metadata: {} },
      b: { text: "", finishReason: "", metadata: {} }
    };
    const events = [];
    for await (const frame of this.stream(input, session, options2)) {
      const channel = channels[frame.channel];
      if (frame.type === "text") channel.text += frame.text;
      else if (frame.type === "finish") {
        channel.finishReason = frame.finishReason;
        channel.metadata = frame.metadata;
      } else events.push(frame);
    }
    return { id: input.id, channels, events };
  }
};


export { ArenaClient, ArenaClientError };
