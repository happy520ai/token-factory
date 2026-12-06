import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { tmpdir } from "node:os";
import { Agent2ApiAdapter } from "@coding-hub/engines";
import { registerControlRoutes, requireAdmin } from "../src/routes.js";
import type { PlatformService } from "../src/service.js";

/** 只监听临时本机端口：真实 adapter 对接假引擎，不读取凭据、不启动实际引擎。 */
async function fixture(t: TestContext, engineFails = false) {
  const calls: Array<{ body: unknown; authorization: string | undefined }> = [];
  const refreshed = { ticks: 0, catalogs: 0 };
  const engine = Fastify({ logger: false });
  t.after(() => engine.close());
  engine.get("/api/custom-providers", async () => ({ providers: [] }));
  engine.get("/api/accounts", async () => ({ providers: [], accounts: [] }));
  engine.post("/api/custom-providers", async (request, reply) => {
    calls.push({ body: request.body, authorization: request.headers.authorization });
    if (engineFails) return reply.code(503).send({ error: "fixture engine unavailable" });
    return { success: true, data: { id: "custom-fixture" } };
  });
  const address = await engine.listen({ host: "127.0.0.1", port: 0 });
  const service = {
    config: { host: "127.0.0.1", port: 8480, dataDir: tmpdir(), logsDir: tmpdir() },
    sessionSecret: "fixture-session-secret",
    store: {
      authenticate: (token: string) => token === "fixture-admin" ? { id: "admin", kind: "admin" } : null,
    },
    adapters: {
      // Keep the real adapter's HTTP create path. Snow tests replace this
      // adapter explicitly with their own in-memory fake.
      agent2api: new Agent2ApiAdapter(address, "fixture-engine-key"),
    },
    snowCheckinManaged: {
      list: () => [],
      credentials: () => [],
      add: (input: { userId: number; label: string; providerId: string; engineAccountId: string }) => ({
        userId: input.userId, label: input.label, hasAccessToken: true, providerId: input.providerId,
        engineAccountId: input.engineAccountId, checkinStatus: "pending", checkedInToday: false,
        checkinDate: null, checkedAt: null, lastError: null, createdAt: Date.now(),
      }),
      remove: () => true,
    },
    routingPolicy: { invalidate: () => undefined },
    mesh: { invalidate: () => undefined },
    aggregator: { tick: async () => { refreshed.ticks += 1; } },
    refreshEngineCatalog: () => { refreshed.catalogs += 1; },
    secrets: { encrypt: (value: string) => `sealed:${value}`, decrypt: (value: string) => value.replace(/^sealed:/, "") },
  } as unknown as PlatformService;
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  app.addHook("preHandler", requireAdmin(service));
  registerControlRoutes(app, service);
  return { app, calls, refreshed, service };
}

