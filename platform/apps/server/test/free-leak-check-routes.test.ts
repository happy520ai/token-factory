import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Fastify from "fastify";
import { test } from "node:test";
import { createSessionToken } from "../src/auth.js";
import { createLeakCheckRoutes } from "../src/leak-check-routes.js";
import { LeakCheck, LeakCheckError } from "../src/leak-check.js";
import { FreeLeakCheck } from "../src/free-leak-check.js";
import { registerFreeLeakCheckRoutes } from "../src/free-leak-check-routes.js";
import type { PlatformService } from "../src/service.js";

/**
 * Route tests for the free online leak-check endpoints. Everything is isolated:
 * no app.ts import, no real network (the online tool is either a duck-typed
 * fake or a real FreeLeakCheck with an injected fake fetch), and no local
 * SQLite (the local tool is a duck-typed fake). The Fastify harness registers
 * the same content-type parsers as app.ts.
 */

const SECRET = "test-session-secret";
const AUTH = { "content-type": "application/json", authorization: "Bearer admin-token" } as const;
const CONSENT = { authorized: true, externalConsent: true };

function authService(): PlatformService {
  return {
    sessionSecret: SECRET,
    store: { authenticate(token: string) {
      if (token === "admin-token") return { id: "admin-1", kind: "admin" as const };
      if (token === "client-token") return { id: "client-1", kind: "client" as const };
      return null;
    } },
  } as unknown as PlatformService;
}

function fakeOnline() {
  const calls: { action: string; args: unknown[] }[] = [];
  let queryBehavior: (q: unknown, providers: unknown) => unknown = (q, providers) => ({ echo: { q, providers } });
  const service = {
    status() { calls.push({ action: "status", args: [] }); return { fake: "status" }; },
    async query(q: unknown, providers: unknown) {
      calls.push({ action: "query", args: [q, providers] });
      return queryBehavior(q, providers);
    },
    async password(prefix: unknown) { calls.push({ action: "password", args: [prefix] }); return { fake: "password", prefix }; },
    close() { calls.push({ action: "close", args: [] }); },
  };
  return {
    service: service as unknown as FreeLeakCheck,
    calls,
    respondWith(behavior: (q: unknown, providers: unknown) => unknown) { queryBehavior = behavior; },
  };
}

function buildApp() {
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024, disableRequestLogging: true });
  // Same parsers as app.ts: keep exact bytes, hand buffers to the handlers.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  return app;
}

async function listen(app: Fastify.FastifyInstance) {
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  return `http://127.0.0.1:${address.port}`;
}

interface RecordedCall { url: string; init: RequestInit }
function fetchRecorder(handler?: (call: RecordedCall) => { status: number; headers?: Record<string, string>; body: string }) {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: RecordedCall = { url: String(input), init: (init ?? {}) as RequestInit };
    calls.push(call);
    if (!handler) throw new Error("network access is forbidden in this test");
    const reply = handler(call);
    return new Response(reply.body, { status: reply.status, headers: reply.headers });
  };
  return { calls, fetchImpl };
}

async function harnessRoutesWithRealOnline(options: { gatewayEnabled?: boolean; handler?: (call: RecordedCall) => { status: number; headers?: Record<string, string>; body: string } } = {}) {
  const recorder = fetchRecorder(options.handler);
  const online = new FreeLeakCheck({ fetchImpl: recorder.fetchImpl, timeoutMs: 2000 });
  const local = {
    gatewayEnabled: options.gatewayEnabled ?? false,
    async query() {
      return { type: "email", queryMasked: "us***@example.invalid", matched: false, recordCount: 0, truncated: false, depthReached: 0, fields: {} };
    },
    async close() { /* fake local */ },
  } as unknown as LeakCheck;
  const routes = createLeakCheckRoutes(authService(), local, online);
  const app = buildApp();
  let sentinel = 0;
  routes.register(app);
  app.all("/gw/*", async (request, reply) => {
    if (await routes.handleGateway(request, reply)) return;
    sentinel += 1;
    reply.code(404).send({ error: "not found" });
  });
  const base = await listen(app);
  return { app, base, recorder, tool: online, sentinel: () => sentinel, close: () => app.close() };
}

