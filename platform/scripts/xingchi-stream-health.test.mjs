import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyProbeResponse,
  detectPolicyBlock,
  inspectSseCompletion,
  policyBlockClassification,
  probePaths,
  probeWithSomeKey,
} from "./xingchi-stream-health.mjs";

const sse = (event) => `data: ${JSON.stringify(event)}\n\n`;
const blocked = () => classifyProbeResponse(403, JSON.stringify({ error: { code: "client_not_allowed" } }), "responses");

test("Responses requires response.completed rather than HTTP 200 or EOF", () => {
  assert.deepEqual(classifyProbeResponse(200, sse({ type: "response.created" }), "responses"), {
    ok: false, status: 200, terminal: false, error: "SSE ended before protocol completion",
  });
  assert.equal(classifyProbeResponse(200, sse({ type: "response.incomplete" }), "responses").ok, false);
  assert.equal(classifyProbeResponse(200, sse({ type: "response.failed", response: { error: { message: "upstream failed" } } }), "responses").ok, false);
});

test("Responses only passes its completed terminal event", () => {
  assert.deepEqual(classifyProbeResponse(200, sse({ type: "response.completed" }), "responses"), {
    ok: true, status: 200, terminal: true,
  });
  assert.equal(classifyProbeResponse(503, sse({ type: "response.completed" }), "responses").ok, false);
});

test("Chat requires both finish_reason and DONE", () => {
  const finished = sse({ choices: [{ finish_reason: "stop" }] });
  assert.equal(classifyProbeResponse(200, finished, "chat").ok, false);
  assert.equal(classifyProbeResponse(200, "data: [DONE]\n\n", "chat").ok, false);
  assert.equal(classifyProbeResponse(200, finished + "data: [DONE]\n\n", "chat").ok, true);
  assert.equal(classifyProbeResponse(200, sse({ choices: [{ finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n", "chat").ok, true);
});

test("an SSE error event never passes as healthy", () => {
  const result = inspectSseCompletion(sse({ type: "response.completed" }) + sse({ error: { message: "stream failure" } }), "responses");
  assert.equal(result.completed, false);
  assert.equal(result.error, "stream failure");
});

test("HTTP 403 client_not_allowed is a non-retryable policy block", () => {
  const result = blocked();
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(result.policyBlocked, true);
  assert.equal(result.retryable, false);
  assert.equal(detectPolicyBlock(403, "client_not_allowed", "responses"), true);
  assert.equal(detectPolicyBlock(403, JSON.stringify({ error: { message: "invalid api key" } }), "responses"), false);
});

test("HTTP 200 SSE error and response.failed policy refusals are recognized", () => {
  const events = [
    { error: { message: "client_not_allowed" } },
    { type: "response.failed", response: { error: { message: "client_not_allowed" } } },
    { type: "error", message: "client_not_allowed" },
  ];
  for (const event of events) {
    const result = classifyProbeResponse(200, sse(event), "responses");
    assert.equal(result.ok, false);
    assert.equal(result.policyBlocked, true);
    assert.equal(result.retryable, false);
  }
  assert.equal(detectPolicyBlock(200, sse(events[0]), "chat"), true);
});

test("policy codes are recognized without a matching or short message", () => {
  for (const event of [
    { error: { code: "client_not_allowed", message: "Unsupported client" } },
    { type: "response.failed", response: { error: { code: "client_not_allowed" } } },
    { type: "error", code: "client_not_allowed" },
    { type: "error", message: "x".repeat(200) + " client_not_allowed" },
  ]) {
    assert.equal(detectPolicyBlock(200, sse(event), "responses"), true);
  }
});

test("an SSE event name can identify an error without a JSON type field", () => {
  assert.equal(detectPolicyBlock(200, 'event: error\ndata: {"code":"client_not_allowed"}\n\n', "responses"), true);
  assert.equal(detectPolicyBlock(200, 'event: error\ndata: {"message":"other error"}\n\ndata: {"delta":"client_not_allowed"}\n\n', "responses"), false);
});

test("model content mentioning client_not_allowed is not a policy refusal", () => {
  const body = sse({ type: "response.output_text.delta", delta: "client_not_allowed" }) + sse({ type: "response.completed" });
  const result = classifyProbeResponse(200, body, "responses");
  assert.equal(result.ok, true);
  assert.equal(result.policyBlocked, undefined);
  assert.equal(detectPolicyBlock(200, "plain text client_not_allowed", "chat"), false);
});

test("non-object SSE data is ignored without masking the terminal event", () => {
  const body = "data: null\n\ndata: 42\n\n" + sse({ type: "response.completed" });
  assert.equal(classifyProbeResponse(200, body, "responses").ok, true);
});

test("the production key rotation stops on the first client policy refusal", async () => {
  const called = [];
  const result = await probeWithSomeKey(["first", "second", "third"], async (key) => {
    called.push(key);
    return blocked();
  });
  assert.deepEqual(called, ["first"]);
  assert.equal(result.policyBlocked, true);
});

test("per-key faults still rotate and stop on a healthy key", async () => {
  const called = [];
  const result = await probeWithSomeKey(["first", "second", "third"], async (key) => {
    called.push(key);
    return key === "first" ? { ok: false, status: 401 } : { ok: true, status: 200 };
  });
  assert.deepEqual(called, ["first", "second"]);
  assert.equal(result.ok, true);
});

test("per-key rotation remains bounded to three attempts", async () => {
  let calls = 0;
  await probeWithSomeKey([1, 2, 3, 4], async () => {
    calls += 1;
    return { ok: false, status: 503 };
  });
  assert.equal(calls, 3);
});

test("a direct policy refusal skips both proxy and Magpie inference", async () => {
  const called = [];
  const result = await probePaths(["first", "second"], {
    direct: async () => { called.push("direct"); return blocked(); },
    proxied: async () => { called.push("proxied"); throw new Error("must not run"); },
    magpie: async () => { called.push("magpie"); throw new Error("must not run"); },
  });
  assert.deepEqual(called, ["direct"]);
  assert.equal(result.proxied.skipped, "client_not_allowed");
  assert.equal(result.magpie.skipped, "client_not_allowed");
  assert.deepEqual(policyBlockClassification(Object.values(result)), {
    classification: "probe_client_not_allowed", interactivePath: "unverified",
  });
});

test("a proxy policy refusal skips the Magpie inference", async () => {
  const called = [];
  const result = await probePaths(["first", "second"], {
    direct: async () => { called.push("direct"); return { ok: true }; },
    proxied: async () => { called.push("proxied"); return blocked(); },
    magpie: async () => { throw new Error("must not run"); },
  });
  assert.deepEqual(called, ["direct", "proxied"]);
  assert.equal(result.magpie.skipped, "client_not_allowed");
});

test("healthy paths run normally and ordinary failures are not policy blocks", async () => {
  const called = [];
  const result = await probePaths(["first"], Object.fromEntries(["direct", "proxied", "magpie"].map((name) => [name, async () => {
    called.push(name);
    return { ok: true, status: 200 };
  }])));
  assert.deepEqual(called, ["direct", "proxied", "magpie"]);
  assert.equal(policyBlockClassification(Object.values(result)), null);
  assert.equal(policyBlockClassification([{ ok: false, status: 403 }, { ok: false, status: 0 }]), null);
});
