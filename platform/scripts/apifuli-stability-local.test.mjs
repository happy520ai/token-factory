import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runLocalHttpStability } from "./apifuli-stability-local.mjs";

test("two-round local smoke run recovers a lost registration response", async (t) => {
  const outputDir = mkdtempSync(join(tmpdir(), "apifuli-stability-smoke-"));
  t.after(() => rmSync(outputDir, { recursive: true, force: true }));
  const { summary, records } = await runLocalHttpStability({ count: 2, concurrency: 1, outputDir });

  assert.equal(summary.passed, true, JSON.stringify(summary, null, 2));
  assert.equal(summary.succeeded, 2);
  assert.equal(summary.stats.accountCreates, 2);
  assert.equal(summary.stats.keyCreates, 2);
  assert.equal(summary.stats.loginAttempts, 1);
  assert.equal(records.length, 2);
  assert.equal(new Set(records.map((record) => record.keyId)).size, 2);
  assert.ok(summary.retries.lostRegisterResponse >= 1);
});

test("100 real local HTTP rounds survive injected failures without duplicate accounts or keys", async (t) => {
  const outputDir = mkdtempSync(join(tmpdir(), "apifuli-stability-http-"));
  t.after(() => rmSync(outputDir, { recursive: true, force: true }));
  const { summary, results, records } = await runLocalHttpStability({ count: 100, concurrency: 8, outputDir });

  assert.equal(summary.passed, true, JSON.stringify(summary, null, 2));
  assert.equal(summary.succeeded, 100);
  assert.equal(summary.externalAccountsCreated, 0);
  assert.equal(summary.externalKeysCreated, 0);
  assert.equal(records.length, 100);
  assert.equal(new Set(records.map((record) => record.keyId)).size, 100);
  assert.equal(summary.stats.accountCreates, 100);
  assert.equal(summary.stats.keyCreates, 100);
  assert.equal(summary.stats.loginAttempts, 1);
  assert.ok(summary.stats.maxActiveRequests > 1 && summary.stats.maxActiveRequests <= 8);
  assert.ok(summary.retries.account429 >= 1);
  assert.ok(summary.retries.lostRegisterResponse >= 1);
  assert.ok(summary.retries.lostKeyResponse >= 1);
  assert.ok(summary.retries.verify503 >= 1);
  assert.ok(summary.retries.lostPersistAck >= 1);
  assert.ok(summary.retries.verifyTimeout >= 1);

  for (const result of results) {
    const record = records.find((entry) => entry.roundId === result.roundId);
    assert.equal(record.accountId, result.accountId);
    assert.equal(record.keyId, result.keyId);
  }
});
