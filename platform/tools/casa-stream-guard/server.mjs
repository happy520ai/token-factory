import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { setDefaultResultOrder } from "node:dns";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import path from "node:path";

setDefaultResultOrder("ipv4first");
const UPSTREAM = "https://apikey.casa/v1";
const DEFAULTS = Object.freeze({
  maxAttempts: 2, perAttemptMs: 240_000, totalMs: 480_000,
  backoffMs: 1000, maxRetryAfterMs: 30_000, keepaliveMs: 15_000,
  maxResponseBytes: 8 * 1024 * 1024, maxRequestBytes: 64 * 1024 * 1024,
});
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
const PERMANENT = /context.{0,20}(limit|length|exceed)|余额|balance|insufficient|whitelist|白名单|permission|forbidden|policy|quota|额度|unauthori[sz]ed|invalid.api.key|max_output_tokens/i;
const TEMPORARY = /upstream_http2_stream_error|upstream_error|temporar|overload|rate.?limit|connection|reset|eof|timeout|unavailable|upstream_stream_error/i;

class GuardFailure extends Error {
  constructor(code, { retryable = false, status = 502, retryAfterMs = 0 } = {}) {
    super(code);
    Object.assign(this, { code, retryable, status, retryAfterMs });
  }
}

function abortable(promise, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function upstreamFailure(error, status = 200) {
  const code = typeof error?.code === "string" ? error.code : `http_${status}`;
  const detail = `${code} ${error?.type ?? ""} ${error?.message ?? ""}`;
  const retryable = !PERMANENT.test(detail) &&
    (status === 200 ? TEMPORARY.test(detail) : TRANSIENT_STATUS.has(status));
  return new GuardFailure(code, { retryable, status: status >= 400 ? status : 502 });
}

function jsonError(bytes) {
  try { const item = JSON.parse(bytes.toString("utf8")); return item.error ?? item; }
  catch { return {}; }
}

export function validateSse(bytes, protocol) {
  let done = false;
  let completed = false;
  const choices = new Set();
  const finished = new Set();
  const text = bytes.toString("utf8");
  if (!/\r?\n\r?\n$/.test(text)) throw new GuardFailure("incomplete_sse_frame", { retryable: true });
  for (const block of text.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data) {
      if (event === "error" || event === "response.failed") throw new GuardFailure("upstream_stream_error", { retryable: true });
      continue;
    }
    if (data === "[DONE]") { done = true; continue; }
    let item;
    try { item = JSON.parse(data); }
    catch { throw new GuardFailure("invalid_sse_json", { retryable: true }); }
    if (item.error || item.type === "error" || event === "error" ||
        item.type === "response.failed" || event === "response.failed") {
      throw upstreamFailure(item.error ?? item.response?.error ?? item);
    }
    if (item.type === "response.incomplete" || event === "response.incomplete") {
      throw new GuardFailure("upstream_incomplete");
    }
    if (protocol === "chat") {
      for (const choice of item.choices ?? []) {
        choices.add(choice.index ?? 0);
        if (choice.finish_reason) finished.add(choice.index ?? 0);
      }
    } else if (item.type === "response.completed" || event === "response.completed") {
      if (item.response?.error || ["failed", "incomplete"].includes(item.response?.status)) {
        throw upstreamFailure(item.response.error ?? { code: "upstream_incomplete" });
      }
      completed = true;
    }
  }
  if (protocol === "chat" ? !done || !choices.size || [...choices].some((index) => !finished.has(index)) : !completed) {
    throw new GuardFailure("missing_terminal_frame", { retryable: true });
  }
}

async function readBounded(body, limit, signal) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw new GuardFailure("response_too_large");
      chunks.push(Buffer.from(value));
    }
  } finally {
    // Do not await an uncooperative upstream cancellation on the error path.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function replaySafe(body) {
  return !Array.isArray(body.tools) || body.tools.every((tool) => tool?.type === "function" || tool?.type === "custom");
}

