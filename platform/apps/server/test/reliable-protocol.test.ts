import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chatToResponses,
  isReliableModel,
  RELIABLE_MODEL,
  responseToChat,
} from "../src/reliable-protocol.js";

const badRequest = (code?: string) => (error: unknown) => {
  const value = error as { status?: number; code?: string };
  assert.equal(value.status, 400, `期望 400，实际 ${value.status}`);
  if (code) assert.equal(value.code, code);
  return true;
};

test("isReliableModel: 匹配集合当前为空，任何模型都不再走星驰中继", () => {
  // RELIABLE_MODELS 被故意清空：旧池条目已下线，而 model_not_found 的中文
  // 响应体没被 PERMANENT_ERROR 覆盖，会造成无限退避重试。重新加入前必须
  // 同时补上「模型不存在 = 永久失败」的判定。
  assert.equal(isReliableModel(RELIABLE_MODEL), false);
  assert.equal(isReliableModel(`  ${RELIABLE_MODEL}  `), false);
  assert.equal(isReliableModel("pool/other"), false);
  assert.equal(isReliableModel(""), false);
  assert.equal(isReliableModel(null), false);
  // 大小写归一后仍不命中，证明不是靠拼写差异绕过。
  assert.equal(isReliableModel(RELIABLE_MODEL.toUpperCase()), false);
});

test("chatToResponses: 基本请求转成 Responses 形状，且不改入参", () => {
  const chat = {
    model: "whatever",
    messages: [{ role: "user", content: "hello" }],
    temperature: 0.3,
    max_tokens: 100,
  };
  const snapshot = structuredClone(chat);
  const output = chatToResponses(chat);
  assert.equal(output.model, RELIABLE_MODEL);
  assert.equal(output.stream, true);
  assert.equal(output.store, false);
  assert.equal(output.temperature, 0.3);
  assert.equal(output.max_output_tokens, 100);
  assert.deepEqual(chat, snapshot, "入参不得被修改");
});

test("chatToResponses: n 只允许 1", () => {
  assert.throws(() => chatToResponses({ messages: [], n: 2 }), badRequest("unsupported_n"));
  assert.doesNotThrow(() => chatToResponses({ messages: [], n: 1 }));
});

test("chatToResponses: 旧版 functions/function_call 一律拒绝", () => {
  assert.throws(() => chatToResponses({ messages: [], functions: [] }), badRequest("unsupported_legacy_functions"));
  assert.throws(
    () => chatToResponses({ messages: [], function_call: "auto" }),
    badRequest("unsupported_legacy_function_call"),
  );
});

test("chatToResponses: max_completion_tokens 优先于 max_tokens", () => {
  const output = chatToResponses({ messages: [], max_tokens: 10, max_completion_tokens: 20 });
  assert.equal(output.max_output_tokens, 20);
});

test("chatToResponses: 非法 max tokens 用专用错误码", () => {
  for (const value of [0, -1, 1.5, Number.NaN, "100"]) {
    assert.throws(
      () => chatToResponses({ messages: [], max_tokens: value }),
      badRequest("invalid_max_output_tokens"),
      String(value),
    );
  }
});

test("chatToResponses: reasoning_effort 合并进 reasoning.effort", () => {
  const output = chatToResponses({
    messages: [],
    reasoning: { summary: "auto" },
    reasoning_effort: "high",
  });
  assert.deepEqual(output.reasoning, { summary: "auto", effort: "high" });
});

test("chatToResponses: stop 只接受字符串或字符串数组", () => {
  assert.equal(chatToResponses({ messages: [], stop: "\n" }).stop, "\n");
  assert.deepEqual(chatToResponses({ messages: [], stop: ["a", "b"] }).stop, ["a", "b"]);
  assert.throws(() => chatToResponses({ messages: [], stop: [1] }), badRequest());
});

test("chatToResponses: seed 必须是整数，top_logprobs 限 0-20", () => {
  assert.throws(() => chatToResponses({ messages: [], seed: 1.2 }), badRequest());
  assert.throws(() => chatToResponses({ messages: [], top_logprobs: 21 }), badRequest());
  assert.equal(chatToResponses({ messages: [], top_logprobs: 20 }).top_logprobs, 20);
});

test("chatToResponses: 数值字段必须是有限数", () => {
  assert.throws(() => chatToResponses({ messages: [], temperature: Number.POSITIVE_INFINITY }), badRequest());
  assert.throws(() => chatToResponses({ messages: [], top_p: "0.5" }), badRequest());
});

test("responseToChat: 汇总 message 文本与 function_call", () => {
  const chat = responseToChat(
    {
      id: "resp_1",
      output: [
        { type: "message", content: [{ type: "output_text", text: "hel" }, { type: "output_text", text: "lo" }] },
        { type: "function_call", call_id: "call_1", name: "lookup", arguments: '{"q":"x"}' },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    "gpt-x",
  );
  assert.equal(chat.choices[0].message.content, "hello");
  assert.equal(chat.choices[0].message.tool_calls[0].function.name, "lookup");
  assert.equal(chat.choices[0].finish_reason, "tool_calls");
  assert.equal(chat.model, "gpt-x");
});

test("responseToChat: function_call 缺字段时报 502 级错误", () => {
  for (const item of [
    { type: "function_call", name: "n", arguments: "{}" },
    { type: "function_call", call_id: "c", arguments: "{}" },
    { type: "function_call", call_id: "c", name: "n" },
  ]) {
    assert.throws(() => responseToChat({ output: [item] }, "m"), (error: unknown) => {
      const value = error as { code?: string };
      assert.equal(value.code, "invalid_upstream_tool");
      return true;
    });
  }
});

test("responseToChat: 非对象请求或空模型按 400 拒绝", () => {
  assert.throws(() => responseToChat(null, "m"), badRequest());
  assert.throws(() => responseToChat({ output: [] }, ""), badRequest());
  assert.throws(() => responseToChat({ output: "x" }, "m"), badRequest());
});

test("responseToChat: 没有输出时 content 为空串且 finish_reason 是 stop", () => {
  const chat = responseToChat({ output: [] }, "m");
  assert.equal(chat.choices[0].message.content, "");
  assert.equal(chat.choices[0].finish_reason, "stop");
});
