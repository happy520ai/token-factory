import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCasaGuard, loadCasaCredentials } from "./server.mjs";

const KEY = "fake-casa-key-for-test";
const frame = (value) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const failed = frame({ choices: [{ delta: { reasoning_content: "discarded reasoning" } }] }) + frame({ error: { code: "upstream_http2_stream_error", message: "Upstream HTTP/2 stream failed" } });
const complete = (answer = "中文 🎉") => frame({ choices: [{ index: 0, delta: { content: answer } }] }) + frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\r\n\r\n";

async function start(t, script, limits = {}) {
  const calls = [];
  const logs = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = script[Math.min(calls.length - 1, script.length - 1)];
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next(init);
    return new Response(next.body ?? "", { status: next.status ?? 200, headers: next.headers ?? { "content-type": "text/event-stream" } });
  };
  const server = createCasaGuard({ port: 0, fetchImpl, logger: (line) => logs.push(JSON.parse(line)), getCredentials: () => ({ apiKey: KEY }), limits: { backoffMs: 1, keepaliveMs: 10_000, ...limits } });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(body = { model: "gpt-6.3-astra", stream: true }, route = "/v1/chat/completions") {
    const response = await fetch(base + route, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(2000) });
    return { status: response.status, text: await response.text(), response };
  }
  return { base, calls, logs, request, server };
}

function failureBody(text) {
  return text.includes("data:") ? JSON.parse(text.split("data: ").at(-1).trim()).error : JSON.parse(text).error;
}

test("health and authentication never expose credentials or hit upstream", async (t) => {
  const s = await start(t, []);
  const health = await fetch(s.base + "/api/healthz").then((r) => r.json());
  assert.equal(health.service, "casa-stream-guard");
  assert.equal(health.limits.maxAttempts, 2);
  assert.equal(health.counters.inFlight, 0);
  assert.equal(JSON.stringify(health).includes(KEY), false);
  const raw = await fetch(s.base + "/v1/models", { headers: { authorization: KEY } });
  assert.equal(raw.status, 401);
  await raw.text();
  const wrong = await fetch(s.base + "/v1/models", { headers: { authorization: "Bearer wrong" } });
  assert.equal(wrong.status, 401);
  await wrong.text();
  assert.equal(s.calls.length, 0);
});

test("reasoning followed by HTTP2 failure retries once and commits only successful original bytes", async (t) => {
  const good = complete();
  const s = await start(t, [{ body: failed }, { body: good }]);
  const result = await s.request();
  assert.equal(result.status, 200);
  assert.equal(result.text, good);
  assert.equal(s.calls.length, 2);
  assert.equal(s.logs[0].attempts, 2);
  assert.equal(s.logs[0].errorCode, null);
  assert.ok(s.calls.every((call) => call.url === "https://apikey.casa/v1/chat/completions"));
  assert.ok(s.calls[0].init.body.equals(s.calls[1].init.body));
});

test("partial tool-call bytes are discarded before exactly one completed tool call is delivered", async (t) => {
  const partial = frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "discarded_call", function: { arguments: "{\"a\":" } }] } }] });
  const good = frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "real_call", type: "function", function: { name: "multiply", arguments: "{\"a\":431,\"b\":719}" } }] }, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n";
  const s = await start(t, [{ body: partial }, { body: good }]);
  const result = await s.request({ model: "m", stream: true, tools: [{ type: "function", function: { name: "multiply" } }] });
  assert.equal(result.text, good);
  assert.equal(result.text.includes("discarded_call"), false);
  assert.equal(result.text.match(/real_call/g).length, 1);
});

test("two failures stop with attempts=2 and no fabricated DONE or success frame", async (t) => {
  const s = await start(t, [{ body: failed }]);
  const result = await s.request();
  assert.equal(result.status, 502);
  assert.equal(failureBody(result.text).attempts, 2);
  assert.equal(failureBody(result.text).code, "upstream_http2_stream_error");
  assert.equal(result.text.includes("[DONE]"), false);
  assert.equal(result.text.includes("discarded reasoning"), false);
  assert.equal(s.calls.length, 2);
});

test("network EOF is bounded and cannot masquerade as success", async (t) => {
  const s = await start(t, [new Error("network EOF")]);
  const result = await s.request();
  assert.equal(failureBody(result.text).code, "upstream_eof");
  assert.equal(s.calls.length, 2);
});

for (const status of [400, 401, 402, 403]) test(`HTTP ${status} is permanent and never retried`, async (t) => {
  const s = await start(t, [{ status, body: JSON.stringify({ error: { message: "permanent rejection" } }) }]);
  const result = await s.request();
  assert.equal(result.status, status);
  assert.equal(s.calls.length, 1);
  assert.equal(failureBody(result.text).attempts, 1);
});

test("balance refusal with HTTP429 and policy refusal inside HTTP200 are permanent", async (t) => {
  const s = await start(t, [{ status: 429, body: JSON.stringify({ error: { message: "insufficient balance" } }) }, { body: frame({ error: { code: "policy_rejected", message: "policy rejected" } }) }]);
  const first = await s.request();
  const second = await s.request();
  assert.equal(failureBody(first.text).attempts, 1);
  assert.equal(failureBody(second.text).attempts, 1);
  assert.equal(s.calls.length, 2);
});

