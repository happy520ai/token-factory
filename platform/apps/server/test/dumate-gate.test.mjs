import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const sourceUrl = new URL("../src/dumate.ts", import.meta.url);
const source = await readFile(sourceUrl, "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const bridgeModule = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const { DumateBridge, DumateError, formatDumatePrompt } = bridgeModule;

const API_KEY = "fixture-dumate-key-never-real";
const AGENT = "agt_fixture0123456789";
const ENVIRONMENT = "env_fixture0123456789";
const BASE_URL = "http://127.0.0.1:8480/gw/dumate/v1";

function fixture(fetcher) {
  const state = new Map();
  const store = {
    kvGet: (key) => state.get(key) ?? null,
    kvSet: (key, value) => state.set(key, value),
    kvDelete: (key) => state.delete(key),
  };
  const secrets = {
    encrypt: (value) => `sealed:${Buffer.from(value).toString("base64")}`,
    decrypt: (value) => Buffer.from(value.slice("sealed:".length), "base64").toString(),
  };
  const magpie = {
    async saveProvider(value) { this.saved = value; return { ok: true }; },
  };
  const bridge = new DumateBridge(store, secrets, magpie, BASE_URL, fetcher);
  return { bridge, state, secrets, magpie };
}

function eventStream(...events) {
  const bytes = new TextEncoder().encode(events.map(({ name, payload }) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`).join(""));
  return new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("source-level DuMate formatter preserves text roles and marks omitted attachments", () => {
  assert.equal(formatDumatePrompt([
    { role: "system", content: "Be concise." },
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Earlier" },
  ]), "SYSTEM:\nBe concise.\n\nUSER:\nHello\n\nASSISTANT:\nEarlier");
  assert.match(formatDumatePrompt([{ role: "user", content: [{ type: "image_url", url: "https://invalid" }] }]),
    /\[image omitted: text-only bridge\]/);
  assert.equal(formatDumatePrompt([{ role: "tool", content: "result" }]), "TOOL:\nresult");
});

test("source-level DuMate client encrypts credentials and uses documented Agent API events", async () => {
  const requests = [];
  const fetcher = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method ?? "GET", authorization: new Headers(init.headers).get("authorization"), body: typeof init.body === "string" ? JSON.parse(init.body) : null });
    if (String(url).endsWith("/sessions") && init.method === "POST") return Response.json({ id: "ses_fixture0123456789" });
    if (String(url).endsWith("/events/stream")) return eventStream(
      { name: "agent.message", payload: { type: "agent.message", content: [{ type: "text", text: "hello " }] } },
      { name: "agent.message", payload: { type: "agent.message", content: [{ type: "text", text: "world" }] } },
      { name: "session.status_idle", payload: { type: "session.status_idle", stop_reason: { type: "end_turn" } } },
    );
    if (String(url).endsWith("/events") && init.method === "POST") return Response.json({ events: [] });
    return new Response("unexpected fixture URL", { status: 500 });
  };
  const { bridge, state, secrets, magpie } = fixture(fetcher);
  const publicConfig = await bridge.configure({ apiKey: API_KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  assert.equal(publicConfig.configured, true);
  assert.equal(publicConfig.providerRegistered, true);
  assert.equal(JSON.stringify(publicConfig).includes(API_KEY), false);
  assert.equal(magpie.saved.id, "baidu-dumate");
  assert.equal(magpie.saved.chat, BASE_URL);
  const envelope = state.get("dumate:bridge-config:v1");
  assert.ok(envelope);
  assert.equal(envelope.includes(API_KEY), false);
  const stored = JSON.parse(secrets.decrypt(envelope));
  assert.equal(stored.apiKey, API_KEY);
  assert.equal(bridge.authorize(stored.gatewayKey), true);

  requests.length = 0;
  const completion = await bridge.complete({ model: AGENT, messages: [{ role: "user", content: "Say hello" }] });
  assert.equal(completion.text, "hello world");
  assert.deepEqual(requests.map(({ url, method }) => [url.replace("https://api.dumate.cn/api/dma/v1", ""), method]), [
    ["/sessions", "POST"],
    ["/sessions/ses_fixture0123456789/events/stream", "GET"],
    ["/sessions/ses_fixture0123456789/events", "POST"],
  ]);
  assert.ok(requests.every((request) => request.authorization === `Bearer ${API_KEY}`));
  assert.equal(requests[0].body.environment_id, ENVIRONMENT);
});

test("source-level DuMate client does not auto-approve required tools", async () => {
  let postCount = 0;
  const fetcher = async (url, init = {}) => {
    if (String(url).endsWith("/sessions")) return Response.json({ id: "ses_fixture0123456789" });
    if (String(url).endsWith("/events/stream")) return eventStream({
      name: "session.status_idle",
      payload: { type: "session.status_idle", stop_reason: { type: "requires_action" } },
    });
    if (String(url).endsWith("/events") && init.method === "POST") { postCount++; return Response.json({ events: [] }); }
    return new Response("unexpected fixture URL", { status: 500 });
  };
  const { bridge } = fixture(fetcher);
  await bridge.configure({ apiKey: API_KEY, agentId: AGENT, environmentId: ENVIRONMENT });
  await assert.rejects(bridge.complete({ model: AGENT, messages: [{ role: "user", content: "run a tool" }] }),
    (error) => error instanceof DumateError && error.code === "dumate_requires_action");
  assert.equal(postCount, 1, "only the user message is submitted; there is no approval event");
});
