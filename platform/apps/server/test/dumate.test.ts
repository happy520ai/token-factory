import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { SecretBox, Store } from "@coding-hub/core";
import { DumateBridge, DumateError, formatDumatePrompt } from "../src/dumate.js";
import { handleDumateGateway } from "../src/dumate-gateway.js";
import { registerDumateRoutes } from "../src/dumate-routes.js";
import type { PlatformService } from "../src/service.js";

const KEY = "bce-v3-fixture-never-real";
const AGENT = "agt_b0f86286fee3";
const ENVIRONMENT = "env_fixture_0123456789";
const BRIDGE_TOKEN = "dumate_bridge_fixture_token";

function fixtureStore() {
  const dir = mkdtempSync(join(tmpdir(), "hub-dumate-test-"));
  const store = new Store(join(dir, "platform.db"));
  const secrets = new SecretBox("2".repeat(64));
  return { dir, store, secrets, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function sse(events: Array<{ event: string; data: Record<string, unknown> }>): Response {
  const body = events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(body)); controller.close(); },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function fakeMagpie() {
  const saved: Array<Record<string, unknown>> = [];
  return { saved, providerConfig: async () => ({ providers: [] }), saveProvider: async (body: Record<string, unknown>) => { saved.push(body); return { ok: true }; } };
}

function makeBridge(t: TestContext, fetcher: typeof fetch = fetch) {
  const f = fixtureStore();
  t.after(f.close);
  const magpie = fakeMagpie();
  const bridge = new DumateBridge(f.store, f.secrets, magpie as never, "http://127.0.0.1:8480/gw/dumate/v1", fetcher);
  return { ...f, magpie, bridge };
}

test("DuMate transcript formatter preserves roles and marks unsupported attachments", () => {
  assert.equal(formatDumatePrompt([
    { role: "system", content: "Rules" },
    { role: "user", content: [{ type: "text", text: "Question" }] },
    { role: "assistant", content: "Earlier answer" },
  ]), "SYSTEM:\nRules\n\nUSER:\nQuestion\n\nASSISTANT:\nEarlier answer");
  assert.match(formatDumatePrompt([{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid/img" } }] }]),
    /\[image omitted: text-only bridge\]/);
  assert.equal(formatDumatePrompt([
    { role: "tool", content: "tool output" },
    { role: "developer", content: "Dev rules" },
  ]), "TOOL:\ntool output\n\nSYSTEM:\nDev rules");
});

test("DuMate drops duplicated agent.message frames by event id", async (t) => {
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/sessions")) return Response.json({ id: "ses_dup_0001" });
    if (url.endsWith("/events/stream")) return sse([
      { event: "agent.message", data: { id: "sevt_same", type: "agent.message", content: [{ type: "text", text: "收到" }] } },
      { event: "agent.message", data: { id: "sevt_same", type: "agent.message", content: [{ type: "text", text: "收到" }] } },
      { event: "session.status_idle", data: { type: "session.status_idle", stop_reason: { type: "end_turn" } } },
    ]);
    return Response.json({ events: [] });
  };
  const { bridge } = makeBridge(t, fetcher);
  await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  const completion = await bridge.complete({ model: AGENT, messages: [{ role: "user", content: "hi" }] });
  assert.equal(completion.text, "收到");
});

test("DuMate ignores OpenAI tool declarations instead of rejecting agent sessions", async (t) => {
  const upstreamBodies: unknown[] = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    if (init.body) upstreamBodies.push(JSON.parse(String(init.body)));
    if (url.endsWith("/sessions")) return Response.json({ id: "ses_fixture_0003" });
    if (url.endsWith("/events/stream")) return sse([
      { event: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: "plain answer" }] } },
      { event: "session.status_idle", data: { type: "session.status_idle", stop_reason: { type: "end_turn" } } },
    ]);
    return Response.json({ events: [] });
  };
  const { bridge } = makeBridge(t, fetcher);
  await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  const completion = await bridge.complete({
    model: AGENT,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
    functions: [{ name: "legacy_fn" }],
  });
  assert.equal(completion.text, "plain answer");
  assert.equal(JSON.stringify(upstreamBodies).includes("read_file"), false, "tool schemas never reach DuMate");
});

