import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { registerControlRoutes, requireAdmin } from "../src/routes.js";

const admin = "test-admin";

function fixture() {
  const app = Fastify();
  const writes: Record<string, unknown>[] = [];
  const events: string[] = [];
  const service = {
    store: {
      authenticate: (token: string) => token === admin ? { kind: "admin" } : null,
      listAccounts: () => [],
    },
    adapters: {
      agent2api: {
        providerOptions: async () => [{ id: "astudio", label: "AStudio", count: 0 }],
        createAccount: async (input: Record<string, unknown>) => {
          writes.push(input);
          events.push("create");
          return { account: { id: "account-1" } };
        },
      },
    },
    routingPolicy: { invalidate: () => { events.push("invalidate"); } },
    aggregator: { tick: async () => { events.push("tick"); } },
  } as never;
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    Object.assign(request, { rawBody: body });
    done(null, body);
  });
  app.addHook("preHandler", requireAdmin(service));
  registerControlRoutes(app, service);
  return { app, writes, events, headers: { authorization: `Bearer ${admin}` } };
}

test("AStudio: provider is listed as token-only", async () => {
  const { app, headers } = fixture();
  try {
    const response = await app.inject({ method: "GET", url: "/api/onboard/capabilities", headers });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().capabilities, [{ providerId: "astudio", label: "AStudio", mode: "token", count: 0 }]);
  } finally {
    await app.close();
  }
});

test("AStudio: token onboarding rejects unauthenticated and blank submissions without writing", async () => {
  const { app, writes, events, headers } = fixture();
  try {
    const request = { method: "POST" as const, url: "/api/onboard/token" };
    const unauthorized = await app.inject({ ...request, payload: { provider: "astudio", token: "test-credential" } });
    assert.equal(unauthorized.statusCode, 401);
    const blank = await app.inject({ ...request, headers, payload: { provider: "astudio", token: "   " } });
    assert.equal(blank.statusCode, 400);
    assert.equal(blank.json().error, "token required");
    assert.deepEqual(writes, []);
    assert.deepEqual(events, []);
  } finally {
    await app.close();
  }
});

test("AStudio: authenticated submissions use the existing account creation path", async () => {
  const { app, writes, events, headers } = fixture();
  try {
    const response = await app.inject({ method: "POST", url: "/api/onboard/token", headers,
      payload: { provider: "astudio", token: "test-credential", name: "科大讯飞 AStudio" } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, accountId: "account-1", updated: false });
    assert.deepEqual(writes, [{ provider: "astudio", token: "test-credential", name: "科大讯飞 AStudio" }]);
    assert.deepEqual(events, ["create", "invalidate", "tick"]);
  } finally {
    await app.close();
  }
});
