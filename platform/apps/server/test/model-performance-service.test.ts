import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PlatformService } from "../src/service.js";
import { observedModelSpeed } from "../src/model-performance.js";
import type { RoutingObservationsSnapshot } from "../src/routing-observations.js";

const NOW = 1_800_000_000_000;
const readSpeed = (PlatformService.prototype as unknown as {
  modelSpeedObservations(now: number, windowMs?: number): RoutingObservationsSnapshot;
}).modelSpeedObservations;

function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "coding-hub-model-speed-"));
  const engineDir = join(dataDir, "engines", "agent2api");
  mkdirSync(engineDir, { recursive: true });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(engineDir, "agent2api.db");
  const service = { config: { dataDir }, modelSpeedCache: null } as unknown as PlatformService;
  return { dbPath, service };
}

function seed(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE requests (
      ts INTEGER NOT NULL, model TEXT NOT NULL, account_id TEXT NOT NULL,
      status INTEGER NOT NULL, duration_ms INTEGER, first_response_ms INTEGER,
      completion_tokens INTEGER NOT NULL, error TEXT, is_test INTEGER NOT NULL
    )`);
    const insert = db.prepare("INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < 5; i++) {
      insert.run(NOW - 1000, "glm-5.3", "a1", 200, 1100, 100, 100, null, 0);
      // Faster probes and requests outside the 24-hour window must not contribute.
      insert.run(NOW - 1000, "glm-5.3", "a1", 200, 101, 100, 100, null, 1);
      insert.run(NOW - 25 * 60 * 60 * 1000, "glm-5.3", "a1", 200, 101, 100, 100, null, 0);
    }
  } finally {
    db.close();
  }
}

test("modelSpeedObservations reads passive Agent2API evidence without modifying the database", (t) => {
  const { dbPath, service } = fixture(t);
  seed(dbPath);
  const before = readFileSync(dbPath);
  const snapshot = readSpeed.call(service, NOW);
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.rows.length, 1);
  assert.deepEqual(observedModelSpeed("glm-5.3", snapshot.rows, NOW), {
    tokensPerSecond: 100, avgFirstResponseMs: 100, speedSamples: 5,
  });
  assert.deepEqual(readFileSync(dbPath), before);
});

test("modelSpeedObservations shares a 30-second cache then refreshes", (t) => {
  const { dbPath, service } = fixture(t);
  seed(dbPath);
  const first = readSpeed.call(service, NOW);
  rmSync(dbPath);
  assert.equal(readSpeed.call(service, NOW + 29_999), first);
  const refreshed = readSpeed.call(service, NOW + 30_000);
  assert.notEqual(refreshed, first);
  assert.equal(refreshed.available, false);
  assert.deepEqual(refreshed.rows, []);
});

test("modelSpeedObservations keys the passive cache by its requested window", (t) => {
  const { dbPath, service } = fixture(t);
  seed(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE requests SET ts = ? WHERE is_test = 0 AND ts = ?").run(NOW - 2 * 60 * 60 * 1000, NOW - 1000);
  } finally {
    db.close();
  }
  const long = readSpeed.call(service, NOW);
  assert.equal(long.rows.length, 1);
  const short = readSpeed.call(service, NOW, 60 * 60 * 1000);
  assert.notEqual(short, long);
  assert.equal(short.available, true);
  assert.deepEqual(short.rows, []);
  assert.equal(readSpeed.call(service, NOW + 1, 60 * 60 * 1000), short);
  assert.equal(readSpeed.call(service, NOW + 1).rows.length, 1);
});

test("modelSpeedObservations does not reuse future-dated cache entries or invent missing evidence", (t) => {
  const { dbPath, service } = fixture(t);
  seed(dbPath);
  const first = readSpeed.call(service, NOW);
  const earlier = readSpeed.call(service, NOW - 1);
  assert.notEqual(earlier, first);
  rmSync(dbPath);
  const missing = readSpeed.call(service, NOW + 30_000);
  assert.equal(missing.available, false);
  assert.equal(observedModelSpeed("glm-5.3", missing.rows, NOW).tokensPerSecond, null);
});