test("DuMate config encrypts the API key and registers a Magpie chat provider", async (t) => {
  const { store, secrets, magpie, bridge } = makeBridge(t);
  const status = await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  assert.equal(status.configured, true);
  assert.equal(status.providerRegistered, true);
  assert.equal(status.agentId, AGENT);
  assert.equal(status.environmentId, ENVIRONMENT);
  assert.doesNotMatch(JSON.stringify(status), new RegExp(KEY));
  assert.match(JSON.stringify(magpie.saved[0]), new RegExp(BRIDGE_TOKEN.slice(0, 7)));
  assert.equal(magpie.saved[0]?.id, "baidu-dumate");
  assert.equal(magpie.saved[0]?.chat, "http://127.0.0.1:8480/gw/dumate/v1");
  assert.deepEqual(magpie.saved[0]?.models, [AGENT]);
  const raw = store.kvGet("dumate:bridge-config:v1");
  assert.ok(raw);
  assert.doesNotMatch(raw, new RegExp(KEY));
  assert.equal((JSON.parse(secrets.decrypt(raw!)) as { apiKey: string }).apiKey, KEY);
  assert.equal(bridge.authorize(BRIDGE_TOKEN), false, "generated bridge token is private and not returned by setup API");
  const stored = JSON.parse(secrets.decrypt(raw!)) as Record<string, unknown>;
  assert.equal(bridge.authorize(String(stored.gatewayKey)), true);
});

test("DuMate configure requires a new API key and a valid environment id", async (t) => {
  const { bridge } = makeBridge(t);
  await assert.rejects(bridge.configure({ agentId: AGENT, environmentId: ENVIRONMENT }),
    (error: unknown) => error instanceof DumateError && error.code === "dumate_api_key_required");
  await assert.rejects(bridge.configure({ apiKey: KEY, agentId: AGENT }),
    (error: unknown) => error instanceof DumateError && error.code === "dumate_environment_required");
});

test("DuMate completion uses documented session, message and event-stream endpoints", async (t) => {
  const requests: Array<{ url: string; method: string; authorization: string | null; body: unknown }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    requests.push({ url, method, authorization: new Headers(init?.headers).get("authorization"), body });
    if (url.endsWith("/sessions") && method === "POST") return Response.json({ id: "ses_fixture_0001" });
    if (url.endsWith("/events/stream")) return sse([
      { event: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: "Hello " }] } },
      { event: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: "from DuMate" }] } },
      { event: "session.status_idle", data: { type: "session.status_idle", stop_reason: { type: "end_turn" } } },
    ]);
    if (url.endsWith("/events") && method === "POST") return Response.json({ events: [] });
    return new Response("unexpected fixture request", { status: 500 });
  };
  const { bridge } = makeBridge(t, fetcher);
  await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  requests.length = 0;
  const completion = await bridge.complete({ model: AGENT, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(completion.text, "Hello from DuMate");
  assert.deepEqual(requests.map(({ url, method }) => [url.replace("https://api.dumate.cn/api/dma/v1", ""), method]), [
    ["/sessions", "POST"],
    ["/sessions/ses_fixture_0001/events/stream", "GET"],
    ["/sessions/ses_fixture_0001/events", "POST"],
  ]);
  assert.ok(requests.every((request) => request.authorization === `Bearer ${KEY}`));
  assert.deepEqual(requests[0]?.body, { agent: AGENT, environment_id: ENVIRONMENT, title: "Magpie Chat Completion" });
  assert.match(JSON.stringify(requests[2]?.body), /SYSTEM|USER/);
});

test("DuMate completion never auto-approves agent tool confirmations", async (t) => {
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/sessions") ) return Response.json({ id: "ses_fixture_0002" });
    if (url.endsWith("/events/stream")) return sse([{ event: "session.status_idle", data: { type: "session.status_idle", stop_reason: { type: "requires_action" } } }]);
    return Response.json({ events: [] });
  };
  const { bridge } = makeBridge(t, fetcher);
  await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  await assert.rejects(bridge.complete({ model: AGENT, messages: [{ role: "user", content: "run tool" }] }),
    (error: unknown) => error instanceof DumateError && error.code === "dumate_requires_action");
});

