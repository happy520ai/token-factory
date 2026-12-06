import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { usageFromPayload } from "../dist/gateway-usage.js";
import { buildWorkBoardHistory } from "../dist/workboard-history.js";
import { parseWorkBoardHistoryQuery, parseWorkBoardQuery } from "../dist/workboard.js";

test("ANO Node-native workboard smoke: today window, usage/cache and local day bucket", async () => {
  assert.equal(parseWorkBoardQuery({ hours: "today" }).hours, "today");
  assert.deepEqual(usageFromPayload({ usage: {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40 },
  } }), { inputTokens: 60, cacheReadTokens: 40, outputTokens: 20, totalTokens: 120 });

  const now = new Date(2025, 2, 12, 12).getTime();
  const query = parseWorkBoardHistoryQuery({ grain: "day", from: "2025-03-12", to: "2025-03-12" }, now);
  const root = mkdtempSync(join(tmpdir(), "workboard-ano-"));
  const engineDir = join(root, "engines", "agent2api");
  mkdirSync(engineDir, { recursive: true });
  const db = new DatabaseSync(join(engineDir, "agent2api.db"));
  db.exec(`CREATE TABLE requests (
    row_id INTEGER PRIMARY KEY, ts INTEGER, status INTEGER, is_test INTEGER, error TEXT,
    prompt_tokens INTEGER, cache_read_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER
  )`);
  db.prepare("INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    1, now, 200, 0, null, 100, 40, 20, 120,
  );
  db.close();
  try {
    const history = await buildWorkBoardHistory(root, {
      ...query, engine: "agent2api", model: null, now,
    });
    assert.equal(history.points.length, 1);
    assert.equal(history.points[0].bucket, "2025-03-12");
    assert.equal(history.points[0].requests, 1);
    assert.equal(history.points[0].cacheReadTokens, 40);
    assert.equal(history.points[0].totalTokens, 120);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