test("online status requires an admin token (client tokens and missing credentials are 401), answers from the injected service, and performs no lookups", async () => {
  const online = fakeOnline();
  const app = buildApp();
  registerFreeLeakCheckRoutes(app, authService(), online.service);
  const base = await listen(app);
  try {
    assert.equal((await fetch(`${base}/api/leak-check/online/status`)).status, 401);
    assert.equal((await fetch(`${base}/api/leak-check/online/status`, { headers: { authorization: "Bearer client-token" } })).status, 401);
    const badCookie = await fetch(`${base}/api/leak-check/online/status`, { headers: { cookie: `hub_session=${createSessionToken("wrong-secret")}` } });
    assert.equal(badCookie.status, 401);
    const status = await fetch(`${base}/api/leak-check/online/status`, { headers: { authorization: "Bearer admin-token" } });
    assert.equal(status.status, 200);
    assert.equal(status.headers.get("cache-control"), "no-store");
    assert.equal(status.headers.get("pragma"), "no-cache");
    assert.equal(status.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(await status.json(), { fake: "status" });
    const session = await fetch(`${base}/api/leak-check/online/status`, { headers: { cookie: `hub_session=${createSessionToken(SECRET)}` } });
    assert.equal(session.status, 200);
    assert.deepEqual(online.calls.map((call) => call.action), ["status", "status"]);
  } finally { await app.close(); }
});

test("query reaches the injected service only with both authorized and externalConsent, and forwards q and providers unchanged", async () => {
  const online = fakeOnline();
  const app = buildApp();
  registerFreeLeakCheckRoutes(app, authService(), online.service);
  const base = await listen(app);
  try {
    const url = `${base}/api/leak-check/online/query`;
    const baseBody = { q: "user@example.invalid", providers: ["leakcheck"] };
    assert.equal((await fetch(url, { method: "POST", headers: AUTH, body: JSON.stringify({ ...baseBody, authorized: true }) })).status, 400);
    assert.equal((await fetch(url, { method: "POST", headers: AUTH, body: JSON.stringify({ ...baseBody, externalConsent: true }) })).status, 400);
    assert.equal((await fetch(url, { method: "POST", headers: AUTH, body: JSON.stringify({ ...baseBody, authorized: false, externalConsent: false }) })).status, 400);
    assert.equal((await fetch(url, { method: "POST", headers: AUTH, body: JSON.stringify({ ...baseBody, authorized: true, externalConsent: "yes" }) })).status, 400);

    online.respondWith(() => ({ queryMasked: "us***@example.invalid", matched: false, complete: true, sources: [] }));
    const ok = await fetch(url, { method: "POST", headers: AUTH, body: JSON.stringify({ ...baseBody, ...CONSENT }) });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.deepEqual(await ok.json(), { queryMasked: "us***@example.invalid", matched: false, complete: true, sources: [] });
    assert.deepEqual(online.calls.at(-1), { action: "query", args: ["user@example.invalid", ["leakcheck"]] });
    assert.deepEqual(online.calls.filter((call) => call.action !== "query"), []);
  } finally { await app.close(); }
});

test("online endpoints are strict: allow-listed body keys, JSON only, 2 KB cap, no URL query strings, and exact methods", async () => {
  const online = fakeOnline();
  const app = buildApp();
  registerFreeLeakCheckRoutes(app, authService(), online.service);
  const base = await listen(app);
  try {
    const query = `${base}/api/leak-check/online/query`;
    const password = `${base}/api/leak-check/online/password`;
    const valid = JSON.stringify({ q: "user@example.invalid", providers: ["leakcheck"], ...CONSENT });

    // Arbitrary upstream parameters are rejected, on both routes.
    const hijacked = JSON.stringify({ q: "user@example.invalid", providers: ["leakcheck"], ...CONSENT, url: "https://attacker.example/lookup", apiKey: "k" });
    assert.equal((await fetch(query, { method: "POST", headers: AUTH, body: hijacked })).status, 400);
    assert.equal((await fetch(query, { method: "POST", headers: AUTH, body: JSON.stringify({ q: "user@example.invalid", providers: ["leakcheck"], ...CONSENT, prefix: "ABCDE" }) })).status, 400);
    assert.equal((await fetch(password, { method: "POST", headers: AUTH, body: JSON.stringify({ prefix: "ABCDE", ...CONSENT, q: "user@example.invalid" }) })).status, 400);
    assert.equal((await fetch(password, { method: "POST", headers: AUTH, body: JSON.stringify({ prefix: "ABCDE", ...CONSENT, export: true }) })).status, 400);

    // Personal data must never travel in the URL.
    assert.equal((await fetch(`${base}/api/leak-check/online/status?x=1`, { headers: { authorization: "Bearer admin-token" } })).status, 400);
    assert.equal((await fetch(`${query}?debug=1`, { method: "POST", headers: AUTH, body: valid })).status, 400);

    // Methods are exact per action.
    const getQuery = await fetch(query, { headers: { authorization: "Bearer admin-token" } });
    assert.equal(getQuery.status, 405);
    assert.equal(getQuery.headers.get("allow"), "POST");
    assert.equal((await fetch(query, { method: "PUT", headers: AUTH, body: valid })).status, 405);
    const postStatus = await fetch(`${base}/api/leak-check/online/status`, { method: "POST", headers: AUTH, body: "{}" });
    assert.equal(postStatus.status, 405);
    assert.equal(postStatus.headers.get("allow"), "GET");
    const getPassword = await fetch(password, { headers: { authorization: "Bearer admin-token" } });
    assert.equal(getPassword.status, 405);
    assert.equal(getPassword.headers.get("allow"), "POST");

    // Content type must be application/json; charset parameters are fine.
    assert.equal((await fetch(query, { method: "POST", headers: { ...AUTH, "content-type": "text/plain" }, body: "hi" })).status, 415);
    assert.equal((await fetch(query, { method: "POST", headers: { ...AUTH, "content-type": "application/jsonp" }, body: "{}" })).status, 415);
    assert.equal((await fetch(query, { method: "POST", headers: { ...AUTH, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ q: "user@example.invalid", providers: ["leakcheck"] }) })).status, 400);

    // Bodies above 2 KB are rejected before parsing.
    assert.equal((await fetch(query, { method: "POST", headers: AUTH, body: "x".repeat(3000) })).status, 413);

    // Only single JSON objects are accepted.
    assert.equal((await fetch(query, { method: "POST", headers: AUTH, body: "{oops" })).status, 400);
    assert.equal((await fetch(query, { method: "POST", headers: AUTH, body: "[]" })).status, 400);
    assert.equal((await fetch(query, { method: "POST", headers: AUTH, body: '"just-a-string"' })).status, 400);
    assert.equal((await fetch(query, { method: "POST", headers: AUTH, body: "null" })).status, 400);

    assert.deepEqual(online.calls, []);
  } finally { await app.close(); }
});