test("DuMate gateway only accepts the Magpie bridge bearer and configured model", async (t) => {
  const f = fixtureStore();
  t.after(f.close);
  const magpie = fakeMagpie();
  const fakeFetcher: typeof fetch = async () => new Response("fixture should not reach upstream", { status: 500 });
  const bridge = new DumateBridge(f.store, f.secrets, magpie as never, "http://127.0.0.1:8480/gw/dumate/v1", fakeFetcher);
  await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  const saved = JSON.parse(f.secrets.decrypt(f.store.kvGet("dumate:bridge-config:v1")!)) as { gatewayKey: string };
  const service = {
    dumateBridge: bridge,
    store: { recordGatewayRequest() {} },
  } as unknown as PlatformService;
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.all("/gw/*", async (request, reply) => {
    if (await handleDumateGateway(request, reply, service)) return;
    reply.code(404).send({ error: "fallthrough" });
  });

  const unauthorized = await app.inject({ method: "GET", url: "/gw/dumate/v1/models" });
  assert.equal(unauthorized.statusCode, 401);
  const models = await app.inject({ method: "GET", url: "/gw/dumate/v1/models", headers: { authorization: `Bearer ${saved.gatewayKey}` } });
  assert.equal(models.statusCode, 200);
  assert.deepEqual(models.json().data.map((row: { id: string }) => row.id), [AGENT]);
  const wrongModel = await app.inject({
    method: "POST", url: "/gw/dumate/v1/chat/completions", headers: { authorization: `Bearer ${saved.gatewayKey}` },
    payload: { model: "other", messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(wrongModel.statusCode, 404);
});

test("DuMate end-to-end: admin setup → Magpie provider → local HTTP bridge → mocked Agent API", async (t) => {
  const f = fixtureStore();
  t.after(f.close);
  const admin = f.store.createToken("fixture-admin", "admin");
  const upstreamRequests: Array<{ url: string; method: string; authorization: string | null; body: unknown }> = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    upstreamRequests.push({ url, method, authorization: new Headers(init.headers).get("authorization"), body });
    if (url.endsWith("/sessions") && method === "POST") return Response.json({ id: "ses_e2e_0001" });
    if (url.endsWith("/events/stream")) return sse([
      { event: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: "E2E answer from Baidu Dazi" }] } },
      { event: "session.status_idle", data: { type: "session.status_idle", stop_reason: { type: "end_turn" } } },
    ]);
    if (url.endsWith("/events") && method === "POST") return Response.json({ events: [] });
    return new Response("unexpected fixture request", { status: 500 });
  };
  const magpie = fakeMagpie();
  const bridge = new DumateBridge(f.store, f.secrets, magpie as never, "http://127.0.0.1/gw/dumate/v1", fetcher);
  const service = {
    dumateBridge: bridge,
    sessionSecret: "fixture-session-secret",
    store: f.store,
    refreshEngineCatalog() {},
  } as unknown as PlatformService;
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/api/")) return;
    if (!f.store.authenticate(request.headers.authorization?.replace(/^Bearer /, "") ?? "")) {
      reply.code(401).send({ error: "unauthorized" });
    }
  });
  registerDumateRoutes(app, service);
  app.all("/gw/*", async (request, reply) => {
    if (await handleDumateGateway(request, reply, service)) return;
    reply.code(404).send({ error: "not found" });
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const base = address.replace(/\/$/, "");
  const setup = await fetch(`${base}/api/dumate`, {
    method: "POST",
    headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
    body: JSON.stringify({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT }),
  });
  assert.equal(setup.status, 200);
  assert.equal((await setup.json()).providerRegistered, true);
  const provider = magpie.saved[0]!;
  assert.equal(provider.id, "baidu-dumate");
  const bridgeKey = (provider.keys as Array<{ key: string }>)[0]!.key;

  const modelList = await fetch(`${base}/gw/dumate/v1/models`, { headers: { authorization: `Bearer ${bridgeKey}` } });
  assert.equal(modelList.status, 200);
  assert.deepEqual((await modelList.json()).data.map((model: { id: string }) => model.id), [AGENT]);

  // This is the HTTP call Magpie makes to the registered chat base URL.
  const completion = await fetch(`${base}/gw/dumate/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${bridgeKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: `${provider.id}/${AGENT}`, messages: [{ role: "user", content: "Perform E2E check" }] }),
  });
  assert.equal(completion.status, 200);
  const result = await completion.json();
  assert.equal(result.object, "chat.completion");
  assert.equal(result.choices[0].message.content, "E2E answer from Baidu Dazi");
  assert.equal(upstreamRequests.length, 3);
  assert.deepEqual(upstreamRequests.map(({ method, url }) => [method, url.split("/api/dma/v1")[1]]), [
    ["POST", "/sessions"],
    ["GET", "/sessions/ses_e2e_0001/events/stream"],
    ["POST", "/sessions/ses_e2e_0001/events"],
  ]);
  assert.ok(upstreamRequests.every((request) => request.authorization === `Bearer ${KEY}`));
  assert.equal(JSON.stringify(result).includes(KEY), false);
});

test("DuMate gateway streams each agent.message as an OpenAI chunk", async (t) => {
  const f = fixtureStore();
  t.after(f.close);
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/sessions")) return Response.json({ id: "ses_stream_0001" });
    if (url.endsWith("/events/stream")) return sse([
      { event: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: "第一段" }] } },
      { event: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: "第二段" }] } },
      { event: "session.status_idle", data: { type: "session.status_idle", stop_reason: { type: "end_turn" } } },
    ]);
    return Response.json({ events: [] });
  };
  const bridge = new DumateBridge(f.store, f.secrets, fakeMagpie() as never, "http://127.0.0.1/gw/dumate/v1", fetcher);
  await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  const saved = JSON.parse(f.secrets.decrypt(f.store.kvGet("dumate:bridge-config:v1")!)) as { gatewayKey: string };
  const service = { dumateBridge: bridge, store: { recordGatewayRequest() {} } } as unknown as PlatformService;
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.all("/gw/*", async (request, reply) => {
    if (await handleDumateGateway(request, reply, service)) return;
    reply.code(404).send({ error: "fallthrough" });
  });
  const response = await app.inject({
    method: "POST",
    url: "/gw/dumate/v1/chat/completions",
    headers: { authorization: `Bearer ${saved.gatewayKey}`, "content-type": "application/json" },
    payload: { model: AGENT, stream: true, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"] as string, /text\/event-stream/);
  assert.match(response.body, /第一段/);
  assert.match(response.body, /第二段/);
  assert.match(response.body, /data: \[DONE\]/);
  const chunks = response.body.split("\n\n").filter((line) => line.startsWith("data: {"));
  assert.equal(chunks.length, 3, "two content chunks plus one finish chunk");
});

test("DuMate pins the session model when modelId is configured", async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    if (init.body) bodies.push(JSON.parse(String(init.body)));
    if (url.endsWith("/sessions")) return Response.json({ id: "ses_pinned_0001" });
    if (url.endsWith("/events/stream")) return sse([
      { event: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: "pinned ok" }] } },
      { event: "session.status_idle", data: { type: "session.status_idle", stop_reason: { type: "end_turn" } } },
    ]);
    return Response.json({ events: [] });
  };
  const { bridge } = makeBridge(t, fetcher);
  const status = await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT, modelId: "deepseek-v4-pro" });
  assert.equal(status.modelId, "deepseek-v4-pro");
  const completion = await bridge.complete({ model: AGENT, messages: [{ role: "user", content: "hi" }] });
  assert.equal(completion.text, "pinned ok");
  assert.deepEqual(bodies[0]?.agent, { type: "agent_with_overrides", id: AGENT, model: { id: "deepseek-v4-pro" } });
});

test("DuMate reuses one session per conversation and sends only new messages", async (t) => {
  const creations: string[] = [];
  const sentMessages: string[] = [];
  let turn = 0;
  let answer = 0;
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/sessions")) {
      turn += 1;
      creations.push(`ses_fixture_reuse_${turn}`);
      return Response.json({ id: creations.at(-1) });
    }
    if (url.endsWith("/events/stream")) {
      answer += 1;
      return sse([
        { event: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: `answer ${answer}` }] } },
        { event: "session.status_idle", data: { type: "session.status_idle", stop_reason: { type: "end_turn" } } },
      ]);
    }
    if (url.endsWith("/events") && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { events: Array<{ content: Array<{ text: string }> }> };
      sentMessages.push(body.events[0]!.content[0]!.text);
      return Response.json({ events: [] });
    }
    return new Response("unexpected fixture request", { status: 500 });
  };
  const { bridge } = makeBridge(t, fetcher);
  await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  const opening = { role: "system", content: "stable opening" };
  const first = await bridge.complete({ model: AGENT, messages: [opening, { role: "user", content: "第一问" }] });
  assert.equal(first.text, "answer 1");
  const second = await bridge.complete({ model: AGENT, messages: [
    opening,
    { role: "user", content: "第一问" },
    { role: "assistant", content: "answer 1" },
    { role: "user", content: "第二问" },
  ] });
  assert.equal(second.text, "answer 2");
  assert.deepEqual(creations, ["ses_fixture_reuse_1"], "the second turn must not create a new session");
  assert.equal(sentMessages.length, 2);
  assert.match(sentMessages[1]!, /第二问/);
  assert.doesNotMatch(sentMessages[1]!, /第一问/, "already-sent history must not be replayed");
});

test("DuMate falls back to a fresh session when the reused one expired", async (t) => {
  let creations = 0;
  let streamCalls = 0;
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/sessions")) {
      creations += 1;
      return Response.json({ id: `ses_fixture_expire_${creations}` });
    }
    if (url.endsWith("/events/stream")) {
      streamCalls += 1;
      // First turn works; the reused session is then gone upstream.
      if (streamCalls === 2) return new Response("session not found", { status: 404 });
      return sse([
        { event: "agent.message", data: { type: "agent.message", content: [{ type: "text", text: "recovered" }] } },
        { event: "session.status_idle", data: { type: "session.status_idle", stop_reason: { type: "end_turn" } } },
      ]);
    }
    return Response.json({ events: [] });
  };
  const { bridge } = makeBridge(t, fetcher);
  await bridge.configure({ apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  const opening = { role: "system", content: "stable opening" };
  await bridge.complete({ model: AGENT, messages: [opening, { role: "user", content: "第一问" }] });
  const second = await bridge.complete({ model: AGENT, messages: [
    opening,
    { role: "user", content: "第一问" },
    { role: "assistant", content: "recovered" },
    { role: "user", content: "第二问" },
  ] });
  assert.equal(second.text, "recovered");
  assert.equal(creations, 2, "expired session is replaced exactly once");
});

test("DuMate admin setup endpoint is protected and never returns API key or bridge token", async (t) => {
  const f = fixtureStore();
  t.after(f.close);
  const admin = f.store.createToken("fixture-admin", "admin");
  const magpie = fakeMagpie();
  const bridge = new DumateBridge(f.store, f.secrets, magpie as never, "http://127.0.0.1:8480/gw/dumate/v1");
  const service = {
    dumateBridge: bridge,
    sessionSecret: "fixture-session-secret",
    store: f.store,
    refreshEngineCatalog() {},
  } as unknown as PlatformService;
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => done(null, body));
  app.addHook("preHandler", async (request, reply) => {
    if (request.headers.authorization !== `Bearer ${admin.token}`) reply.code(401).send({ error: "unauthorized" });
  });
  registerDumateRoutes(app, service);
  assert.equal((await app.inject({ method: "POST", url: "/api/dumate", payload: { apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT } })).statusCode, 401);
  const response = await app.inject({
    method: "POST", url: "/api/dumate", headers: { authorization: `Bearer ${admin.token}` },
    payload: { apiKey: KEY, agentId: AGENT, environmentId: ENVIRONMENT },
  });
  assert.equal(response.statusCode, 200);
  assert.doesNotMatch(response.body, new RegExp(KEY));
  assert.doesNotMatch(response.body, new RegExp(BRIDGE_TOKEN));
});
