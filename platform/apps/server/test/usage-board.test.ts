import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeModelUsage, type EngineUsageInput } from "../src/usage-board.js";

function model(overrides: Partial<EngineUsageInput["models"][number]> & { model: string }): EngineUsageInput["models"][number] {
  return {
    calls: 1,
    errors: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    ...overrides,
  };
}

test("mergeModelUsage: 同一模型走两个引擎合并成一行，provider 前缀被剥掉", () => {
  const { rows } = mergeModelUsage([
    {
      engine: "magpie",
      models: [
        model({ model: "workbuddy/glm-5.3", provider: "workbuddy", calls: 4, inputTokens: 100, outputTokens: 10, totalTokens: 110, cost: 0.5 }),
      ],
      daily: [],
    },
    {
      engine: "agent2api",
      models: [model({ model: "GLM-5.3", calls: 6, inputTokens: 200, cacheReadTokens: 50, outputTokens: 20, totalTokens: 270 })],
      daily: [],
    },
  ]);

  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.name, "GLM-5.3");
  assert.deepEqual(row.engines, ["magpie", "agent2api"]);
  assert.equal(row.calls, 10);
  assert.equal(row.inputTokens, 300);
  assert.equal(row.cacheReadTokens, 50);
  assert.equal(row.outputTokens, 30);
  assert.equal(row.totalTokens, 380);
});

test("mergeModelUsage: 大小写与标点差异视为同一模型", () => {
  const { rows } = mergeModelUsage([
    { engine: "agent2api", models: [model({ model: "Kimi-K3.1-Pro", calls: 2, totalTokens: 100 })], daily: [] },
    { engine: "agent2api", models: [model({ model: "kimi-k3.1-pro", calls: 3, totalTokens: 50 })], daily: [] },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.calls, 5);
  assert.equal(rows[0]!.totalTokens, 150);
});

test("mergeModelUsage: 两边都不定价时 cost 保持 null，不假装 0 美元", () => {
  const { rows, totals } = mergeModelUsage([
    { engine: "agent2api", models: [model({ model: "free-model", totalTokens: 10 })], daily: [] },
  ]);
  assert.equal(rows[0]!.cost, null);
  assert.equal(totals.cost, 0);
});

test("mergeModelUsage: 只有一侧定价时 cost 取该侧值，未定价调用数累加", () => {
  const { rows } = mergeModelUsage([
    {
      engine: "magpie",
      models: [model({ model: "workbuddy/hy4free", totalTokens: 10, cost: 0.25, unpricedCalls: 3 })],
      daily: [],
    },
    { engine: "agent2api", models: [model({ model: "hy4free", totalTokens: 20 })], daily: [] },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.cost, 0.25);
  assert.equal(rows[0]!.unpricedCalls, 3);
});

test("mergeModelUsage: 按合计 token 降序，share 与 cacheRate 归一化", () => {
  const { rows, totals } = mergeModelUsage([
    {
      engine: "agent2api",
      models: [
        model({ model: "small", inputTokens: 25, totalTokens: 25 }),
        model({ model: "big", inputTokens: 75, totalTokens: 75 }),
      ],
      daily: [],
    },
  ]);
  assert.deepEqual(rows.map((row) => row.name), ["big", "small"]);
  assert.equal(totals.totalTokens, 100);
  assert.equal(rows[0]!.share, 0.75);
  assert.equal(rows[1]!.share, 0.25);
  // 无缓存命中时缓存率是 0，不是 NaN
  assert.equal(rows[0]!.cacheRate, 0);
});

test("mergeModelUsage: cacheRate 以 prompt（输入+缓存）为分母", () => {
  const { rows } = mergeModelUsage([
    { engine: "agent2api", models: [model({ model: "cached", inputTokens: 20, cacheReadTokens: 80, totalTokens: 100 })], daily: [] },
  ]);
  assert.equal(rows[0]!.cacheRate, 0.8);
});

test("mergeModelUsage: 按天对照按引擎分列并按日期倒序", () => {
  const day = (date: string, engine: "magpie" | "agent2api", requests: number) => ({
    date,
    engine,
    requests,
    successes: requests,
    tokens: requests * 10,
    cacheHitTokens: 0,
  });
  const { daily } = mergeModelUsage([
    { engine: "magpie", models: [], daily: [day("2026-11-18", "magpie", 3), day("2026-11-19", "magpie", 1)] },
    { engine: "agent2api", models: [], daily: [day("2026-11-19", "agent2api", 7)] },
  ]);

  assert.deepEqual(daily.map((row) => row.date), ["2026-11-19", "2026-11-18"]);
  assert.equal(daily[0]!.magpie?.requests, 1);
  assert.equal(daily[0]!.agent2api?.requests, 7);
  assert.equal(daily[1]!.agent2api, null);
});

test("mergeModelUsage: 空输入返回空榜而不是崩溃", () => {
  const { rows, totals, daily } = mergeModelUsage([]);
  assert.deepEqual(rows, []);
  assert.equal(totals.totalTokens, 0);
  assert.equal(totals.models, 0);
  assert.deepEqual(daily, []);
});
