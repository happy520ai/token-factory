import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { loadConfig } from "../src/config.js";
import { registerControlRoutes, requireAdmin } from "../src/routes.js";
import { PlatformService } from "../src/service.js";

const URL = "/api/routing-policy/preferred-account";
const SLOT = "routing:preferredAccountId";

/** Real service/store and admin hooks; engine methods never leave this fixture. */
function fixture(t: TestContext, raw = false, enabled = true) {
  const dataDir = mkdtempSync(join(tmpdir(), "hub-routing-preference-"));
  const env = {
    PLATFORM_ROOT: dataDir,
    PLATFORM_DATA_DIR: dataDir,
    PLATFORM_ROUTING_POLICY: enabled ? "on" : "off",
  };
  const writes: Array<{ model: string; profile: Record<string, unknown> | null }> = [];
  const state = { accountError: false };
  const createService = () => {
    const current = PlatformService.create(loadConfig(env), env);
    t.mock.method(current.adapters.agent2api, "accountRecords", async () => {
      if (state.accountError) throw new Error("fixture engine unavailable");
      return [
        { id: "automatic", provider: "p1", enabled: true },
        { id: "manual", provider: "p2", enabled: true, apiKey: "PRIVATE-fixture-key" },
        { id: "disabled", provider: "p2", enabled: false },
      ];
    });
    t.mock.method(current.adapters.agent2api, "usageResults", async () => [
      { id: "automatic", at: Date.now(), usage: { credits: [{ remain: 10, expireAt: Date.now() + 86_400_000 }] } },
      { id: "manual", at: Date.now(), usage: { credits: [{ remain: 10, expireAt: Date.now() + 30 * 86_400_000 }] } },
    ]);
    t.mock.method(current.adapters.agent2api, "models", async () => [{ id: "m1" }]);
    t.mock.method(current.adapters.agent2api, "routingQueue", async () => ({
      ordered: [
        { id: "automatic", provider: "p1", state: "usable" },
        { id: "manual", provider: "p2", state: "usable" },
      ],
      blocked: [],
    }));
    t.mock.method(current.adapters.agent2api, "saveRoutingProfile", async (model, profile) => {
      writes.push({ model, profile });
      return {};
    });
    return current;
  };
  let service = createService();
  const app = Fastify({ logger: false });
  if (raw) {
    app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, input, done) => {
      (request as unknown as { rawBody?: Buffer }).rawBody = input as Buffer;
      done(null, input);
    });
  }
  app.addHook("preHandler", requireAdmin(service));
  registerControlRoutes(app, service);
  const headers = { authorization: `Bearer ${service.adminToken}`, "content-type": "application/json" };
  const post = (body: unknown) => app.inject({ method: "POST", url: URL, headers, payload: JSON.stringify(body) });
  t.after(async () => {
    await app.close();
    service.routingPolicy.stop();
    service.store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    app, headers, post, state, writes,
    get service() { return service; },
    restart: () => {
      service.routingPolicy.stop();
      service.store.close();
      service = createService();
      return service;
    },
  };
}

test("preferred-account admin route persists a trimmed choice, reports it and clears back to expiry", async (t) => {
  const f = fixture(t);
  const selected = await f.post({ accountId: "  manual  " });
  assert.equal(selected.statusCode, 200, selected.body);
  assert.equal(selected.json().preferredAccountId, "manual");
  assert.equal(selected.json().mode, "manual");
  assert.equal(f.service.store.kvGetJson(SLOT, null), "manual");
  assert.deepEqual(f.writes.at(-1)?.profile?.accountOrder, { p2: ["manual"], p1: ["automatic"] });
  assert.equal(f.writes.at(-1)?.profile?.sticky, "off");
  assert.deepEqual(f.writes.at(-1)?.profile?.excludedAccounts, []);
  const snapshot = await f.app.inject({ url: "/api/routing-policy", headers: f.headers });
  assert.equal(snapshot.statusCode, 200, snapshot.body);
  assert.equal(snapshot.json().preferredAccountId, "manual");
  assert.doesNotMatch(snapshot.body, /PRIVATE-fixture-key|apiKey/);

  const cleared = await f.post({ accountId: null });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal(cleared.json().preferredAccountId, null);
  assert.equal(cleared.json().mode, "expiry");
  assert.equal(f.service.store.kvGetJson(SLOT, "missing"), null);
  assert.deepEqual(f.writes.at(-1)?.profile?.accountOrder, { p1: ["automatic"] });
});

test("switching the preferred account replaces the previous manual routing order", async (t) => {
  const f = fixture(t);
  assert.equal((await f.post({ accountId: "manual" })).statusCode, 200);
  assert.deepEqual(f.writes.at(-1)?.profile?.accountOrder, { p2: ["manual"], p1: ["automatic"] });
  const switched = await f.post({ accountId: "automatic" });
  assert.equal(switched.statusCode, 200, switched.body);
  assert.equal(switched.json().preferredAccountId, "automatic");
  assert.equal(switched.json().models[0]?.preferredAccountId, "automatic");
  assert.equal(f.service.store.kvGetJson(SLOT, null), "automatic");
  assert.deepEqual(f.writes.at(-1)?.profile?.accountOrder, { p1: ["automatic"] });
  const cleared = await f.post({ accountId: null });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal(cleared.json().mode, "expiry");
  assert.equal(cleared.json().models[0]?.preferredAccountId, null);
  assert.deepEqual(f.writes.at(-1)?.profile?.accountOrder, { p1: ["automatic"] });
});

