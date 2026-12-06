import { createServer } from "node:http";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODES = new Set(["verification_required", "upstream_error", "invalid_stream", "disconnected"]);
const CAPTURE_LIMIT = 512 * 1024;
const BODY_LIMIT = 2 * 1024 * 1024;
const FIELDS = {
  connect: [], claim: [], confirm: ["jobId"], complete: ["jobId", "id", "frames"],
  fail: ["jobId", "code"], disconnect: [], shutdown: [], status: [],
};
function failure(status, code, remote = false) {
  return Object.assign(new Error(code), { status, code, remote });
}
function loopbackUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("loopback_gateway_required");
  }
  return url;
}
async function boundedJson(stream, limit) {
  const chunks = [];
  let bytes = 0;
  const iterable = typeof stream.iterator === "function" ? stream.iterator({ destroyOnReturn: false }) : stream;
  for await (const chunk of iterable) {
    const value = Buffer.from(chunk);
    bytes += value.byteLength;
    if (bytes > limit) throw failure(413, "request_too_large");
    chunks.push(value);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const result = JSON.parse(text);
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("shape");
    return result;
  } catch { throw failure(400, "invalid_json"); }
}

/** Loopback control transport only: no browser, cookie, storage or telemetry APIs. */
export async function startArenaBrowserCompanion({
  platformToken, gatewayUrl = "http://127.0.0.1:8480", port = 0,
  fetchImpl = fetch, maxLifetimeMs = 600000, outboundTimeoutMs = 8000,
} = {}) {
  const gateway = loopbackUrl(gatewayUrl);
  if (typeof platformToken !== "string" || !platformToken.length || platformToken.length > 4096 || /[\r\n]/.test(platformToken)) {
    throw new Error("platform_token_required");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535
    || !Number.isInteger(maxLifetimeMs) || maxLifetimeMs < 20 || maxLifetimeMs > 3600000
    || !Number.isInteger(outboundTimeoutMs) || outboundTimeoutMs < 10 || outboundTimeoutMs > 30000) {
    throw new Error("invalid_companion_options");
  }
  const controlNonce = randomBytes(24).toString("base64url");
  let authDigest = null;
  let relayToken = null;
  let expiresAt = null;
  let job = null;
  let confirmed = false;
  let terminal = false;
  let closing = false;
  let busy = false;
  let operation = Promise.resolve();
  let closePromise = null;
  let jobTimer = null;
  let lifetimeTimer = null;
  let sessionTimer = null;
  let localUrl = null;

  const status = () => ({ connected: relayToken !== null, pending: job !== null, confirmed, terminal, expiresAt });
  function clearJob() {
    clearTimeout(jobTimer); jobTimer = null; job = null; confirmed = false;
  }
  async function upstream(action, payload, token) {
    let response;
    try {
      response = await fetchImpl(new URL(`/gw/arena/browser/${action}`, gateway), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(outboundTimeoutMs),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        try { await response.body?.cancel(); } catch { /* Never echo gateway error bodies. */ }
        throw failure(response.status >= 400 && response.status <= 599 ? response.status : 502, "gateway_rejected", true);
      }
      if (!response.body) throw failure(502, "invalid_gateway_response", true);
      try { return await boundedJson(response.body, CAPTURE_LIMIT); }
      catch { throw failure(502, "invalid_gateway_response", true); }
    } catch (error) {
      if (error?.remote === true) throw error;
      throw failure(502, "gateway_unavailable_no_retry", true);
    }
  }
  async function disconnectUpstream() {
    const token = relayToken;
    relayToken = null; platformToken = null; expiresAt = null; terminal = true;
    clearTimeout(sessionTimer); clearJob();
    if (token) {
      try { await upstream("disconnect", {}, token); }
      catch { /* A single best-effort cleanup, never a request retry. */ }
    }
  }
  async function close() {
    if (closePromise) return closePromise;
    closing = true;
    clearTimeout(lifetimeTimer); clearTimeout(sessionTimer); clearTimeout(jobTimer);
    closePromise = (async () => {
      await operation.catch(() => {});
      await disconnectUpstream();
      await new Promise((resolve) => {
        const force = setTimeout(() => server.closeAllConnections(), 1000);
        force.unref();
        server.close(() => { clearTimeout(force); resolve(); });
        server.closeIdleConnections();
      });
    })();
    return closePromise;
  }
  async function dispatch(action, body) {
    if (action === "status") return status();
    if (action === "shutdown") return { ok: true };
    if (action === "disconnect") { await disconnectUpstream(); return { ok: true }; }
    if (terminal) throw failure(409, "companion_session_finished");
    if (action === "connect") {
      if (relayToken) return { ok: true, expiresAt };
      const result = await upstream("connect", {}, platformToken);
      platformToken = null;
      if (typeof result.token !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(result.token)
        || !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now()) {
        throw failure(502, "invalid_gateway_response", true);
      }
      relayToken = result.token; expiresAt = result.expiresAt;
      sessionTimer = setTimeout(() => void close(), Math.min(expiresAt - Date.now(), maxLifetimeMs));
      sessionTimer.unref();
      if (closing) throw failure(410, "companion_closing");
      return { ok: true, expiresAt };
    }
    if (!relayToken) throw failure(409, "connect_required");
    if (action === "claim") {
      if (job) return { job: { ...job } };
      const result = await upstream("claim", {}, relayToken);
      if (result.job === null) return { job: null };
      const value = result.job;
      if (!value || typeof value.id !== "string" || !UUID.test(value.id)
        || typeof value.prompt !== "string" || !value.prompt.trim() || value.prompt.length > 100000
        || !Number.isFinite(value.deadline) || value.deadline <= Date.now()) {
        throw failure(502, "invalid_gateway_response", true);
      }
      job = { id: value.id, prompt: value.prompt, deadline: value.deadline };
      jobTimer = setTimeout(() => void close(), Math.min(job.deadline - Date.now(), maxLifetimeMs));
      jobTimer.unref();
      return { job: { ...job } };
    }
    if (typeof body.jobId !== "string" || !UUID.test(body.jobId) || !job || body.jobId !== job.id) {
      throw failure(409, "job_mismatch");
    }
    if (job.deadline <= Date.now()) throw failure(410, "job_expired");
    if (action === "confirm") {
      if (!confirmed) {
        const result = await upstream("confirm", { jobId: job.id }, relayToken);
        if (result.ok !== true) throw failure(502, "invalid_gateway_response", true);
        confirmed = true;
      }
      return { ok: true };
    }
    if (action === "complete") {
      if (!confirmed) throw failure(409, "confirmation_required");
      if (typeof body.id !== "string" || !UUID.test(body.id) || typeof body.frames !== "string"
        || !body.frames.length || !body.frames.isWellFormed() || Buffer.byteLength(body.frames, "utf8") > CAPTURE_LIMIT) {
        throw failure(400, "invalid_capture");
      }
    } else if (typeof body.code !== "string" || !CODES.has(body.code)) throw failure(400, "invalid_failure_code");
    const payload = action === "complete"
      ? { jobId: job.id, id: body.id, frames: body.frames } : { jobId: job.id, code: body.code };
    const result = await upstream(action, payload, relayToken);
    if (result.ok !== true) throw failure(502, "invalid_gateway_response", true);
    terminal = true; clearJob();
    await disconnectUpstream();
    return { ok: true };
  }
  function send(response, code, value) {
    response.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    response.end(JSON.stringify(value));
  }
  const server = createServer((request, response) => {
    const run = async () => {
      const expectedHost = new URL(localUrl).host;
      if (request.headers.host !== expectedHost || Object.hasOwn(request.headers, "origin")) throw failure(403, "local_control_only");
      const presented = typeof request.headers.authorization === "string" ? request.headers.authorization : "";
      if (!timingSafeEqual(authDigest, createHash("sha256").update(presented).digest())) throw failure(401, "invalid_control_key");
      const action = request.url?.startsWith("/") ? request.url.slice(1) : "";
      if (!Object.hasOwn(FIELDS, action)) throw failure(404, "unknown_control_action");
      if (request.method !== (action === "status" ? "GET" : "POST")) throw failure(405, "method_not_allowed");
      if (closing) throw failure(410, "companion_closing");
      if (busy) throw failure(409, "control_busy");
      busy = true;
      operation = (async () => {
        try {
          let body = {};
          if (action !== "status") {
            if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) throw failure(415, "json_required");
            body = await boundedJson(request, BODY_LIMIT);
          } else if (request.headers["transfer-encoding"] || (request.headers["content-length"] && request.headers["content-length"] !== "0")) {
            throw failure(400, "unexpected_body");
          }
          if (Object.keys(body).some((key) => !FIELDS[action].includes(key))) throw failure(400, "unsupported_parameter");
          const value = await dispatch(action, body);
          if (action === "shutdown") response.once("finish", () => void close());
          send(response, 200, value);
        } catch (error) {
          if (error?.remote === true) await disconnectUpstream();
          if (error?.status === 413) { response.setHeader("connection", "close"); request.resume(); }
          send(response, Number.isInteger(error?.status) ? error.status : 500, { error: { code: error?.code ?? "control_failed" } });
        } finally { busy = false; }
      })();
      await operation;
    };
    void run().catch((error) => send(response, Number.isInteger(error?.status) ? error.status : 500, { error: { code: error?.code ?? "control_failed" } }));
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  const address = server.address();
  localUrl = `http://127.0.0.1:${address.port}`;
  const controlToken = createHmac("sha256", platformToken)
    .update(`arena-browser-tool-control-v1\n${localUrl}\n${controlNonce}`).digest("base64url");
  authDigest = createHash("sha256").update(`Bearer ${controlToken}`).digest();
  lifetimeTimer = setTimeout(() => void close(), maxLifetimeMs);
  lifetimeTimer.unref();
  return Object.freeze({ url: localUrl, controlNonce, close, status });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--token-file") throw new Error("usage: node companion.mjs --token-file EXISTING_PLATFORM_KEY_FILE");
  const platformToken = (await readFile(args[1], "utf8")).trim();
  const companion = await startArenaBrowserCompanion({ platformToken });
  // Only a non-secret address is printed. Keys, prompts and captures stay in memory.
  process.stdout.write(JSON.stringify({ companionUrl: companion.url, controlNonce: companion.controlNonce, connected: false }) + "\n");
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void companion.close());
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { process.stderr.write("Arena companion failed; no credentials were logged.\n"); process.exitCode = 1; });
}
