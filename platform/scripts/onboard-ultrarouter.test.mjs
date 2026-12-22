// UltraRouter 接入脚本纯函数单测（纯 ESM，不依赖 tsx、不触网、不指向真实引擎端口）。
import assert from "node:assert/strict";
import test from "node:test";

import {
  BASE_URL,
  MODELS,
  MODEL_ALIASES,
  MODEL_CAPABILITIES,
  PROVIDER_NAME,
  createMappings,
  mergeModels,
  selectModels,
} from "./onboard-ultrarouter.mjs";

test("provider 坐标与托管名单（只含实调通过的 3 个，不含泄漏上游的 deepseek-v4.1-flash）", () => {
  assert.equal(BASE_URL, "https://ultrarouter.org/v1");
  assert.equal(PROVIDER_NAME, "ultrarouter");
  assert.deepEqual(MODELS, ["codex-auto-review", "gpt-6.1-sol", "gpt-6.2-sol"]);
  assert.ok(!MODELS.includes("deepseek-v4.1-flash"));
});

test("selectModels 只保留目录中真实存在且已实测的模型", () => {
  const catalog = { data: [
    { id: "codex-auto-review" },
    { id: "deepseek-v4.1-flash" },
    { id: "gpt-6.1-sol" },
    { id: "gpt-6.2-sol" },
  ] };
  assert.deepEqual(selectModels(catalog), MODELS);
  assert.deepEqual(selectModels({ data: [{ id: "gpt-6.1-sol" }] }), ["gpt-6.1-sol"]);
  assert.deepEqual(selectModels({ data: [] }), []);
  assert.deepEqual(selectModels(null), []);
});

test("selectModels 兼容字符串行与缺失 id", () => {
  const catalog = { data: [{ id: "gpt-6.2-sol" }, { nope: true }, "codex-auto-review"] };
  assert.deepEqual(selectModels(catalog), ["codex-auto-review", "gpt-6.2-sol"]);
});

test("别名带 ultrarouter- 前缀，避免裸模型名跨家去重；不绑思考等级", () => {
  const mappings = createMappings(MODELS);
  assert.deepEqual(mappings, [
    { alias: "ultrarouter-codex-auto-review", target: "codex-auto-review", enabled: true, reasoning: "" },
    { alias: "ultrarouter-gpt-6.1-sol", target: "gpt-6.1-sol", enabled: true, reasoning: "" },
    { alias: "ultrarouter-gpt-6.2-sol", target: "gpt-6.2-sol", enabled: true, reasoning: "" },
  ]);
  for (const item of mappings) {
    assert.equal(item.alias, MODEL_ALIASES.get(item.target));
    assert.ok(item.alias.startsWith("ultrarouter-"));
  }
  for (const model of MODELS) assert.ok(MODEL_ALIASES.has(model), `${model} 缺少别名`);
});

test("能力上限未实测，不写死", () => {
  assert.deepEqual(MODEL_CAPABILITIES, {});
  assert.deepEqual(createMappings(["gpt-6.1-sol"])[0].reasoning, "");
});

test("mergeModels 保留别的脚本挂进同一 provider 的模型，本脚本条目以脚本为准", () => {
  const provider = {
    models: [
      { id: "gpt-6.1-sol", enabled: false, reasoning: "max" },
      { id: "other-model", enabled: true, capabilities: { maxInputTokens: 4194304 } },
    ],
    mappings: [
      { alias: "ultrarouter-gpt-6.1-sol", target: "gpt-6.1-sol", enabled: false, reasoning: "max" },
      { alias: "ultrarouter-legacy-sol", target: "gpt-6.1-sol", enabled: true, reasoning: "" },
      { alias: "ultrarouter-other-model", target: "other-model", enabled: true, reasoning: "" },
    ],
  };
  const table = mergeModels(provider, MODELS);
  assert.deepEqual(table.models, [
    { id: "other-model", enabled: true, capabilities: { maxInputTokens: 4194304 } },
    { id: "codex-auto-review", enabled: true },
    { id: "gpt-6.1-sol", enabled: true },
    { id: "gpt-6.2-sol", enabled: true },
  ]);
  assert.deepEqual(table.mappings.slice(0, 2), [
    { alias: "ultrarouter-legacy-sol", target: "gpt-6.1-sol", enabled: true, reasoning: "" },
    { alias: "ultrarouter-other-model", target: "other-model", enabled: true, reasoning: "" },
  ]);
  assert.deepEqual(table.mappings.slice(2), createMappings(MODELS));
});

test("mergeModels 对空 provider 等价于整表写入", () => {
  for (const provider of [null, undefined, {}, { models: [], mappings: [] }]) {
    const table = mergeModels(provider, MODELS);
    assert.deepEqual(table.models, MODELS.map((id) => ({ id, enabled: true })));
    assert.deepEqual(table.mappings, createMappings(MODELS));
  }
});