test("LeakCheckError status codes pass through (429 keeps retry-after) and unknown failures become a generic 502 without leaking the error", async () => {
  const online = fakeOnline();
  const app = buildApp();
  registerFreeLeakCheckRoutes(app, authService(), online.service);
  const base = await listen(app);
  try {
    const url = `${base}/api/leak-check/online/query`;
    const body = JSON.stringify({ q: "user@example.invalid", providers: ["leakcheck"], ...CONSENT });

    online.respondWith(() => { throw new LeakCheckError("该免费源每秒最多查询一次，请稍后重试", 429); });
    const limited = await fetch(url, { method: "POST", headers: AUTH, body });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "2");
    assert.equal(((await limited.json()) as { error: string }).error, "该免费源每秒最多查询一次，请稍后重试");

    online.respondWith(() => { throw new LeakCheckError("在线查询已停止", 503); });
    assert.equal((await fetch(url, { method: "POST", headers: AUTH, body })).status, 503);

    online.respondWith(() => { throw new Error("secret-upstream-detail-xyz"); });
    const unknown = await fetch(url, { method: "POST", headers: AUTH, body });
    assert.equal(unknown.status, 502);
    const payload = (await unknown.json()) as { error: string };
    assert.equal(payload.error, "在线查询失败，未完成查询；不能视为未命中");
    assert.equal(JSON.stringify(payload).includes("secret-upstream-detail-xyz"), false);
  } finally { await app.close(); }
});

test("online lookups are limited to 10 per credential per minute with separate buckets per credential", async () => {
  const online = fakeOnline();
  const app = buildApp();
  registerFreeLeakCheckRoutes(app, authService(), online.service);
  const base = await listen(app);
  try {
    const url = `${base}/api/leak-check/online/query`;
    const body = JSON.stringify({ q: "user@example.invalid", providers: ["leakcheck"], ...CONSENT });
    for (let index = 0; index < 10; index += 1) {
      assert.equal((await fetch(url, { method: "POST", headers: AUTH, body })).status, 200);
    }
    const limited = await fetch(url, { method: "POST", headers: AUTH, body });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.equal(online.calls.length, 10);
    const session = await fetch(url, { method: "POST", headers: { ...AUTH, authorization: "" }, headers: { "content-type": "application/json", cookie: `hub_session=${createSessionToken(SECRET)}` }, body });
    assert.equal(session.status, 200);
    assert.equal(online.calls.length, 11);
  } finally { await app.close(); }
});

