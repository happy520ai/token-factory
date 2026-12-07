import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAccountPayload } from "../src/routes.js";

test("buildAccountPayload: 扁平的 apiKey 必须透传（UI 追加 key 的形态）", () => {
  const input = buildAccountPayload({
    provider: "custom-example01",
    apiKey: "sk-test-key",
    name: "Example Provider-2",
  });
  assert.ok(input);
  assert.equal(input.provider, "custom-example01");
  assert.equal(input.apiKey, "sk-test-key");
  assert.equal(input.name, "Example Provider-2");
});

test("buildAccountPayload: fields 形态仍然有效（benefits 走的是这条）", () => {
  const input = buildAccountPayload({
    provider: "custom-abc",
    fields: { apiKey: "sk-in-fields" },
  });
  assert.ok(input);
  assert.equal(input.apiKey, "sk-in-fields");
  assert.equal(input.provider, "custom-abc");
});

test("buildAccountPayload: 扁平 apiKey 与 fields 同时给时，扁平优先", () => {
  const input = buildAccountPayload({
    provider: "custom-abc",
    apiKey: "sk-flat",
    fields: { apiKey: "sk-nested" },
  });
  assert.ok(input);
  assert.equal(input.apiKey, "sk-flat");
});

test("buildAccountPayload: 空 apiKey 不写入空串", () => {
  const input = buildAccountPayload({ provider: "custom-abc", apiKey: "   " });
  assert.ok(input);
  assert.equal("apiKey" in input, false);
});

test("buildAccountPayload: 缺 provider 返回 null（路由据此回 400）", () => {
  assert.equal(buildAccountPayload({ apiKey: "sk-x" }), null);
  assert.equal(buildAccountPayload({ provider: "   " }), null);
});
