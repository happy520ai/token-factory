import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { buildWorkBoardHistory } from "../src/workboard-history.js";

function fixtures() {
  const root = mkdtempSync(join(tmpdir(), "workboard-history-"));
  const engineDir = join(root, "engines", "agent2api");
  mkdirSync(engineDir, { recursive: true });
  const db = new DatabaseSync(join(engineDir, "agent2api.db"));
  db.exec(`CREATE TABLE requests (
    row_id INTEGER PRIMARY KEY, id TEXT, ts INTEGER, model TEXT, client_model TEXT, upstream_model TEXT,
    status INTEGER, error TEXT, is_test INTEGER, prompt_tokens INTEGER, cache_read_tokens INTEGER,
    completion_tokens INTEGER, total_tokens INTEGER
  );`);
  const insert = db.prepare("INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const midnight = new Date(2025, 2, 12, 0, 0, 0).getTime();
  insert.run(1, "today-measured", midnight + 3600_000, "model-a", "model-a", "model-a", 200, null, 0, 100, 25, 20, 120);
  insert.run(2, "today-no-usage", midnight + 7200_000, "model-a", "model-a", "model-a", 200, null, 0, 0, 0, 0, 0);
  insert.run(3, "today-error", midnight + 7200_000, "model-a", "model-a", "model-a", 500, "fail", 0, 0, 0, 0, 0);
  insert.run(4, "yesterday", midnight - 1000, "model-a", "model-a", "model-a", 200, null, 0, 5, 0, 1, 6);
  insert.run(5, "test-row", midnight + 3000, "model-a", "model-a", "model-a", 200, null, 1, 999, 0, 999, 1998);
  db.close();
  return { root, midnight };
}

test("history day buckets aggregate token breakdown, ignore probes and preserve missing usage", async () => {
  const { root, midnight } = fixtures();
  try {
    const from = "2025-03-12";
    const result = await buildWorkBoardHistory(root, {
      grain: "day", from, to: from, engine: "agent2api", model: null, now: midnight,
    });
    assert.equal(result.points.length, 1);
    assert.deepEqual(result.points[0], {
      bucket: from, requests: 3, successes: 2, errors: 1,
      inputTokens: 75, cacheReadTokens: 25, outputTokens: 20, totalTokens: 120,
      measuredUsageRequests: 1, missingUsageRequests: 2,
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("history emits zero-filled local hour buckets and ISO Monday week starts", async () => {
  const { root, midnight } = fixtures();
  try {
    const hours = await buildWorkBoardHistory(root, {
      grain: "hour", from: "2025-03-12", to: "2025-03-12", engine: "agent2api", model: null, now: midnight,
    });
    assert.equal(hours.points.length, 24);
    assert.equal(hours.points[1]?.requests, 1);
    assert.equal(hours.points[2]?.requests, 2);
    assert.equal(hours.points[0]?.bucket, "2025-03-12T00:00");

    const weeks = await buildWorkBoardHistory(root, {
      grain: "week", from: "2025-03-12", to: "2025-03-12", engine: "agent2api", model: null, now: midnight,
    });
    assert.equal(weeks.points[0]?.bucket, "2025-03-10");
    assert.equal(weeks.points[0]?.requests, 4);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Magpie daily usage backfills old history without inventing output tokens or double counting", async () => {
  const { root, midnight } = fixtures();
  try {
    const result = await buildWorkBoardHistory(root, {
      grain: "day", from: "2025-03-12", to: "2025-03-12", engine: "magpie", model: null, now: midnight,
    }, async () => [{ date: "2025-03-12", engine: "magpie", requests: 5, successes: 4, tokens: 800, cacheHitTokens: 200 }]);
    assert.deepEqual(result.points[0], {
      bucket: "2025-03-12", requests: 5, successes: 4, errors: 1,
      inputTokens: 600, cacheReadTokens: 200, outputTokens: null, totalTokens: 800,
      measuredUsageRequests: 5, missingUsageRequests: 0,
    });
    assert.ok(result.notes.some((note) => note.includes("拆分缺测")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("hourly history rejects multi-day queries and old gateway schemas remain measurable but token-missing", async () => {
  const { root, midnight } = fixtures();
  try {
    await assert.rejects(() => buildWorkBoardHistory(root, {
      grain: "hour", from: "2025-03-11", to: "2025-03-12", engine: "agent2api", model: null, now: midnight,
    }), /只能查询单个自然日/);
    const platform = new DatabaseSync(join(root, "platform.db"));
    platform.exec(`CREATE TABLE gateway_requests (id INTEGER PRIMARY KEY, ts INTEGER, engine TEXT, model TEXT, status INTEGER, ms INTEGER, stream INTEGER);
      INSERT INTO gateway_requests VALUES (1, ${midnight + 1000}, 'magpie', 'vendor/model', 200, 50, 1);`);
    platform.close();
    const result = await buildWorkBoardHistory(root, {
      grain: "day", from: "2025-03-12", to: "2025-03-12", engine: "magpie", model: null, now: midnight,
    });
    assert.equal(result.points[0]?.requests, 1);
    assert.equal(result.points[0]?.totalTokens, null);
    assert.equal(result.points[0]?.missingUsageRequests, 1);
    assert.ok(result.notes.some((note) => note.includes("缺测")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
