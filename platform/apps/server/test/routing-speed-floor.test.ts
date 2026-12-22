import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readRoutingObservations, MIN_SPEED_COMPLETION_TOKENS } from "../src/routing-observations.js";
import { readMagpieObservations } from "../src/magpie-observations.js";

const NOW = 1_800_000_000_000;
const WINDOW = 60_000;

test("短 Agent2API 输出不进入 TPS，仍保留成功与首响应样本", async () => {
  const dir = await mkdtemp(join(tmpdir(), "routing-speed-floor-"));
  const path = join(dir, "agent2api.db");
  const db = new DatabaseSync(path);
  try {
    assert.equal(MIN_SPEED_COMPLETION_TOKENS, 64);
    db.exec("CREATE TABLE requests (account_id TEXT, model TEXT, status INTEGER, ts INTEGER, error TEXT, is_test INTEGER, duration_ms INTEGER, first_response_ms INTEGER, completion_tokens INTEGER, prompt_tokens INTEGER, cache_read_tokens INTEGER)");
    const insert = db.prepare("INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run("acct", "gpt-6.2-sol", 200, NOW - 2, null, 0, 1_000, 100, 18, 20, 0);
    insert.run("acct", "gpt-6.2-sol", 200, NOW - 1, null, 0, 1_000, 200, 128, 20, 0);
  } finally {
    db.close();
  }
  try {
    const snapshot = readRoutingObservations(path, WINDOW, NOW);
    const row = snapshot.rows[0];
    assert.equal(snapshot.available, true);
    assert.equal(row?.successes, 2);
    assert.equal(row?.firstResponseSamples, 2);
    assert.equal(row?.speedSamples, 1);
    assert.equal(row?.tokensPerSecond, 128 * 1000 / 800);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("短 Magpie 输出不进入 TPS，但长输出计入速度样本", async () => {
  const dir = await mkdtemp(join(tmpdir(), "routing-speed-floor-"));
  const path = join(dir, "usage.jsonl");
  try {
    await writeFile(path, [
      { t: new Date(NOW - 2).toISOString(), req: "gpt-6.2-sol", status: 200, ms: 1_000, ttft_ms: 100, out: 18 },
      { t: new Date(NOW - 1).toISOString(), req: "gpt-6.2-sol", status: 200, ms: 1_000, ttft_ms: 200, out: 128 },
    ].map((row) => JSON.stringify(row)).join("\n"));
    const snapshot = readMagpieObservations(path, WINDOW, NOW);
    const row = snapshot.rows[0];
    assert.equal(snapshot.available, true);
    assert.equal(row?.successes, 2);
    assert.equal(row?.firstResponseSamples, 2);
    assert.equal(row?.speedSamples, 1);
    assert.equal(row?.tokensPerSecond, 128 * 1000 / 800);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
