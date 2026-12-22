import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { callGushResponses, toChatCompletion, toGushResponsesRequest } from "../src/gush-responses.js";

test("Gush chat request maps tools, tool calls and tool results to Responses", () => {
  const request = toGushResponsesRequest({
    model: "gush/glm-5.3-flash",
    messages: [
      { role: "system", content: "你是天气助手" },
      { role: "user", content: [{ type: "text", text: "北京天气？" }] },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup_weather", arguments: "{\"city\":\"北京\"}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "{\"temp_c\":5}" },
    ],
    tools: [{
      type: "function",
      function: {
        name: "lookup_weather",
        description: "查询天气",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
      },
    }],
    tool_choice: { type: "function", function: { name: "lookup_weather" } },
    parallel_tool_calls: false,
    max_tokens: 1024,
    temperature: 0.2,
    reasoning_effort: "low",
  }, "glm-5.3-flash");

  assert.equal(request.model, "glm-5.3-flash");
  assert.equal(request.stream, false);
  assert.deepEqual(request.input, [
    { role: "system", content: "你是天气助手" },
    { role: "user", content: "北京天气？" },
    { type: "function_call", call_id: "call_1", name: "lookup_weather", arguments: "{\"city\":\"北京\"}" },
    { type: "function_call_output", call_id: "call_1", output: "{\"temp_c\":5}" },
  ]);
  assert.deepEqual(request.tools, [{
    type: "function",
    name: "lookup_weather",
    description: "查询天气",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
  }]);
  assert.deepEqual(request.tool_choice, { type: "function", name: "lookup_weather" });
  assert.equal(request.parallel_tool_calls, false);
  assert.equal(request.max_output_tokens, 1024);
  assert.equal(request.temperature, 0.2);
  assert.deepEqual(request.reasoning, { effort: "low" });
});

test("Gush Responses output maps back to OpenAI tool_calls", () => {
  const completion = toChatCompletion({
    status: "completed",
    output: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "need weather" }] },
      { type: "function_call", call_id: "call_abc", name: "lookup_weather", arguments: "{\"city\":\"北京\"}" },
    ],
    usage: { input_tokens: 21, output_tokens: 37, total_tokens: 58 },
  }, "gush/glm-5.3-flash");
  assert.equal(completion.model, "gush/glm-5.3-flash");
  assert.equal(completion.choices[0]?.finish_reason, "tool_calls");
  assert.equal(completion.choices[0]?.message.content, null);
  assert.deepEqual(completion.choices[0]?.message.tool_calls, [{
    id: "call_abc",
    type: "function",
    function: { name: "lookup_weather", arguments: "{\"city\":\"北京\"}" },
  }]);
  assert.deepEqual(completion.usage, { prompt_tokens: 21, completion_tokens: 37, total_tokens: 58 });
});

test("Gush Responses client posts to upstream and returns mapped completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "gush-responses-test-"));
  try {
    const authPath = join(root, "auth.json");
    writeFileSync(authPath, JSON.stringify({ token: "gapp_" + "c".repeat(64) }));
    let seenUrl = "";
    let seenToken = "";
    let seenBody: Record<string, unknown> | null = null;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seenToken = headers?.authorization ?? "";
      seenBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "GATEWAY_OK" }] }],
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const result = await callGushResponses({
      model: "gush/glm-5.3-flash",
      messages: [{ role: "user", content: "hello" }],
    }, "gush/glm-5.3-flash", { authPath, upstreamBaseUrl: "https://api.gush.cc/v1", fetchImpl: fakeFetch });
    assert.equal(seenUrl, "https://api.gush.cc/v1/responses");
    assert.equal(seenToken, `Bearer gapp_${"c".repeat(64)}`);
    assert.equal(seenBody?.model, "glm-5.3-flash");
    assert.equal(result.choices[0]?.message.content, "GATEWAY_OK");
    assert.equal(result.choices[0]?.finish_reason, "stop");
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});