test("createLeakCheckRoutes registers the online routes with the injected real service and closes it on shutdown", async () => {
  const hash = createHash("sha256").update("user@example.invalid").digest("hex").slice(0, 24);
  const harness = await harnessRoutesWithRealOnline({
    handler: (call) => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(call.url.includes("api.xposedornot.com") ? { breaches: [["Adobe"]] } : { success: true, found: 1, sources: [{ name: "Adobe", date: "2020-01-15" }] }) }),
  });
  try {
    const status = await fetch(`${harness.base}/api/leak-check/online/status`, { headers: { authorization: "Bearer admin-token" } });
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as { providers: Array<{ id: string; enabled: boolean }> };
    assert.deepEqual(statusBody.providers.map((provider) => [provider.id, provider.enabled]), [["xposedornot", true], ["leakcheck", true]]);
    assert.deepEqual(harness.recorder.calls, []); // GET status never fetches

    const query = await fetch(`${harness.base}/api/leak-check/online/query`, {
      method: "POST", headers: AUTH,
      body: JSON.stringify({ q: "user@example.invalid", providers: ["leakcheck"], ...CONSENT }),
    });
    assert.equal(query.status, 200);
    const body = (await query.json()) as { matched: boolean; sources: Array<{ state: string; breaches: unknown[] }> };
    assert.equal(body.matched, true);
    assert.deepEqual(body.sources[0].breaches, [{ name: "Adobe", date: "2020-01-15" }]);
    assert.equal(JSON.stringify(body).includes("user@example.invalid"), false);
    assert.equal(harness.recorder.calls.length, 1);
    assert.equal(harness.recorder.calls[0].url, `https://leakcheck.io/api/public?check=${hash}`);

    // Default-enabled XON still rejects missing consent before any fetch.
    const xonBody = { q: "user@example.invalid", providers: ["xposedornot"] };
    for (const consent of [{ authorized: true }, { externalConsent: true }]) {
      const rejected = await fetch(`${harness.base}/api/leak-check/online/query`, {
        method: "POST", headers: AUTH, body: JSON.stringify({ ...xonBody, ...consent }),
      });
      assert.equal(rejected.status, 400);
      assert.equal(harness.recorder.calls.length, 1);
    }
    const xon = await fetch(`${harness.base}/api/leak-check/online/query`, {
      method: "POST", headers: AUTH, body: JSON.stringify({ ...xonBody, ...CONSENT }),
    });
    assert.equal(xon.status, 200);
    const xonResult = await xon.json() as { matched: boolean; sources: Array<{ provider: string; state: string }> };
    assert.equal(xonResult.matched, true);
    assert.equal(xonResult.sources[0].provider, "xposedornot");
    assert.equal(xonResult.sources[0].state, "matched");
    assert.equal(harness.recorder.calls.length, 2);
    assert.equal(harness.recorder.calls[1].url, `https://api.xposedornot.com/v1/check-email/${encodeURIComponent("user@example.invalid")}`);

    // A lowercase prefix is rejected before any fetch.
    const password = await fetch(`${harness.base}/api/leak-check/online/password`, {
      method: "POST", headers: AUTH,
      body: JSON.stringify({ prefix: "abcde", ...CONSENT }),
    });
    assert.equal(password.status, 400);
    assert.equal(harness.recorder.calls.length, 2);
  } finally { await harness.close(); }
  await assert.rejects(harness.tool.password("ABCDE"), (error: unknown) => {
    assert.ok(error instanceof LeakCheckError);
    assert.equal(error.statusCode, 503);
    assert.equal(error.message, "在线查询已停止");
    return true;
  });
});

test("online lookups are never reachable through the model gateway, while the local gateway route still works", async () => {
  const harness = await harnessRoutesWithRealOnline({ gatewayEnabled: true });
  try {
    const body = JSON.stringify({ q: "user@example.invalid", providers: ["leakcheck"], ...CONSENT });
    const hijack = await fetch(`${harness.base}/gw/leak-check/online/query`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer client-token" }, body });
    assert.equal(hijack.status, 404);
    assert.deepEqual(JSON.parse(await hijack.text()), { error: "unknown leak-check endpoint" });
    const control = await fetch(`${harness.base}/gw/leak-check/dig/masking`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer client-token" }, body: JSON.stringify({ q: "user@example.invalid", authorized: true }) });
    assert.equal(control.status, 200);
    assert.equal(harness.sentinel(), 0);
    assert.deepEqual(harness.recorder.calls, []);
  } finally { await harness.close(); }
});

test("the online argument accepts a duck-typed fake service and is closed together with the app", async () => {
  const online = fakeOnline();
  const local = { gatewayEnabled: false, async close() { /* fake local */ } } as unknown as LeakCheck;
  const routes = createLeakCheckRoutes(authService(), local, online.service);
  const app = buildApp();
  routes.register(app);
  const base = await listen(app);
  try {
    const status = await fetch(`${base}/api/leak-check/online/status`, { headers: { authorization: "Bearer admin-token" } });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { fake: "status" });
    const query = await fetch(`${base}/api/leak-check/online/query`, {
      method: "POST", headers: AUTH,
      body: JSON.stringify({ q: "user@example.invalid", providers: ["leakcheck"], ...CONSENT }),
    });
    assert.equal(query.status, 200);
    assert.deepEqual((await query.json()) as unknown, { echo: { q: "user@example.invalid", providers: ["leakcheck"] } });
  } finally { await app.close(); }
  assert.deepEqual(online.calls.at(-1), { action: "close", args: [] });
});
