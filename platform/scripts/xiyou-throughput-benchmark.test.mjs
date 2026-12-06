import assert from "node:assert/strict";
import test from "node:test";
import { calculateMetrics, consumeFrame, createState, probe, summarize } from "./xiyou-throughput-benchmark.mjs";

const frame = (delta, extra = {}) => `data: ${JSON.stringify({ model: "test", choices: [{ index: 0, delta }], ...extra })}\n\n`;
const sample = (overrides = {}) => ({ ...createState(), requestedModel: "pool/test", expectedResponseIds: ["test"],
  responseModels: ["test"], status: 200, done: true, finishReason: "stop", content: "visible text", elapsedMs: 5000,
  firstAnyMs: 100, lastAnyMs: 4100, firstReasoningMs: 100, firstContentMs: 1100, lastContentMs: 4100,
  contentFrames: 4, reasoningFrames: 2, usage: { completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 50 } }, ...overrides });

test("SSE parser separates reasoning, content, usage, terminal reason and DONE", () => {
  const state = createState();
  consumeFrame(state, ": ping", 0);
  consumeFrame(state, frame({ role: "assistant" }), 10);
  consumeFrame(state, frame({ reasoning_content: "thinking" }), 100);
  consumeFrame(state, frame({ content: "answer" }), 500);
  consumeFrame(state, frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 30 } }), 600);
  consumeFrame(state, "data: [DONE]", 601);
  assert.equal(state.content, "answer");
  assert.equal(state.reasoning, "thinking");
  assert.equal(state.firstAnyMs, 100);
  assert.equal(state.firstContentMs, 500);
  assert.equal(state.usage.completion_tokens, 30);
  assert.equal(state.finishReason, "stop");
  assert.equal(state.done, true);
  assert.deepEqual(state.responseModels, ["test"]);
});

test("malformed SSE and embedded errors invalidate a request", () => {
  const state = createState();
  consumeFrame(state, "data: broken", 1);
  consumeFrame(state, 'data: {"error":{"message":"upstream failed"}}', 2);
  assert.deepEqual(state.errors, ["Malformed SSE JSON", "upstream failed"]);
  assert.equal(calculateMetrics(sample({ errors: state.errors })).delivered, false);
});

test("total completion contains reasoning, not an additive token count", () => {
  const m = calculateMetrics(sample());
  assert.equal(m.completionTokens, 200);
  assert.equal(m.reasoningTokens, 50);
  assert.equal(m.visibleTokens, 150);
  assert.equal(m.totalEndToEndTps, 40);
  assert.equal(m.visibleEndToEndTps, 30);
  assert.equal(m.totalArrivalReferenceTps, 50);
  assert.equal(m.visibleArrivalReferenceTps, 50);
});

test("missing reasoning usage is unknown, not zero", () => {
  const m = calculateMetrics(sample({ usage: { completion_tokens: 200 } }));
  assert.equal(m.reasoningTokens, null);
  assert.equal(m.visibleTokens, null);
  assert.equal(m.visibleEndToEndTps, null);
  assert.equal(m.totalEndToEndTps, 40);
});

test("impossible reasoning token counts are not subtracted", () => {
  assert.equal(calculateMetrics(sample({ usage: { completion_tokens: 20, reasoning_tokens: 21 } })).visibleTokens, null);
});

test("missing completion usage does not invent a tokenizer estimate", () => {
  const m = calculateMetrics(sample({ usage: null }));
  assert.equal(m.delivered, true);
  assert.equal(m.totalEndToEndTps, null);
  assert.equal(m.visibleEndToEndTps, null);
  assert.ok(m.visibleCharsPerSecond > 0);
});

test("explicit zero reasoning token count permits visible throughput", () => {
  const m = calculateMetrics(sample({ usage: { completion_tokens: 200, reasoning_tokens: 0 } }));
  assert.equal(m.visibleTokens, 200);
  assert.equal(m.visibleEndToEndTps, 40);
});

test("common requested token ceiling need not cap returned total tokens", () => {
  const m = calculateMetrics(sample({ finishReason: "length", usage: { completion_tokens: 3260, reasoning_tokens: 1212 } }));
  assert.equal(m.outcome, "token-limit");
  assert.equal(m.visibleTokens, 2048);
});

test("errors, interrupted streams, empty answers and wrong model labels do not receive zero throughput", () => {
  for (const extra of [{ status: 503 }, { done: false }, { content: "" }, { finishReason: null },
    { gateway: { modelFallback: "true" } }, { responseModels: ["wrong"] }, { responseModels: ["test", "wrong"] },
    { responseModels: [] }, { transportError: "Client wall-clock deadline 10ms exceeded" }]) {
    const m = calculateMetrics(sample(extra));
    assert.equal(m.delivered, false, JSON.stringify(extra));
    assert.equal(m.totalEndToEndTps, null);
    assert.equal(m.visibleEndToEndTps, null);
  }
});

test("batched or tiny streaming windows cannot create arrival throughput", () => {
  for (const extra of [{ lastAnyMs: 100, lastContentMs: 1100 }, { lastAnyMs: 999, lastContentMs: 1500 },
    { contentFrames: 1, reasoningFrames: 1 }]) {
    const m = calculateMetrics(sample(extra));
    assert.equal(m.totalArrivalReferenceTps, null);
    assert.equal(m.visibleArrivalReferenceTps, null);
  }
});

test("unobserved reasoning prevents total streaming rate claims", () => {
  assert.equal(calculateMetrics(sample({ firstReasoningMs: null })).totalArrivalReferenceTps, null);
});

test("median ignores failed samples instead of treating them as zero", () => {
  const result = summarize([
    { id: "wenshu-750b", delivered: true, completionTokens: 1, totalEndToEndTps: 10, firstContentMs: 100 },
    { id: "wenshu-750b", delivered: true, completionTokens: 1, totalEndToEndTps: 30, firstContentMs: 300 },
    { id: "wenshu-750b", delivered: false, totalEndToEndTps: null },
  ])[0];
  assert.equal(result.attempts, 3);
  assert.equal(result.delivered, 2);
  assert.equal(result.totalEndToEndTpsMedian, 20);
  assert.equal(result.firstContentMsMedian, 200);
  assert.equal(result.visibleEndToEndTpsMedian, null);
});

test("client wall-clock deadline also covers fetch implementations ignoring abort", async () => {
  const start = performance.now();
  const result = await probe({ id: "test", route: "test", responseIds: [] }, {
    token: "secret", timeoutMs: 30, fetchImpl: () => new Promise(() => {}),
  });
  assert.equal(result.outcome, "timeout");
  assert.equal(result.delivered, false);
  assert.ok(performance.now() - start < 1000);
});

test("actual stream consumption handles fragmented UTF-8 and a terminal frame", async () => {
  const encoder = new TextEncoder();
  const raw = frame({ reasoning_content: "思考" }) + frame({ content: "正文" }, {
    choices: [{ index: 0, delta: { content: "正文" }, finish_reason: "length" }],
    usage: { completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 2 } },
  }) + "data: [DONE]\n\n";
  const bytes = encoder.encode(raw);
  const result = await probe({ id: "test", route: "test", responseIds: ["test"] }, {
    token: "secret", timeoutMs: 1000, fetchImpl: async () => new Response(new ReadableStream({
      start(controller) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close(); },
    }), { headers: { "content-type": "text/event-stream" } }),
  });
  assert.equal(result.outcome, "token-limit");
  assert.equal(result.content, "正文");
  assert.equal(result.reasoning, "思考");
  assert.equal(result.visibleTokens, 8);
  assert.equal(result.visibleArrivalReferenceTps, null);
});
