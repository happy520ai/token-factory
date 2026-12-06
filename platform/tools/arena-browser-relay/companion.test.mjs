import assert from "node:assert/strict";
import { request } from "node:http";
import { createHmac } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import { startArenaBrowserCompanion } from "./companion.mjs";
import { createBrowserToolSession } from "./browser-tool-session.mjs";

const KEY = "fixture-platform-key-never-printed";
const RELAY = "r".repeat(43);
const JOB_ID = "11111111-1111-4111-8111-111111111111";
const EVALUATION = "22222222-2222-4222-8222-222222222222";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t, options = {}) {
  const calls = [];
  let availableJob = options.noJob ? null : { id: JOB_ID, prompt: "OFFLINE_FIXTURE_PROMPT", deadline: Date.now() + (options.deadlineMs ?? 10000) };
  const fetchImpl = async (url, init) => {
    assert.equal(url.origin, "http://127.0.0.1:8480");
    assert.equal(init.redirect, "error");
    const action = url.pathname.split("/").at(-1);
    assert.equal(init.headers.authorization, "Bearer " + (action === "connect" ? KEY : RELAY));
    calls.push({ action, body: JSON.parse(init.body) });
    if (options.blockConnect && action === "connect") await options.blockConnect;
    if (options.reject === action) return new Response("secret upstream body must not escape", { status: 403 });
    if (options.throwOn === action) throw new Error("SECRET_TRANSPORT_DETAIL");
    if (action === "connect") return Response.json({ token: RELAY, expiresAt: Date.now() + 60000 });
    if (action === "claim") {
      const job = availableJob; availableJob = null;
      return Response.json({ job });
    }
    return Response.json({ ok: true });
  };
  const companion = await startArenaBrowserCompanion({ platformToken: KEY, fetchImpl, maxLifetimeMs: options.maxLifetimeMs ?? 30000 });
  t.after(() => companion.close());
  const controlToken = createHmac("sha256", KEY)
    .update(`arena-browser-tool-control-v1\n${companion.url}\n${companion.controlNonce}`).digest("base64url");
  const headers = { authorization: "Bearer " + controlToken, "content-type": "application/json" };
  async function send(path, body = {}, extra = {}) {
    const result = await fetch(new URL(path, companion.url), {
      method: path === "/status" ? "GET" : "POST", headers: { ...headers, ...extra },
      ...(path === "/status" ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(3000),
    });
    return { status: result.status, body: await result.json() };
  }
  async function ready() { await send("/connect"); await send("/claim"); }
  return { companion, calls, send, ready, headers };
}

function raw(url, { method = "POST", headers = {}, body = "{}" } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, timeout: 3000 }, (res) => {
      let text = ""; res.setEncoding("utf8"); res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) }));
    });
    req.on("error", reject); req.on("timeout", () => req.destroy(new Error("test timeout"))); req.end(body);
  });
}

test("factory binds an ephemeral loopback port without connecting or claiming", async (t) => {
  const f = await fixture(t);
  assert.match(f.companion.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(f.calls.length, 0);
  const status = await f.send("/status");
  assert.deepEqual(Object.keys(status.body), ["connected", "pending", "confirmed", "terminal", "expiresAt"]);
  assert.equal(status.body.connected, false);
  assert.equal(JSON.stringify(status).includes(KEY), false);
  assert.equal(JSON.stringify(status).includes(RELAY), false);
});

test("validates gateway, key and timer options before listening", async () => {
  for (const gatewayUrl of ["https://127.0.0.1:8480", "http://localhost:8480", "http://evil.example:8480", "http://u@127.0.0.1:8480", "http://127.0.0.1:8480/path"]) {
    await assert.rejects(startArenaBrowserCompanion({ platformToken: KEY, gatewayUrl }), /loopback_gateway_required/);
  }
  await assert.rejects(startArenaBrowserCompanion({ platformToken: "bad\r\nkey" }), /platform_token_required/);
  await assert.rejects(startArenaBrowserCompanion({ platformToken: KEY, maxLifetimeMs: -1 }), /invalid_companion_options/);
});

test("each run derives a distinct nonce-bound control credential instead of accepting the platform key", async (t) => {
  const first = await fixture(t); const second = await fixture(t);
  assert.match(first.companion.controlNonce, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(first.companion.controlNonce, second.companion.controlNonce);
  assert.equal((await second.send("/connect", {}, first.headers)).status, 401);
  assert.equal(first.calls.length + second.calls.length, 0);
});

test("rejects missing or incorrect authentication without contacting the gateway", async (t) => {
  const f = await fixture(t);
  for (const authorization of ["", "Bearer incorrect", "Basic irrelevant", "Bearer " + KEY]) {
    assert.equal((await f.send("/connect", {}, { authorization })).status, 401);
  }
  assert.equal(f.calls.length, 0);
});

test("rejects every Origin value and forged Host, including otherwise authenticated requests", async (t) => {
  const f = await fixture(t);
  for (const origin of ["https://arena.ai", "http://127.0.0.1", "null", ""]) {
    assert.equal((await f.send("/connect", {}, { origin })).status, 403);
  }
  const response = await raw(f.companion.url + "/connect", { headers: { ...f.headers, host: "evil.example" } });
  assert.equal(response.status, 403);
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  assert.equal(f.calls.length, 0);
});

test("only fixed paths, methods, JSON bodies and action fields are accepted", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.send("/claim?url=https://evil.example")).status, 404);
  assert.equal((await raw(f.companion.url + "/connect", { method: "GET", headers: f.headers, body: "" })).status, 405);
  assert.equal((await f.send("/connect", {}, { "content-type": "text/plain" })).status, 415);
  assert.equal((await f.send("/connect", { cookie: "must not be forwarded" })).status, 400);
  assert.equal((await raw(f.companion.url + "/connect", { headers: f.headers, body: "not JSON" })).status, 400);
  assert.equal(f.calls.length, 0);
});

