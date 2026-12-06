import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeGatewayUsage, usageFromPayload } from "../src/gateway-usage.js";

test("usage parser normalizes Chat/Responses cache reads into noncached input plus cache", () => {
  const chat = usageFromPayload({ usage: {
    prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40 },
  } });
  assert.deepEqual(chat, { inputTokens: 60, cacheReadTokens: 40, outputTokens: 20, totalTokens: 120 });

  const responses = usageFromPayload({ response: { usage: {
    input_tokens: 100, output_tokens: 20, total_tokens: 120,
    input_tokens_details: { cached_tokens: 40 },
  } } });
  assert.deepEqual(responses, { inputTokens: 60, cacheReadTokens: 40, outputTokens: 20, totalTokens: 120 });
});

test("usage parser normalizes Magpie input/cache split and Anthropic partial cache fields", () => {
  assert.deepEqual(usageFromPayload({ usage: { input: 80, cache_read: 20, output: 10 } }), {
    inputTokens: 80, cacheReadTokens: 20, outputTokens: 10, totalTokens: 110,
  });
  assert.deepEqual(usageFromPayload({ type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 25 } } }), {
    inputTokens: 100, cacheReadTokens: 25, outputTokens: null, totalTokens: null,
  });
});

test("usage parser rejects invented values and safely merges partial frames", () => {
  assert.equal(usageFromPayload({ usage: { prompt_tokens: -1, completion_tokens: "9" } }), null);
  const first = usageFromPayload({ message: { usage: { input_tokens: 12, cache_read_input_tokens: 4 } } });
  const next = usageFromPayload({ usage: { output_tokens: 8 } });
  assert.deepEqual(mergeGatewayUsage(first, next), {
    inputTokens: 12, cacheReadTokens: 4, outputTokens: 8, totalTokens: 20
  });
});
