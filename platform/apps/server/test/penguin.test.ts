import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { SecretBox, Store } from "@coding-hub/core";
import { PenguinBridge, toMmspRequest, type PenguinChatInput } from "../src/penguin.js";
import { handlePenguinGateway } from "../src/penguin-gateway.js";
import type { PlatformService } from "../src/service.js";

const KEY = "ep_fixture_key_not_real_0000000000000";
const BRIDGE_TOKEN = "penguin_bridge_fixture_token";

function fixtureStore() {
  const dir = mkdtempSync(join(tmpdir(), "hub-penguin-test-"));
  const store = new Store(join(dir, "platform.db"));
  const secrets = new SecretBox("3".repeat(64));
  return { dir, store, secrets, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function sse(events: Array<Record<string, unknown>>): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(body)); controller.close(); },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function fakeMagpie() {
  const saved: Array<Record<string, unknown>> = [];
  return { saved, saveProvider: async (body: Record<string, unknown>) => { saved.push(body); return { ok: true }; } };
}

function makeBridge(t: TestContext, fetcher: typeof fetch = fetch) {
  const f = fixtureStore();
  t.after(f.close);
  const magpie = fakeMagpie();
  const bridge = new PenguinBridge(f.store, f.secrets, magpie as never, "http://127.0.0.1:8480/gw/penguin/v1", fetcher);
  bridge.configure({ apiKey: KEY });
  return { ...f, magpie, bridge };
}

test("Penguin request conversion maps system, tools, tool results and fidelity", () => {
  const fidelity = { signature: "sig-1" };
  const input: PenguinChatInput = {
    model: "gemini-3.6-flash",
    messages: [
      { role: "system", content: "Rules" },
      { role: "user", content: "Weather?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"location\":\"Paris\"}" } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "22 C" },
      { role: "user", content: [{ type: "text", text: "Thanks" }, { type: "image_url", image_url: { url: "https://example.invalid/a.png" } }] },
    ],
    tools: [{ type: "function", function: { name: "get_weather", description: "weather", parameters: { type: "object", properties: {} } } }],
    tool_choice: { type: "function", function: { name: "get_weather" } },
    max_tokens: 128,
    reasoning_effort: "high",
  };
  const request = toMmspRequest(input, (id) => (id === "call_1" ? fidelity : undefined));
  assert.equal(request.config.system_prompt, "Rules");
  assert.equal(request.config.max_tokens, 128);
  assert.equal(request.config.tool_choice, "get_weather");
  assert.deepEqual(request.config.tools, [{
    name: "get_weather",
    description: "weather",
    parameters: { type: "object", properties: {} },
  }]);
  assert.deepEqual(request.messages, [
    { role: "user", content_items: [{ type: "text.done", text: "Weather?" }] },
    {
      role: "assistant",
      content_items: [{ type: "tool_call.done", name: "get_weather", arguments: "{\"location\":\"Paris\"}", tool_call_id: "call_1", fidelity }],
    },
    { role: "user", content_items: [{ type: "tool_result.done", text: "22 C", tool_call_id: "call_1" }] },
    {
      role: "user",
      content_items: [
        { type: "text.done", text: "Thanks" },
        { type: "image_url.done", image_url: "https://example.invalid/a.png" },
      ],
    },
  ]);
});

test("Penguin bridge streams text and re-emits upstream tool calls", async (t) => {
  const upstream: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    upstream.push(String(input));
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    assert.equal(body.model, "gemini-3.6-flash");
    return sse([
      { role: "assistant", event_type: "delta", content_items: [{ type: "text.delta", text: "Hel" }] },
      { role: "assistant", event_type: "delta", content_items: [{ type: "text.delta", text: "lo" }] },
      { role: "assistant", event_type: "delta", content_items: [{ type: "text.done", text: "Hello" }] },
      { role: "assistant", event_type: "delta", content_items: [{ type: "tool_call.delta", name: "get_weather", tool_call_id: "call_9", arguments: "" }] },
      { role: "assistant", event_type: "delta", content_items: [{ type: "tool_call.delta", name: "", tool_call_id: "", arguments: "{\"location\":" }] },
      { role: "assistant", event_type: "delta", content_items: [{ type: "tool_call.done", name: "get_weather", tool_call_id: "call_9", arguments: "{\"location\":\"Paris\"}", fidelity: { signature: "sig-9" } }] },
      { role: "assistant", event_type: "stop", content_items: [], usage_metadata: { prompt_tokens: 11, response_tokens: 7, thoughts_tokens: 3, cached_tokens: 0 }, finish_reason: "tool_call" },
    ]);
  };
  const { bridge } = makeBridge(t, fetcher);
  const events: string[] = [];
  const result = await bridge.complete(
    { model: "gemini-3.6-flash", messages: [{ role: "user", content: "hi" }] },
    { onEvent: (event) => events.push(`${event.type}:${JSON.stringify(event)}`) },
  );
  assert.equal(upstream[0], "https://go.penguin.ooo/api/v1/stream");
  assert.equal(result.text, "Hello");
  assert.equal(result.finishReason, "tool_calls");
  assert.deepEqual(result.usage, { promptTokens: 11, completionTokens: 10, totalTokens: 21, cachedTokens: 0 });
  assert.deepEqual(result.toolCalls, [{ id: "call_9", name: "get_weather", arguments: "{\"location\":\"Paris\"}" }]);
  assert.match(events.join("\n"), /"type":"text","text":"Hel"/);
  assert.match(events.join("\n"), /"type":"tool_call_start"/);

  // Fidelity must be replayed on the next turn, otherwise Gemini rejects the call.
  await bridge.complete({
    model: "gemini-3.6-flash",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_9", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_9", content: "22 C" },
    ],
  });
  const replayed = (bodies[1].messages as Array<{ content_items: Array<Record<string, unknown>> }>)[1].content_items[0];
  assert.deepEqual(replayed.fidelity, { signature: "sig-9" });
});