test("connect is explicit and idempotent without returning the relay credential", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.send("/claim")).status, 409);
  const first = await f.send("/connect");
  assert.equal(first.status, 200); assert.equal(first.body.ok, true);
  assert.equal((await f.send("/connect")).status, 200);
  assert.deepEqual(f.calls.map((call) => call.action), ["connect"]);
  assert.equal(JSON.stringify(first).includes(RELAY), false);
  assert.equal((await f.send("/status")).body.connected, true);
});

test("empty queue does not poll and repeated explicit claims re-serve a cached job", async (t) => {
  const empty = await fixture(t, { noJob: true }); await empty.send("/connect");
  assert.deepEqual((await empty.send("/claim")).body, { job: null });
  await delay(20); assert.equal(empty.calls.filter((call) => call.action === "claim").length, 1);
  const f = await fixture(t); await f.send("/connect");
  const first = await f.send("/claim"); const second = await f.send("/claim");
  assert.deepEqual(second.body, first.body);
  assert.equal(f.calls.filter((call) => call.action === "claim").length, 1);
  const status = await f.send("/status");
  assert.equal(status.body.pending, true); assert.equal(status.body.confirmed, false);
  assert.equal(JSON.stringify(status).includes("OFFLINE_FIXTURE_PROMPT"), false);
});

test("wrong-job and unconfirmed completions never reach the gateway", async (t) => {
  const f = await fixture(t); await f.ready();
  assert.equal((await f.send("/confirm", { jobId: EVALUATION })).status, 409);
  assert.equal((await f.send("/complete", { jobId: JOB_ID, id: EVALUATION, frames: "fixture" })).status, 409);
  assert.deepEqual(f.calls.map((call) => call.action), ["connect", "claim"]);
});

test("confirmation is explicitly bound and cached rather than retried upstream", async (t) => {
  const f = await fixture(t); await f.ready();
  assert.equal((await f.send("/confirm", { jobId: JOB_ID })).status, 200);
  assert.equal((await f.send("/confirm", { jobId: JOB_ID })).status, 200);
  assert.equal(f.calls.filter((call) => call.action === "confirm").length, 1);
  assert.equal((await f.send("/status")).body.confirmed, true);
});

test("completion forwards only bounded opaque frames then clears and disconnects once", async (t) => {
  const f = await fixture(t); await f.ready(); await f.send("/confirm", { jobId: JOB_ID });
  const body = { jobId: JOB_ID, id: EVALUATION, frames: "OFFLINE_OPAQUE_FIXTURE" };
  const result = await f.send("/complete", body);
  assert.deepEqual(result, { status: 200, body: { ok: true } });
  assert.deepEqual(f.calls.find((call) => call.action === "complete").body, body);
  assert.equal(f.calls.filter((call) => call.action === "disconnect").length, 1);
  assert.deepEqual((await f.send("/status")).body, { connected: false, pending: false, confirmed: false, terminal: true, expiresAt: null });
  assert.equal((await f.send("/claim")).status, 409);
  assert.equal((await f.send("/complete", body)).status, 409);
  assert.equal(f.calls.filter((call) => call.action === "complete").length, 1);
});

test("capture UTF-8 limits, malformed Unicode and unsupported fields fail closed", async (t) => {
  const f = await fixture(t); await f.ready(); await f.send("/confirm", { jobId: JOB_ID });
  for (const frames of ["", "界".repeat(180000), "\ud800"]) {
    assert.equal((await f.send("/complete", { jobId: JOB_ID, id: EVALUATION, frames })).status, 400);
  }
  assert.equal((await f.send("/complete", { jobId: JOB_ID, id: EVALUATION, frames: "fixture", headers: {} })).status, 400);
  assert.equal(f.calls.filter((call) => call.action === "complete").length, 0);
});

test("body cap is enforced before upstream side effects", async (t) => {
  const f = await fixture(t);
  const result = await raw(f.companion.url + "/connect", { headers: f.headers, body: JSON.stringify({ x: "x".repeat(2 * 1024 * 1024) }) });
  assert.equal(result.status, 413);
  assert.equal(f.calls.length, 0);
});