for (const protocol of ["chat_completions", "responses"]) {
  test(`custom provider HTTP: ${protocol} reaches the engine unchanged`, async (t) => {
    const { app, calls, refreshed } = await fixture(t);
    const response = await app.inject({
      method: "POST",
      url: "/api/agent2api/custom-providers",
      headers: { authorization: "Bearer fixture-admin" },
      payload: { name: " Test provider ", baseUrl: " https://upstream.invalid/v1 ", apiKey: " fixture-upstream-key ", protocol },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { id: "custom-fixture" });
    assert.deepEqual(calls, [{
      body: { name: "Test provider", baseUrl: "https://upstream.invalid/v1", apiKey: "fixture-upstream-key", protocol },
      authorization: "Bearer fixture-engine-key",
    }]);
    assert.deepEqual(refreshed, { ticks: 1, catalogs: 1 });
    assert.doesNotMatch(response.body, /fixture-upstream-key|fixture-engine-key/);
  });
}

test("custom provider HTTP: omitted protocol preserves the Chat Completions default", async (t) => {
  const { app, calls } = await fixture(t);
  const response = await app.inject({
    method: "POST",
    url: "/api/agent2api/custom-providers",
    headers: { authorization: "Bearer fixture-admin" },
    payload: { name: "Legacy provider", baseUrl: "https://upstream.invalid/v1" },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(calls[0]?.body, {
    name: "Legacy provider",
    baseUrl: "https://upstream.invalid/v1",
    apiKey: "",
    protocol: "chat_completions",
  });
});

test("custom provider HTTP: unauthenticated creation never reaches the engine", async (t) => {
  const { app, calls, refreshed } = await fixture(t);
  const response = await app.inject({
    method: "POST",
    url: "/api/agent2api/custom-providers",
    payload: { name: "Test provider", baseUrl: "https://upstream.invalid/v1", protocol: "responses" },
  });
  assert.equal(response.statusCode, 401);
  assert.equal(calls.length, 0);
  assert.deepEqual(refreshed, { ticks: 0, catalogs: 0 });
});

test("custom provider HTTP: missing name or Base URL never reaches the engine", async (t) => {
  const { app, calls, refreshed } = await fixture(t);
  for (const payload of [{ name: " ", baseUrl: "https://upstream.invalid/v1" }, { name: "Test provider", baseUrl: " " }]) {
    const response = await app.inject({
      method: "POST",
      url: "/api/agent2api/custom-providers",
      headers: { authorization: "Bearer fixture-admin" },
      payload: { ...payload, protocol: "responses" },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /name and baseUrl required/);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(refreshed, { ticks: 0, catalogs: 0 });
});

test("Snow onboarding verifies both credentials, links them, and never returns either secret", async (t) => {
  const state = { providers: [], accounts: [], saved: null as unknown };
  const fake = {
    customProviders: async () => state.providers,
    accountRecords: async () => state.accounts,
    createCustomProvider: async (input: Record<string, unknown>) => {
      state.providers = [{ id: "custom-snow-fixture", name: input.name, baseUrl: input.baseUrl, models: [], mappings: [] }];
      state.accounts = [{ id: "engine-snow-fixture", provider: "custom-snow-fixture" }];
      return { provider: state.providers[0], account: state.accounts[0] };
    },
    setCustomModels: async (_id: string, models: unknown, mappings: unknown) => {
      state.providers[0].models = models;
      state.providers[0].mappings = mappings;
      return { ok: true };
    },
    deleteAccount: async () => ({ ok: true }),
    removeCustomProvider: async () => ({ ok: true }),
  };
  const { app, service } = await fixture(t);
  (service as unknown as { adapters: unknown }).adapters = { agent2api: fake };
  (service as unknown as { snowCheckinManaged: unknown }).snowCheckinManaged = {
    list: () => [],
    credentials: () => [],
    add(input: Record<string, unknown>) {
      state.saved = input;
      return { userId: input.userId, label: input.label, hasAccessToken: true, providerId: input.providerId, engineAccountId: input.engineAccountId };
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/user/self")) return new Response(JSON.stringify({ success: true, data: { id: 105 } }), { status: 200 });
    if (url.endsWith("/v1/chat/completions")) return new Response(JSON.stringify({ model: "claude-fable-5-2", choices: [] }), { status: 200 });
    return originalFetch(input, init);
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await app.inject({
    method: "POST", url: "/api/snow/accounts", headers: { authorization: "Bearer fixture-admin" },
    payload: { userId: 105, label: "account", accessToken: "site-secret", inferenceApiKey: "inference-secret" },
  });
  assert.equal(response.statusCode, 201, response.body);
  assert.deepEqual(state.providers[0].models, [{ id: "claude-fable-5-2", enabled: true, reasoning: "" }]);
  assert.equal((state.saved as Record<string, unknown>).accessToken, "site-secret");
  assert.equal(response.body.includes("site-secret"), false);
  assert.equal(response.body.includes("inference-secret"), false);
});

test("custom provider HTTP: engine failure does not publish or refresh the catalog", async (t) => {
  const { app, calls, refreshed } = await fixture(t, true);
  const response = await app.inject({
    method: "POST",
    url: "/api/agent2api/custom-providers",
    headers: { authorization: "Bearer fixture-admin" },
    payload: { name: "Test provider", baseUrl: "https://upstream.invalid/v1", protocol: "responses" },
  });
  assert.equal(response.statusCode, 502);
  assert.match(response.json().error, /fixture engine unavailable/);
  assert.equal(calls.length, 1);
  assert.deepEqual(refreshed, { ticks: 0, catalogs: 0 });
});
