import { test } from "node:test";
import assert from "node:assert/strict";
import type { ModelUsageRow, ModelUsageSnapshot, UsageDay } from "../src/api.js";
import { dailyUsage, topModels } from "../src/overview-data.js";

const DAY = 86_400_000;

function day(date: string, requests: number, engine = "agent2api"): UsageDay {
  return { date, engine, requests, successes: requests, tokens: 0, cacheHitTokens: 0 };
}

function row(model: string, totalTokens: number): ModelUsageRow {
  return {
    engines: ["agent2api"],
    model,
    name: model,
    calls: 1,
    errors: 0,
    inputTokens: totalTokens,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens,
    cost: null,
    unpricedCalls: 0,
    share: 0,
    cacheRate: 0,
  };
}

function snapshot(overrides: Partial<ModelUsageSnapshot> = {}): ModelUsageSnapshot {
  return {
    windowDays: 7,
    generatedAt: Date.UTC(2026, 11, 7, 10, 30),
    totals: {
      calls: 0, errors: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
      totalTokens: 0, cost: 0, unpricedCalls: 0, models: 0,
    },
    rows: [],
    daily: [],
    notes: [],
    ...overrides,
  };
}

test("dailyUsage: 固定 7 天，按 UTC 日期升序，缺失日为 null", () => {
  const days = dailyUsage(snapshot());
  assert.equal(days.length, 7);
  assert.deepEqual(days.map((entry) => entry.date), [
    "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04",
    "2026-12-05", "2026-12-06", "2026-12-07",
  ]);
  assert.ok(days.every((entry) => entry.magpie === null && entry.agent2api === null));
});

test("dailyUsage: 有数据的日子填上对应引擎请求数", () => {
  const days = dailyUsage(snapshot({
    daily: [{
      date: "2026-12-06",
      agent2api: day("2026-12-06", 42),
      magpie: day("2026-12-06", 7, "magpie"),
    }],
  }));
  const target = days.find((entry) => entry.date === "2026-12-06");
  assert.equal(target?.agent2api, 42);
  assert.equal(target?.magpie, 7);
  const empty = days.find((entry) => entry.date === "2026-12-05");
  assert.equal(empty?.agent2api, null);
});

test("dailyUsage: 某引擎缺该日数据时只有那一侧为 null", () => {
  const days = dailyUsage(snapshot({
    daily: [{ date: "2026-12-07", agent2api: day("2026-12-07", 9), magpie: null }],
  }));
  const target = days.at(-1);
  assert.equal(target?.agent2api, 9);
  assert.equal(target?.magpie, null);
});

test("dailyUsage: 非法/负数请求数按缺失处理，不显示 0", () => {
  const days = dailyUsage(snapshot({
    daily: [{ date: "2026-12-07", agent2api: day("2026-12-07", Number.NaN), magpie: day("2026-12-07", -1, "magpie") }],
  }));
  assert.equal(days.at(-1)?.agent2api, null);
  assert.equal(days.at(-1)?.magpie, null);
});

test("dailyUsage: generatedAt 非法时返回空数组", () => {
  assert.deepEqual(dailyUsage(snapshot({ generatedAt: Number.NaN })), []);
});

test("topModels: 按 token 降序，同量按模型名升序", () => {
  const top = topModels(snapshot({
    rows: [row("b-model", 100), row("a-model", 100), row("c-model", 300)],
  }));
  assert.deepEqual(top.map((entry) => entry.model), ["c-model", "a-model", "b-model"]);
});

test("topModels: 最多 5 条", () => {
  const rows = Array.from({ length: 8 }, (_, index) => row(`m${index}`, 10 + index));
  assert.equal(topModels(snapshot({ rows })).length, 5);
});

test("topModels: 过滤零 token 与非法值，tokenShare 按 filtered 总量归一", () => {
  const top = topModels(snapshot({
    rows: [row("a", 300), row("zero", 0), row("neg", -5), row("nan", Number.NaN)],
  }));
  assert.deepEqual(top.map((entry) => entry.model), ["a"]);
  assert.equal(top[0]?.tokenShare, 1);
});

test("topModels: 没有有效行时返回空数组，不做除零", () => {
  assert.deepEqual(topModels(snapshot({ rows: [row("zero", 0)] })), []);
});
