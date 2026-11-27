import test from "node:test";
import assert from "node:assert/strict";
import { dailyUsage, topModels } from "../src/overview-data.js";
import type { ModelUsageRow, ModelUsageSnapshot, UsageDay } from "../src/api.js";

const usage = (requests: number): UsageDay => ({ date: "2026-11-27", engine: "magpie", requests, successes: requests, tokens: 0, cacheHitTokens: 0 });
const model = (name: string, tokens: number): ModelUsageRow => ({ model: name, name, engines: ["magpie"], calls: 1, errors: 0, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, totalTokens: tokens, cost: null, unpricedCalls: 1, share: 0, cacheRate: 0 });
const snapshot = (overrides: Partial<ModelUsageSnapshot> = {}): ModelUsageSnapshot => ({
  windowDays: 7, generatedAt: Date.parse("2026-11-27T00:30:00Z"), daily: [], rows: [], notes: [],
  totals: { calls: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, cost: 0, unpricedCalls: 0, models: 0 },
  ...overrides,
});

test("daily chart spans exactly seven UTC dates in ascending order", () => {
  const rows = dailyUsage(snapshot());
  assert.equal(rows.length, 7);
  assert.equal(rows[0]?.date, "2026-11-21");
  assert.equal(rows[6]?.date, "2026-11-27");
  assert.ok(rows.every((row) => row.magpie === null && row.agent2api === null));
});

test("daily chart preserves explicit zero but never invents missing engine data", () => {
  const result = dailyUsage(snapshot({ daily: [{ date: "2026-11-27", magpie: usage(0), agent2api: null }, { date: "2026-11-25", magpie: null, agent2api: usage(12) }] }));
  assert.deepEqual(result[6], { date: "2026-11-27", magpie: 0, agent2api: null });
  assert.deepEqual(result[4], { date: "2026-11-25", magpie: null, agent2api: 12 });
  assert.deepEqual(result[5], { date: "2026-11-26", magpie: null, agent2api: null });
});

test("daily chart excludes invalid counts and out-of-window dates without mutation", () => {
  const input = snapshot({ daily: [{ date: "2026-11-27", magpie: usage(Number.NaN), agent2api: usage(-1) }, { date: "2026-11-01", magpie: usage(999), agent2api: null }, { date: "2026-11-28", magpie: usage(999), agent2api: null }] });
  const before = structuredClone(input.daily);
  assert.ok(dailyUsage(input).every((row) => row.magpie === null && row.agent2api === null));
  assert.deepEqual(input.daily, before);
  assert.deepEqual(dailyUsage(snapshot({ generatedAt: Number.NaN })), []);
});

test("top five uses all recorded models as denominator, not just visible rows", () => {
  const rows = [1, 6, 3, 2, 5, 4].map((tokens) => model(`model-${tokens}`, tokens));
  const input = snapshot({ rows });
  const top = topModels(input);
  assert.deepEqual(top.map((row) => row.totalTokens), [6, 5, 4, 3, 2]);
  assert.equal(top[0]?.tokenShare, 6 / 21);
  assert.ok(top.reduce((sum, row) => sum + row.tokenShare, 0) < 1);
  assert.deepEqual(rows.map((row) => row.totalTokens), [1, 6, 3, 2, 5, 4]);
});

test("top model data filters idle, negative, and non-finite tokens", () => {
  assert.deepEqual(topModels(snapshot()), []);
  const result = topModels(snapshot({ rows: [model("idle", 0), model("negative", -1), model("invalid", Number.NaN), model("infinite", Infinity), model("valid", 2)] }));
  assert.equal(result.length, 1);
  assert.equal(result[0]?.name, "valid");
  assert.equal(result[0]?.tokenShare, 1);
});

test("daily UTC window crosses month and year boundaries", () => {
  const dates = dailyUsage(snapshot({ generatedAt: Date.parse("2027-01-02T23:59:59Z") })).map((day) => day.date);
  assert.deepEqual(dates, ["2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
});

test("equal token counts retain deterministic model order and total share", () => {
  const input = snapshot({ rows: [model("z-model", 10), model("a-model", 10)] });
  const before = structuredClone(input.rows);
  const rows = topModels(input);
  assert.deepEqual(rows.map((row) => row.model), ["a-model", "z-model"]);
  assert.deepEqual(rows.map((row) => row.tokenShare), [0.5, 0.5]);
  assert.deepEqual(input.rows, before);
});