test("disabled automatic policy stays idle until an explicit admin preference operation", async (t) => {
  const f = fixture(t, false, false);
  assert.equal(f.service.routingPolicy.snapshot().enabled, false);
  assert.equal(await f.service.routingPolicy.prepareModel("m1"), false);
  assert.deepEqual(f.writes, []);
  const selected = await f.post({ accountId: "manual" });
  assert.equal(selected.statusCode, 200, selected.body);
  assert.equal(selected.json().enabled, false);
  assert.equal(selected.json().mode, "manual");
  assert.deepEqual(f.writes.at(-1)?.profile?.accountOrder, { p2: ["manual"], p1: ["automatic"] });
  const count = f.writes.length;
  assert.equal(await f.service.routingPolicy.prepareModel("m1"), false);
  assert.equal(f.writes.length, count);
  const cleared = await f.post({ accountId: null });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal(cleared.json().mode, "expiry");
  assert.equal(cleared.json().preferredAccountId, null);
});

test("preferred-account route rejects missing auth and client tokens without changing routing", async (t) => {
  const f = fixture(t);
  const client = f.service.store.createToken("fixture-client");
  for (const authorization of [undefined, `Bearer ${client.token}`]) {
    const response = await f.app.inject({
      method: "POST", url: URL,
      headers: authorization ? { authorization } : {},
      payload: { accountId: "manual" },
    });
    assert.equal(response.statusCode, 401, response.body);
  }
  assert.equal(f.service.routingPolicy.snapshot().preferredAccountId, null);
  assert.equal(f.service.store.kvGetJson(SLOT, null), null);
  assert.deepEqual(f.writes, []);
});

for (const raw of [false, true]) {
  test(`preferred-account route validates JSON and account eligibility with raw parser ${raw}`, async (t) => {
    const f = fixture(t, raw);
    for (const body of [null, [], "manual", {}, { accountId: "" }, { accountId: "  " }, { accountId: 1 },
      { accountId: false }, { accountId: [] }, { accountId: {} }, { accountId: "missing" }, { accountId: "disabled" }]) {
      const response = await f.post(body);
      assert.equal(response.statusCode, 400, `${JSON.stringify(body)}: ${response.body}`);
    }
    const malformed = await f.app.inject({ method: "POST", url: URL, headers: f.headers, payload: "{" });
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal(f.service.routingPolicy.snapshot().preferredAccountId, null);
    assert.equal(f.service.store.kvGetJson(SLOT, null), null);
    assert.deepEqual(f.writes, []);
  });
}

test("preferred-account route preserves the saved preference when account lookup fails", async (t) => {
  const f = fixture(t);
  assert.equal((await f.post({ accountId: "manual" })).statusCode, 200);
  const count = f.writes.length;
  f.state.accountError = true;
  const response = await f.post({ accountId: "automatic" });
  assert.equal(response.statusCode, 502, response.body);
  assert.match(response.json().error, /fixture engine unavailable/);
  assert.equal(f.service.routingPolicy.snapshot().preferredAccountId, "manual");
  assert.equal(f.service.store.kvGetJson(SLOT, null), "manual");
  assert.equal(f.writes.length, count);
});

test("preferred-account route does not activate or clear a preference if persistence fails", async (t) => {
  const f = fixture(t);
  assert.equal((await f.post({ accountId: "manual" })).statusCode, 200);
  const count = f.writes.length;
  t.mock.method(f.service.store, "kvSetJson", () => { throw new Error("fixture store unavailable"); });
  for (const accountId of ["automatic", null]) {
    const response = await f.post({ accountId });
    assert.equal(response.statusCode, 502, response.body);
    assert.match(response.json().error, /fixture store unavailable/);
    assert.equal(f.service.routingPolicy.snapshot().preferredAccountId, "manual");
    assert.equal(f.service.store.kvGetJson(SLOT, null), "manual");
    assert.equal(f.writes.length, count);
  }
});

test("PlatformService restores the saved preferred account after restart and remembers a clear", async (t) => {
  const f = fixture(t);
  assert.equal((await f.post({ accountId: "manual" })).statusCode, 200);
  const restored = f.restart();
  assert.equal(restored.routingPolicy.snapshot().preferredAccountId, "manual");
  const applied = await restored.routingPolicy.runNow();
  assert.equal(applied.mode, "manual");
  assert.equal(applied.models[0]?.preferredAccountId, "manual");
  assert.deepEqual(f.writes.at(-1)?.profile?.accountOrder, { p2: ["manual"], p1: ["automatic"] });
  const cleared = await restored.routingPolicy.setPreferredAccount(null);
  assert.equal(cleared.preferredAccountId, null);
  assert.equal(cleared.mode, "expiry");
  assert.equal(f.restart().routingPolicy.snapshot().preferredAccountId, null);
  assert.equal((await f.service.routingPolicy.runNow()).mode, "expiry");
});
