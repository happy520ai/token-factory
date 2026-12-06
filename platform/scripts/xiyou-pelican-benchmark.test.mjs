import assert from "node:assert/strict";
import test from "node:test";
import { MODELS, PROMPT, parseResponse, passed, probe, renderReport } from "./xiyou-pelican-benchmark.mjs";

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="30"/></svg>';
const sse = (data) => `data: ${JSON.stringify(data)}\n\n`;

test("uses the four requested models and one identical prompt", () => {
  assert.deepEqual(MODELS, ["wenshu-750b", "jinchanzi-816b", "xiaobailong-9b", "wujing-285b"]);
  assert.match(PROMPT, /pelican riding a bicycle/);
});

test("collects SSE content, usage, completion and SVG", () => {
  const raw = sse({ choices: [{ delta: { content: svg } }] })
    + sse({ model: "wenshu-750b", choices: [{ delta: {}, finish_reason: "stop" }] })
    + sse({ choices: [], usage: { completion_tokens: 100 } }) + "data: [DONE]\n\n";
  const result = parseResponse(raw, "text/event-stream");
  assert.equal(result.svg, svg);
  assert.equal(result.usage.completion_tokens, 100);
  assert.equal(passed(200, result), true);
});

test("does not count HTTP 200 with a stream error as a pass", () => {
  const result = parseResponse(sse({ error: { code: "relay_unavailable" } }) + "data: [DONE]\n\n", "text/event-stream");
  assert.equal(result.errors[0].code, "relay_unavailable");
  assert.equal(passed(200, result), false);
});

test("retains JSON upstream errors", () => {
  const result = parseResponse('{"error":{"message":"The relay is temporarily unavailable.","code":"relay_unavailable"}}', "application/json");
  assert.equal(result.errors[0].code, "relay_unavailable");
  assert.equal(passed(503, result), false);
});

test("rejects truncated or unfinished streams", () => {
  const unfinished = parseResponse(sse({ choices: [{ delta: { content: svg } }] }), "text/event-stream");
  assert.equal(passed(200, unfinished), false);
  const truncated = parseResponse(JSON.stringify({ choices: [{ message: { content: svg }, finish_reason: "length" }] }));
  assert.equal(passed(200, truncated), false);
});

test("does not treat reasoning-only or plain-text output as SVG", () => {
  const result = parseResponse(sse({ choices: [{ delta: { reasoning_content: svg, content: "I drew a pelican." } }] }) + "data: [DONE]\n\n");
  assert.equal(result.svg, undefined);
  assert.equal(passed(200, result), false);
});

test("handles fenced SVG without modifying its artwork", () => {
  const result = parseResponse(JSON.stringify({ choices: [{ message: { content: `\u0060\u0060\u0060svg\n${svg}\n\u0060\u0060\u0060` }, finish_reason: "stop" }] }));
  assert.equal(result.svg, svg);
});

test("probe pins the provider alias and redacts credentials without retrying", async () => {
  const calls = [];
  const result = await probe("wujing-285b", { base: "http://localhost", token: "local-private-token",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ error: { message: "local-private-token sk-test-secret", code: "relay_unavailable" } }), { status: 503, headers: { "content-type": "application/json" } });
    } });
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].options.body).model, "pool/xiyou-wujing-285b");
  assert.equal(JSON.parse(calls[0].options.body).messages[0].content, PROMPT);
  assert.equal(result.firstContentMs, null);
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.raw, /local-private-token|sk-test-secret/);
});

test("reports infrastructure failures without fabricated images or rankings", () => {
  const report = renderReport({ startedAt: "2026-11-29T00:00:00Z", results: [{ model: "wujing-285b", ok: false, status: 503, elapsedMs: 1234, errors: [{ code: "relay_unavailable" }] }] });
  assert.match(report, /relay_unavailable/);
  assert.match(report, /未收到可展示/);
  assert.doesNotMatch(report, /!\[/);
});
