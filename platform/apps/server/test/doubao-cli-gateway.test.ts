import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DOUBAO_MODEL, prepareDoubaoRequest } from "../src/doubao-cli.js";

/**
 * 网关层的纯函数约束（离线）：请求体校验与命名空间边界。
 * HTTP 层的转发/鉴权复用与 Vibe 相同的网关骨架，这里只钉住豆包独有的规则。
 */
describe("doubao-cli 命名空间", () => {
  test("模型名固定为 doubao-cli/auto，其它 doubao-cli/* 一律拒绝", () => {
    assert.equal(DOUBAO_MODEL, "doubao-cli/auto");
    assert.throws(() =>
      prepareDoubaoRequest({ model: "doubao-cli/deepseek", messages: [{ role: "user", content: "x" }] }),
    );
  });

  test("不接受工具调用：客户端带着 tools 时必须 400，而不是静默丢弃", () => {
    assert.throws(() =>
      prepareDoubaoRequest({
        model: DOUBAO_MODEL,
        messages: [{ role: "user", content: "x" }],
        tools: [{ type: "function", function: { name: "noop" } }],
      }),
    );
  });

  test("reasoning_effort 只有三档；Responses 风格的 reasoning.effort 也接受", () => {
    const base = { model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] };
    assert.equal(prepareDoubaoRequest({ ...base, reasoning_effort: "low" }).effort, "low");
    assert.equal(prepareDoubaoRequest({ ...base, reasoning: { effort: "medium" } }).effort, "medium");
    assert.throws(() => prepareDoubaoRequest({ ...base, reasoning_effort: "ultra" }));
  });

  test("没有消息、超过 32 条消息都拒绝", () => {
    assert.throws(() => prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [] }));
    const many = Array.from({ length: 33 }, (_, index) => ({ role: index === 32 ? "user" : "assistant", content: "x" }));
    assert.throws(() => prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: many }));
  });
});
