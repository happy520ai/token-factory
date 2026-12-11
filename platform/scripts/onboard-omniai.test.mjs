// OmniAI 接入脚本纯函数单测（纯 ESM，不依赖 tsx、不触网）。
import assert from "node:assert/strict";
import test from "node:test";

import {
  BASE_URL,
  MODELS,
  MODEL_ALIASES,
  PROVIDER_NAME,
  createMappings,
  selectModels,
} from "./onboard-omniai.mjs";

test("provider 坐标为 Responses 协议站点", () => {
  assert.equal(BASE_URL, "https://sub.omniai.cc/v1");
  assert.equal(PROVIDER_NAME, "omniai");
  assert.deepEqual(MODELS, ["gpt-6.1-sol", "gpt-6-astra"]);
});

test("selectModels 只保留目录中真实存在且已实测的模型", () => {
  const catalog = { data: [{ id: "gpt-6.1-sol" }, { id: "gpt-5.5" }, { id: "gpt-6-astra" }] };
  assert.deepEqual(selectModels(catalog), ["gpt-6.1-sol", "gpt-6-astra"]);
  assert.deepEqual(selectModels({ data: [] }), []);
  assert.deepEqual(selectModels(null), []);
});

test("selectModels 兼容字符串行与缺失 id", () => {
  const catalog = { data: [{ id: "gpt-6-astra" }, { nope: true }, "gpt-6.1-sol"] };
  assert.deepEqual(selectModels(catalog), ["gpt-6-astra"]);
});

test("别名带 omniai- 前缀，避免裸模型名跨家去重", () => {
  const mappings = createMappings(MODELS);
  assert.deepEqual(mappings, [
    { alias: "omniai-gpt-6.1-sol", target: "gpt-6.1-sol", enabled: true },
    { alias: "omniai-gpt-6-astra", target: "gpt-6-astra", enabled: true },
  ]);
  for (const item of mappings) {
    assert.equal(item.alias, MODEL_ALIASES.get(item.target));
    assert.ok(item.alias.startsWith("omniai-"));
  }
});