test("explicit cancellation uses an allowlisted code, clears prompt and disconnects", async (t) => {
  const f = await fixture(t); await f.ready();
  assert.equal((await f.send("/fail", { jobId: JOB_ID, code: "secret error text" })).status, 400);
  assert.equal((await f.send("/fail", { jobId: JOB_ID, code: "disconnected" })).status, 200);
  assert.deepEqual(f.calls.find((call) => call.action === "fail").body, { jobId: JOB_ID, code: "disconnected" });
  assert.equal(f.companion.status().terminal, true);
  assert.equal(f.companion.status().pending, false);
});

test("gateway rejection and transport loss are sanitized and never retried", async (t) => {
  for (const options of [{ reject: "confirm" }, { throwOn: "claim" }]) {
    const f = await fixture(t, options); await f.send("/connect");
    let result;
    if (options.reject) { await f.send("/claim"); result = await f.send("/confirm", { jobId: JOB_ID }); }
    else result = await f.send("/claim");
    assert.ok(result.status >= 400);
    assert.equal(JSON.stringify(result).includes("secret"), false);
    assert.equal(JSON.stringify(result).includes("SECRET"), false);
    assert.equal(JSON.stringify(result).includes(RELAY), false);
    assert.equal(f.calls.filter((call) => call.action === (options.reject ?? options.throwOn)).length, 1);
    assert.equal(f.calls.filter((call) => call.action === "disconnect").length, 1);
    assert.equal(f.companion.status().terminal, true);
  }
});

test("overlapping controls are rejected without duplicating a pending operation", async (t) => {
  let release; const blockConnect = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, { blockConnect });
  const pending = f.send("/connect");
  while (!f.calls.length) await delay(2);
  assert.equal((await f.send("/connect")).status, 409);
  release(); assert.equal((await pending).status, 200);
  assert.equal(f.calls.filter((call) => call.action === "connect").length, 1);
});

test("job deadline disconnects and shuts down without automatic retries", async (t) => {
  const f = await fixture(t, { deadlineMs: 120 }); await f.ready();
  await delay(170);
  assert.equal(f.companion.status().connected, false);
  assert.equal(f.companion.status().pending, false);
  assert.equal(f.calls.filter((call) => call.action === "disconnect").length, 1);
});

test("tool session integrates with the real loopback companion and a fixture gateway without leaking its key", async (t) => {
  const f = await fixture(t);
  let state = { phase: "idle", jobId: null, hookReady: true, deadline: null, consentedAt: null, error: null };
  let capture = null;
  const evaluations = [];
  const page = vm.createContext({ window: {
    location: { origin: "https://arena.ai", href: "https://arena.ai/code" },
    fetch() { throw new Error("Arena must never be contacted by an offline test"); },
    addEventListener() {}, postMessage() {},
    __arenaBrowserToolRelay: {
      status: () => ({ ...state }),
      begin(job) { state = { ...state, phase: "awaiting_consent", jobId: job.id, deadline: job.deadline }; return this.status(); },
      arm(id) { assert.equal(id, JOB_ID); state.phase = "armed"; return this.status(); },
      take(id) { assert.equal(id, JOB_ID); return capture; },
      finish(id) { assert.equal(id, JOB_ID); state.phase = "finished"; state.jobId = null; capture = null; return this.status(); },
    },
  } });
  const tab = { playwright: { async evaluate(fn, arg) {
    evaluations.push({ source: fn.toString(), arg }); page.__arg = arg;
    return vm.runInContext(`(${fn.toString()})(__arg)`, page);
  } } };
  const session = createBrowserToolSession({ tab, companionUrl: f.companion.url, controlNonce: f.companion.controlNonce, platformToken: KEY });
  await session.connect();
  assert.equal((await session.prepare()).phase, "awaiting_consent");
  state.phase = "consented"; state.consentedAt = Date.now();
  await session.confirm({ jobId: JOB_ID, prompt: "OFFLINE_FIXTURE_PROMPT", sideEffectsAccepted: true });
  assert.equal((await session.inspect()).phase, "armed");
  capture = { jobId: JOB_ID, id: EVALUATION, frames: "OFFLINE_CAPTURE_FIXTURE" }; state.phase = "captured";
  assert.equal((await session.complete(JOB_ID)).gatewayAccepted, true);
  assert.equal((await session.inspect()).phase, "finished");
  assert.deepEqual(f.calls.map((call) => call.action), ["connect", "claim", "confirm", "complete", "disconnect"]);
  assert.equal(JSON.stringify(evaluations).includes(KEY), false);
  assert.equal(JSON.stringify(evaluations).includes(RELAY), false);
});

test("lifetime expiry and shutdown close the listener and clean up credentials", async (t) => {
  const timed = await fixture(t, { maxLifetimeMs: 100 }); await timed.send("/connect");
  await delay(150); assert.equal(timed.companion.status().connected, false);
  const f = await fixture(t); await f.send("/connect");
  assert.equal((await f.send("/shutdown")).status, 200);
  await delay(30); await f.companion.close();
  await assert.rejects(f.send("/status"));
  assert.equal(f.calls.filter((call) => call.action === "disconnect").length, 1);
});
