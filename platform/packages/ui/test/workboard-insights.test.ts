import test from "node:test";
import assert from "node:assert/strict";
import type { WorkBoardSupply } from "../src/api.js";
import { consumptionRows, measuredSpeeds, rankConsumption, recordedOutputTokens } from "../src/workboard-insights.js";

function supply(overrides: Partial<WorkBoardSupply> = {}): WorkBoardSupply {
  return {
    engine: "agent2api", accountId: "a", accountName: "账号 A", provider: "provider-a", model: "model-a",
    enabled: true, blocked: false, state: "ok", requests: 1, errors: 0, successRate: 1,
    avgMs: 1000, avgTtftMs: 100, tokensPerSecond: null, outputTokens: null, lastUsedAt: null,
    ...overrides,
  };
}

test("model consumption merges every supply and preserves engine attribution", () => {
  const rows = consumptionRows([
    supply({ requests: 7, errors: 1, outputTokens: 70 }),
    supply({ engine: "magpie", accountId: "b", requests: 3, outputTokens: 30 }),
    supply({ accountId: "c", requests: 2, outputTokens: null }),
    supply({ accountId: "d", requests: 0, outputTokens: null }),
  ], "model");
  assert.deepEqual(rows, [{
    id: "model-a", name: "model-a", engines: ["agent2api", "magpie"],
    requests: 12, errors: 1, outputTokens: 100, missingTokenSupplies: 1, supplies: 4,
  }]);
});

test("account consumption merges models but never merges the same account id across engines", () => {
  const rows = consumptionRows([
    supply({ outputTokens: 20 }),
    supply({ model: "model-b", outputTokens: 30, errors: 1 }),
    supply({ engine: "magpie", outputTokens: 40 }),
  ], "account");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => [row.id, row.requests, row.outputTokens, row.supplies]), [
    ["agent2api:a", 2, 50, 2], ["magpie:a", 1, 40, 1],
  ]);
});

test("missing, invalid and negative output values remain unknown while reported zero stays zero", () => {
  for (const value of [null, Number.NaN, Infinity, -1]) {
    const rows = consumptionRows([supply({ outputTokens: value })], "model");
    assert.equal(rows[0].outputTokens, null);
    assert.equal(rows[0].missingTokenSupplies, 1);
    assert.equal(recordedOutputTokens([supply({ outputTokens: value })]), null);
  }
  assert.equal(consumptionRows([supply({ outputTokens: 0 })], "model")[0].outputTokens, 0);
  assert.equal(recordedOutputTokens([supply({ outputTokens: 0 })]), 0);
  assert.equal(recordedOutputTokens([]), null);
  assert.equal(recordedOutputTokens([
    supply({ outputTokens: 12 }), supply({ outputTokens: null }), supply({ outputTokens: 8 }),
  ]), 20);
});

test("ranking is deterministic, puts unknown output last and does not mutate its input", () => {
  const rows = consumptionRows([
    supply({ model: "unknown", requests: 100 }),
    supply({ model: "z", requests: 2, outputTokens: 10 }),
    supply({ model: "a", requests: 2, outputTokens: 10 }),
    supply({ model: "zero", requests: 1, outputTokens: 0 }),
  ], "model");
  const originalIds = rows.map((row) => row.id);
  assert.deepEqual(rankConsumption(rows, "outputTokens").map((row) => row.id), ["a", "z", "zero", "unknown"]);
  assert.equal(rankConsumption(rows, "requests")[0].id, "unknown");
  assert.deepEqual(rows.map((row) => row.id), originalIds);
});

test("speed rankings exclude absent and invalid measurements without excluding reported zero", () => {
  const supplies = [
    supply({ model: "missing", tokensPerSecond: null }),
    supply({ model: "nan", tokensPerSecond: Number.NaN }),
    supply({ model: "infinite", tokensPerSecond: Infinity }),
    supply({ model: "negative", tokensPerSecond: -1 }),
    supply({ model: "zero", tokensPerSecond: 0 }),
    supply({ model: "slow", tokensPerSecond: 10 }),
    supply({ model: "fast", tokensPerSecond: 20 }),
    supply({ model: "busy", tokensPerSecond: 20, requests: 2 }),
  ];
  assert.deepEqual(measuredSpeeds(supplies).map((row) => row.model), ["busy", "fast", "slow", "zero"]);
  assert.equal(supplies[0].model, "missing");
  assert.deepEqual(measuredSpeeds([]), []);
});