test("Penguin bridge surfaces upstream auth failures after trying every key", async (t) => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    return Response.json({ error: { message: "Please use MMSP", code: "vip_required" } }, { status: 403 });
  };
  const { bridge } = makeBridge(t, fetcher);
  bridge.configure({ keys: ["ep_second_key_tailAAAA", "ep_third_key_tailBBBB"] });
  await assert.rejects(
    () => bridge.complete({ model: "gemini-3.6-flash", messages: [{ role: "user", content: "hi" }] }),
    (error: Error & { status?: number }) => error.status === 403 && /Please use MMSP/.test(error.message),
  );
  assert.equal(calls, 3);
  assert.equal(bridge.status().keyCount, 3);
});

test("Penguin bridge rotates keys and recovers when one key is dead", async (t) => {
  const seen: string[] = [];
  const fetcher: typeof fetch = async (_input, init = {}) => {
    const auth = String((init.headers as Record<string, string>).authorization);
    seen.push(auth);
    if (auth.includes(KEY)) return Response.json({ error: { message: "invalid key" } }, { status: 401 });
    return sse([
      { role: "assistant", event_type: "delta", content_items: [{ type: "text.done", text: "OK" }] },
      { role: "assistant", event_type: "stop", content_items: [], usage_metadata: { prompt_tokens: 2, response_tokens: 1, thoughts_tokens: 0, cached_tokens: 0 }, finish_reason: "stop" },
    ]);
  };
  const { bridge } = makeBridge(t, fetcher);
  bridge.configure({ keys: ["ep_live_key_tailZZZZ"] });
  const first = await bridge.complete({ model: "gemini-3.6-flash", messages: [{ role: "user", content: "hi" }] });
  assert.equal(first.text, "OK");
  assert.equal(seen.length, 2);
  // 轮转游标已推进：下一次请求先落到活 key 上，不再浪费一次失败。
  seen.length = 0;
  await bridge.complete({ model: "gemini-3.6-flash", messages: [{ role: "user", content: "again" }] });
  assert.equal(seen.length, 1);
});

test("Penguin gateway serves models and streams OpenAI chunks", async (t) => {
  const fetcher: typeof fetch = async () => sse([
    { role: "assistant", event_type: "delta", content_items: [{ type: "text.delta", text: "OK" }] },
    { role: "assistant", event_type: "delta", content_items: [{ type: "text.done", text: "OK" }] },
    { role: "assistant", event_type: "stop", content_items: [], usage_metadata: { prompt_tokens: 3, response_tokens: 1, thoughts_tokens: 0, cached_tokens: 0 }, finish_reason: "stop" },
  ]);
  const { bridge } = makeBridge(t, fetcher);
  const recorded: Array<Record<string, unknown>> = [];
  const service = {
    penguinBridge: bridge,
    store: { recordGatewayRequest: (record: Record<string, unknown>) => recorded.push(record) },
  } as unknown as PlatformService;
  const app = Fastify();
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.all("/gw/*", async (request, reply) => {
    if (await handlePenguinGateway(request, reply, service)) return;
    reply.code(404).send({ error: "not found" });
  });
  t.after(() => app.close());

  const models = await app.inject({ method: "GET", url: "/gw/penguin/v1/models", headers: { authorization: `Bearer ${BRIDGE_TOKEN}` } });
  assert.equal(models.statusCode, 401);

  const status = bridge.status();
  assert.ok(status.configured);
  const token = (bridge as unknown as { readConfig(): { gatewayKey: string } }).readConfig().gatewayKey;
  const list = await app.inject({ method: "GET", url: "/gw/penguin/v1/models", headers: { authorization: `Bearer ${token}` } });
  assert.equal(list.statusCode, 200);
  assert.ok(list.json().data.some((item: { id: string }) => item.id === "gemini-3.6-flash"));

  const response = await app.inject({
    method: "POST",
    url: "/gw/penguin/v1/chat/completions",
    headers: { authorization: `Bearer ${token}` },
    payload: { model: "gemini-3.6-flash", stream: true, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /"content":"OK"/);
  assert.match(response.body, /"finish_reason":"stop"/);
  assert.match(response.body, /data: \[DONE\]/);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].status, 200);

  const unknown = await app.inject({
    method: "POST",
    url: "/gw/penguin/v1/chat/completions",
    headers: { authorization: `Bearer ${token}` },
    payload: { model: "not-hosted", messages: [] },
  });
  assert.equal(unknown.statusCode, 404);
});
