import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import Fastify from "fastify";
import { handleGatewayForward } from "../src/gateway.js";
import type { PlatformService } from "../src/service.js";
import { beginLiveGatewayRequest, liveGatewayRequestLimit, liveGatewayRequests, subscribeGatewayLive } from "../src/workboard-live.js";

test("live gateway metadata follows the selected engine until response finishes", () => {
  const owner = {};
  const response = new EventEmitter();
  const activity = beginLiveGatewayRequest(owner, response, { model: "pool/example", stream: true, ts: 100 });
  assert.equal(liveGatewayRequests(owner, 125)[0]?.ms, 25);
  assert.equal(liveGatewayRequests(owner)[0]?.engine, "unknown");
  activity.update("agent2api", "example");
  const row = liveGatewayRequests(owner, 130)[0];
  assert.equal(row?.engine, "agent2api");
  assert.equal(row?.upstreamModel, "example");
  assert.equal(row?.accountId, null);
  assert.equal(row?.ttftMs, null);
  assert.equal(row?.inputTokens, null);
  activity.usage({ inputTokens: 100, cacheReadTokens: 25, outputTokens: 20, totalTokens: 120 });
  assert.equal(liveGatewayRequests(owner)[0]?.cacheReadTokens, 25);
  assert.equal(row?.state, "active");
  response.emit("finish");
  response.emit("close");
  assert.deepEqual(liveGatewayRequests(owner), []);
  assert.equal(response.listenerCount("close"), 0);
});

test("live requests are isolated, copied, and removed on client disconnect", () => {
  const owner = {};
  const response = new EventEmitter();
  beginLiveGatewayRequest(owner, response, { model: "example", stream: false });
  assert.deepEqual(liveGatewayRequests({}), []);
  const row = liveGatewayRequests(owner)[0];
  if (!row) throw new Error("missing live row");
  row.model = "mutated snapshot";
  assert.equal(liveGatewayRequests(owner)[0]?.model, "example");
  response.emit("close");
  assert.deepEqual(liveGatewayRequests(owner), []);
  assert.equal(response.listenerCount("finish"), 0);
});

test("live metadata has a hard bound and never captures request content", () => {
  const owner = {};
  const responses: EventEmitter[] = [];
  for (let i = 0; i < liveGatewayRequestLimit + 1; i += 1) {
    const response = new EventEmitter();
    responses.push(response);
    beginLiveGatewayRequest(owner, response, { model: "example", stream: false });
  }
  const rows = liveGatewayRequests(owner);
  assert.equal(rows.length, liveGatewayRequestLimit);
  assert.equal("body" in rows[0]!, false);
  assert.equal("headers" in rows[0]!, false);
  for (const response of responses) response.emit("close");
  assert.deepEqual(liveGatewayRequests(owner), []);
});

test("real gateway forwarding exposes pending work and clears it after completion", async () => {
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const upstream = Fastify();
  upstream.post("/v1/chat/completions", async () => {
    entered();
    await pending;
    return { choices: [{ message: { content: "ok" } }] };
  });
  const upstreamUrl = await upstream.listen({ host: "127.0.0.1", port: 0 });
  const service = {
    store: {
      authenticate: () => ({ id: "client", kind: "client" }),
      resolveRoute: () => ({ engine: "agent2api", model: "example" }),
      gatewayDebugSettings: () => ({ enabled: false, maxBytes: 0 }),
      recordGatewayRequest: () => {},
      recordGatewayDebug: () => {},
    },
    engineCandidates: async () => [],
    routingPolicy: { prepareModel: async () => false },
    adapters: { agent2api: { gatewayBase: upstreamUrl }, magpie: { gatewayBase: upstreamUrl } },
    engineKeys: { agent2apiApiKey: "test-engine-key" },
    logger: { warn() {}, info() {}, error() {} },
  } as unknown as PlatformService;
  const hub = Fastify();
  hub.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  hub.post("/gw/v1/chat/completions", async (request, reply) => handleGatewayForward(request, reply, service));
  const hubUrl = await hub.listen({ host: "127.0.0.1", port: 0 });
  try {
    const response = fetch(`${hubUrl}/gw/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer test-client", "content-type": "application/json" },
      body: JSON.stringify({ model: "pool/example", messages: [{ role: "user", content: "private prompt" }] }),
      signal: AbortSignal.timeout(10_000),
    });
    await started;
    const live = liveGatewayRequests(service);
    assert.equal(live.length, 1);
    assert.equal(live[0]?.engine, "agent2api");
    assert.equal(live[0]?.model, "pool/example");
    assert.equal(JSON.stringify(live).includes("private prompt"), false);
    release();
    const result = await response;
    assert.equal(result.status, 200);
    await result.text();
    assert.deepEqual(liveGatewayRequests(service), []);
  } finally {
    release();
    await hub.close();
    await upstream.close();
  }
});