function tokenMatches(received, expected) {
  if (typeof expected !== "string" || !expected) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function loadCasaCredentials(configPath) {
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (config.schemaVersion !== 1) throw new Error("Casa provider configuration schema is invalid");
  const casa = config.config?.providerConfigRules?.providerRules?.find((provider) => provider.providerId === "casa");
  if (!casa?.config?.access?.apiKey) throw new Error("Casa API key is missing");
  return { apiKey: casa.config.access.apiKey, models: casa.config.personalModelIds ?? [] };
}

export function createCasaGuard(options = {}) {
  const limits = { ...DEFAULTS, ...options.limits };
  if (limits.maxAttempts < 1 || limits.maxAttempts > 2 || !Number.isInteger(limits.maxAttempts)) throw new Error("maxAttempts must be 1 or 2");
  if (limits.perAttemptMs <= 0 || limits.perAttemptMs > DEFAULTS.perAttemptMs || limits.totalMs <= 0 || limits.totalMs > DEFAULTS.totalMs) throw new Error("Invalid guard deadline");
  if (options.host && options.host !== "127.0.0.1") throw new Error("Casa guard must bind loopback only");
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = options.logger ?? console.log;
  const counters = { requests: 0, attempts: 0, retries: 0, completed: 0, failed: 0, inFlight: 0 };
  const active = new Set();
  const server = http.createServer((req, res) => {
    void handle(req, res).catch(() => { if (!res.destroyed) res.destroy(); });
  });
  server.headersTimeout = 65_000;
  server.requestTimeout = 65_000;
  server.keepAliveTimeout = 5000;
  const close = server.close.bind(server);
  server.close = (callback) => {
    for (const controller of active) controller.abort(new GuardFailure("service_shutdown"));
    close(callback);
    server.closeAllConnections();
    return server;
  };

  async function handle(req, res) {
    const requestId = randomUUID();
    const started = Date.now();
    const life = new AbortController();
    const totalTimer = setTimeout(() => life.abort(new GuardFailure("total_deadline_exceeded")), limits.totalMs);
    let heartbeat;
    let model;
    let attempts = 0;
    let responseBytes = 0;
    let errorCode = null;
    let logRequest = false;
    active.add(life);
    counters.inFlight += 1;
    const cancel = () => { if (!res.writableFinished) life.abort(new GuardFailure("client_cancel")); };
    res.once("close", cancel);
    req.once("aborted", cancel);
    res.setHeader("x-request-id", requestId);
    function errorReply(error) {
      if (res.destroyed || res.writableEnded) return;
      // No upstream error text is returned: it may contain credentials or request data.
      const payload = JSON.stringify({ error: { code: error.code ?? "guard_failure", type: "upstream_error", message: `Casa request failed (${error.code ?? "guard_failure"})`, attempts, requestId, retryable: false } });
      if (res.headersSent) res.end(`data: ${payload}\n\n`);
      else {
        res.writeHead(error.status ?? 502, { "content-type": "application/json; charset=utf-8" });
        res.end(payload);
      }
    }
    try {
      const route = req.url.split("?")[0];
      if (req.method === "GET" && route === "/api/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ service: "casa-stream-guard", counters: { ...counters, inFlight: Math.max(0, counters.inFlight - 1) }, limits, upstream: UPSTREAM }));
        return;
      }
      const credentials = options.getCredentials?.();
      if (!credentials?.apiKey) throw new GuardFailure("no_credentials", { status: 503 });
      const authorization = String(req.headers.authorization ?? "");
      if (!authorization.startsWith("Bearer ") || !tokenMatches(authorization.slice(7), credentials.apiKey)) {
        throw new GuardFailure("invalid_api_key", { status: 401 });
      }
      const isModels = req.method === "GET" && route === "/v1/models";
      if (!isModels && !(req.method === "POST" && ["/v1/chat/completions", "/v1/responses"].includes(route))) {
        throw new GuardFailure("not_found", { status: 404 });
      }
      counters.requests += 1;
      logRequest = true;
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limits.maxRequestBytes) throw new GuardFailure("request_too_large", { status: 413 });
        chunks.push(chunk);
      }
      const bodyBytes = Buffer.concat(chunks, size);
      let body = {};
      if (!isModels) {
        try { body = JSON.parse(bodyBytes.toString("utf8")); }
        catch { throw new GuardFailure("invalid_json", { status: 400 }); }
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new GuardFailure("invalid_json", { status: 400 });
      }
      model = typeof body.model === "string" ? body.model.slice(0, 200) : undefined;
      const streaming = !isModels && body.stream === true;
      const allowReplay = (isModels || streaming) && replaySafe(body);
      const maxAttempts = allowReplay ? limits.maxAttempts : 1;
      if (streaming) {
        heartbeat = setInterval(() => {
          if (life.signal.aborted || res.destroyed || res.writableEnded || res.writableNeedDrain) return;
          if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          res.write(": keepalive\n\n");
        }, limits.keepaliveMs);
        heartbeat.unref();
      }
      let result;
      for (let index = 0; index < maxAttempts; index += 1) {
        life.signal.throwIfAborted();
        attempts += 1;
        counters.attempts += 1;
        const attempt = new AbortController();
        const timeout = setTimeout(() => attempt.abort(new GuardFailure("per_attempt_deadline_exceeded", { retryable: true })), limits.perAttemptMs);
        const signal = AbortSignal.any([life.signal, attempt.signal]);
        try {
          const headers = { authorization: `Bearer ${credentials.apiKey}`, accept: streaming ? "text/event-stream" : "application/json" };
          if (!isModels) headers["content-type"] = "application/json";
          for (const name of ["user-agent", "x-session-id", "x-request-id"]) if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
          const upstream = await abortable(fetchImpl(UPSTREAM + route.slice(3), {
            method: req.method, headers, body: isModels ? undefined : bodyBytes,
            redirect: "error", signal,
          }), signal);
          const bytes = await readBounded(upstream.body, limits.maxResponseBytes, signal);
          if (upstream.status >= 400) {
            const failure = upstreamFailure(jsonError(bytes), upstream.status);
            const value = upstream.headers.get("retry-after");
            const delay = value && (/^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now());
            failure.retryAfterMs = Number.isFinite(delay) ? Math.max(0, Math.min(delay, limits.maxRetryAfterMs)) : 0;
            throw failure;
          }
          if (streaming) validateSse(bytes, route.endsWith("responses") ? "responses" : "chat");
          result = { bytes, status: upstream.status, contentType: upstream.headers.get("content-type") };
          break;
        } catch (caught) {
          const error = signal.aborted ? signal.reason : caught instanceof GuardFailure ? caught : new GuardFailure("upstream_eof", { retryable: true });
          if (life.signal.aborted) throw life.signal.reason;
          if (!error.retryable || attempts >= maxAttempts) throw error;
          counters.retries += 1;
          const delay = Math.min(Math.max(limits.backoffMs, error.retryAfterMs ?? 0), limits.maxRetryAfterMs);
          await abortable(new Promise((resolve) => {
            const timer = setTimeout(resolve, delay);
            life.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
          }), life.signal);
        } finally {
          clearTimeout(timeout);
          attempt.abort();
        }
      }
      life.signal.throwIfAborted();
      clearInterval(heartbeat);
      responseBytes = result.bytes.length;
      // From here onwards a client write can fail, but a model request can never replay.
      if (!res.headersSent) res.writeHead(result.status, { "content-type": result.contentType ?? (streaming ? "text/event-stream" : "application/json"), "cache-control": "no-cache" });
      if (!res.write(result.bytes)) await once(res, "drain", { signal: life.signal });
      res.end();
      counters.completed += 1;
    } catch (caught) {
      const error = caught instanceof GuardFailure ? caught : new GuardFailure("guard_failure");
      errorCode = error.code;
      counters.failed += 1;
      errorReply(error);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(totalTimer);
      active.delete(life);
      counters.inFlight -= 1;
      res.off("close", cancel);
      req.off("aborted", cancel);
      if (logRequest) logger(JSON.stringify({ requestId, model, ms: Date.now() - started, attempts, errorCode, bytes: responseBytes }));
    }
  }
  server.listen(options.port ?? 8796, "127.0.0.1");
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configPath = process.env.CASA_PROVIDER_CONFIG ?? "C:/Users/Administrator/.zcode/v2/provider_config.json";
  try {
    loadCasaCredentials(configPath);
    const server = createCasaGuard({ getCredentials: () => loadCasaCredentials(configPath) });
    server.on("error", (error) => { console.error(JSON.stringify({ service: "casa-stream-guard", code: error.code ?? "startup_failure" })); process.exitCode = 1; });
    server.on("listening", () => console.log(JSON.stringify({ service: "casa-stream-guard", port: 8796, upstream: UPSTREAM })));
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close(() => process.exit(0)));
  } catch {
    console.error("Casa guard could not read a valid provider configuration");
    process.exitCode = 1;
  }
}