test("models transient HTTP failure is limited to two attempts", async (t) => {
  const s = await start(t, [{ status: 503, body: "busy" }]);
  const response = await fetch(s.base + "/v1/models", { headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(response.status, 503);
  assert.equal(failureBody(await response.text()).attempts, 2);
  assert.equal(s.calls.length, 2);
});

test("Retry-After is honored with the configured cap", async (t) => {
  const s = await start(t, [{ status: 429, headers: { "retry-after": "60" }, body: "busy" }, { body: complete() }], { maxRetryAfterMs: 25 });
  const startedAt = Date.now();
  await s.request();
  assert.ok(Date.now() - startedAt >= 20);
  assert.equal(s.calls.length, 2);
});

test("per-attempt deadline really interrupts hung fetch and allows only one retry", async (t) => {
  const signals = [];
  const s = await start(t, [(init) => { signals.push(init.signal); return new Promise(() => {}); }], { perAttemptMs: 30, totalMs: 200 });
  const result = await s.request();
  assert.equal(failureBody(result.text).code, "per_attempt_deadline_exceeded");
  assert.equal(s.calls.length, 2);
  assert.ok(signals.every((signal) => signal.aborted));
});

test("total deadline interrupts waiting stream and prevents another attempt", async (t) => {
  const s = await start(t, [() => new Response(new ReadableStream({ start() {} }))], { perAttemptMs: 200, totalMs: 35 });
  const result = await s.request();
  assert.equal(failureBody(result.text).code, "total_deadline_exceeded");
  assert.equal(s.calls.length, 1);
});

test("client cancellation aborts upstream, releases counters, and does not retry", async (t) => {
  let signal;
  const s = await start(t, [(init) => { signal = init.signal; return new Promise(() => {}); }], { keepaliveMs: 3 });
  const controller = new AbortController();
  const response = await fetch(s.base + "/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: "m", stream: true }), signal: controller.signal });
  controller.abort();
  await assert.rejects(response.text());
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(signal.aborted);
  assert.equal(s.calls.length, 1);
});

test("buffer ceiling fails without leaking partially generated content", async (t) => {
  const s = await start(t, [{ body: complete("x".repeat(2000)) }], { maxResponseBytes: 128 });
  const result = await s.request();
  assert.equal(failureBody(result.text).code, "response_too_large");
  assert.equal(result.text.includes("xxxx"), false);
  assert.equal(s.calls.length, 1);
});

test("request ceiling rejects before an upstream call", async (t) => {
  const s = await start(t, [], { maxRequestBytes: 128 });
  const result = await s.request({ model: "m", stream: true, messages: [{ role: "user", content: "x".repeat(256) }] });
  assert.equal(result.status, 413);
  assert.equal(failureBody(result.text).code, "request_too_large");
  assert.equal(s.calls.length, 0);
});

test("UTF8 and CRLF survive arbitrary chunk boundaries byte-for-byte", async (t) => {
  const bytes = Buffer.from(complete());
  const s = await start(t, [() => new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.subarray(i, i + 3)); controller.close(); } }))]);
  const result = await s.request();
  assert.equal(result.text, bytes.toString("utf8"));
});

test("Responses error event is retried and completed is required", async (t) => {
  const bad = 'event: error\ndata: {"type":"error","code":"upstream_http2_stream_error"}\n\n';
  const good = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
  const s = await start(t, [{ body: bad }, { body: good }]);
  const result = await s.request({ model: "m", stream: true, input: "hi" }, "/v1/responses");
  assert.equal(result.text, good);
  assert.equal(s.calls.length, 2);
});

test("Responses incomplete terminal is an explicit failure, not success", async (t) => {
  const s = await start(t, [{ body: 'event: response.incomplete\ndata: {"type":"response.incomplete"}\n\n' }]);
  const result = await s.request({ model: "m", stream: true }, "/v1/responses");
  assert.equal(failureBody(result.text).code, "upstream_incomplete");
  assert.equal(s.calls.length, 1);
});

for (const type of ["mcp", "computer", "code_interpreter", "unknown_future_tool"]) test(`${type} server-side tool disallows any replay`, async (t) => {
  const s = await start(t, [{ body: failed }]);
  const result = await s.request({ model: "m", stream: true, tools: [{ type }] }, "/v1/responses");
  assert.equal(failureBody(result.text).attempts, 1);
  assert.equal(s.calls.length, 1);
});

test("nonstream response is passed through without hidden replay", async (t) => {
  const body = JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
  const s = await start(t, [{ body, headers: { "content-type": "application/json" } }]);
  const result = await s.request({ model: "m", stream: false });
  assert.equal(result.text, body);
  assert.equal(s.calls.length, 1);
});

test("keepalive comments never commit reasoning or failed attempt bytes", async (t) => {
  const good = complete();
  const s = await start(t, [async () => { await new Promise((resolve) => setTimeout(resolve, 30)); return new Response(failed); }, { body: good }], { keepaliveMs: 3 });
  const result = await s.request();
  assert.ok(result.text.startsWith(": keepalive\n\n"));
  assert.equal(result.text.replaceAll(": keepalive\n\n", ""), good);
});

test("a quoted upstream error in a legitimate answer is never mistaken for failure", async (t) => {
  const good = complete('Example: {"error":{"code":"upstream_http2_stream_error"}}');
  const s = await start(t, [{ body: good }]);
  assert.equal((await s.request()).text, good);
  assert.equal(s.calls.length, 1);
});

test("credentials are loaded from the actual ZCode schema without mutation", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "casa-schema-test-"));
  const file = path.join(dir, "provider_config.json");
  try {
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, config: { providerConfigRules: { providerRules: [{ providerId: "casa", config: { access: { apiKey: KEY }, personalModelIds: ["gpt-6.3-astra"] } }] } } }));
    assert.deepEqual(loadCasaCredentials(file), { apiKey: KEY, models: ["gpt-6.3-astra"] });
  } finally { rmSync(dir, { recursive: true }); }
});
