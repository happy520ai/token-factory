// Asari 接入脚本纯函数单测（纯 ESM，不依赖 tsx、不触网）。
import assert from "node:assert/strict";
import test from "node:test";

import {
  BASE_URL,
  MODELS,
  MODEL_ALIASES,
  MODEL_CAPABILITIES,
  PROVIDER_NAME,
  createMappings,
  selectModels,
} from "./onboard-asari.mjs";

test("provider 坐标必须带 /serving 段（其它路径全 403）", () => {
  assert.equal(BASE_URL, "https://prod.asari.ai/api/v1/serving");
  assert.equal(PROVIDER_NAME, "asari");
  assert.deepEqual(MODELS, ["deepseek-v4.1-flash-1017"]);
});

test("selectModels 只保留目录中真实存在且已实测的模型", () => {
  const catalog = { data: [{ id: "deepseek-v4.1-flash-1017" }, { id: "deepseek-v4.1-flash" }] };
  assert.deepEqual(selectModels(catalog), ["deepseek-v4.1-flash-1017"]);
  assert.deepEqual(selectModels({ data: [] }), []);
  assert.deepEqual(selectModels(null), []);
});

test("selectModels 兼容字符串行与缺失 id", () => {
  const catalog = { data: [{ id: "deepseek-v4.1-flash-1017" }, { nope: true }, "other"] };
  assert.deepEqual(selectModels(catalog), ["deepseek-v4.1-flash-1017"]);
});

test("别名带 asari- 前缀，避免裸模型名跨家去重", () => {
  const mappings = createMappings(MODELS);
  assert.deepEqual(mappings, [
    { alias: "asari-deepseek-v4.1-flash-1017", target: "deepseek-v4.1-flash-1017", enabled: true, reasoning: "" },
  ]);
  for (const item of mappings) {
    assert.equal(item.alias, MODEL_ALIASES.get(item.target));
    assert.ok(item.alias.startsWith("asari-"));
  }
});

test("能力上限与目录声明一致（1M 上下文 / 393216 输出）", () => {
  assert.deepEqual(MODEL_CAPABILITIES["deepseek-v4.1-flash-1017"], {
    maxInputTokens: 1048576,
    maxOutputTokens: 393216,
  });
  for (const model of MODELS) assert.ok(MODEL_CAPABILITIES[model], `${model} 缺少能力声明`);
});
