import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAGPIE_OBSERVATION_ACCOUNT, readMagpieObservations } from "../src/magpie-observations.js";
import { observedModelSpeed, observedPromptCache } from "../src/model-performance.js";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

function line(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    t: new Date(NOW - HOUR).toISOString(), req: "xingchi/gpt-6.1-sol", served: "gpt-6.1-sol",
    in: 1000, out: 200, cache_read: 50_000, cache_write: 0, ms: 3000, ttft_ms: 1000, status: 200,
    ...overrides,
  });
}

function withFile(lines: string[], run: (path: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "magpie-observations-"));
  const path = join(directory, "usage.jsonl");
  try {
    writeFileSync(path, lines.join("\n") + "\n");
    run(path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("magpie observations: per requested model, speed excludes first token, cache counts cached prefix", () => {
  withFile([
    ...Array.from({ length: 6 }, () => line()),
    line({ status: 502 }), line({ status: 499 }), line({ status: 401 }),
    line({ req: "stepfun-cn/step-5", in: 9000, cache_read: 0, out: 100, ms: 2100, ttft_ms: 100 }),
    "{not json", line({ t: new Date(NOW + HOUR).toISOString() }), line({ t: new Date(NOW - 25 * HOUR).toISOString() }),
  ], (path) => {
    const before = readFileSync(path, "utf8");
    const snapshot = readMagpieObservations(path, 24 * HOUR, NOW);
    assert.equal(readFileSync(path, "utf8"), before, "reader must not modify the log");
    assert.equal(snapshot.available, true);
    const sol = snapshot.rows.find((row) => row.model === "xingchi/gpt-6.1-sol")!;
    assert.equal(sol.accountId, MAGPIE_OBSERVATION_ACCOUNT);
    assert.equal(sol.requests, 9);
    assert.equal(sol.successes, 6);
    // 499 is a client cancel: neither success nor error.
    assert.equal(sol.errors, 2);
    assert.equal(sol.credentialErrors, 1);
    assert.equal(sol.capacityErrors, 1);
    assert.equal(sol.availabilityErrors, 2);
    assert.equal(sol.speedSamples, 6);
    assert.equal(sol.tokensPerSecond, 100);
    assert.equal(sol.avgFirstResponseMs, 1000);
    assert.equal(sol.longPromptSamples, 6);
    assert.equal(sol.cachedPromptSamples, 6);
    const step = snapshot.rows.find((row) => row.model === "stepfun-cn/step-5")!;
    assert.equal(step.longPromptSamples, 1);
    assert.equal(step.cachedPromptSamples, 0);
  });
});

test("magpie observations: availability failures exclude client-shaped errors and cancellations", () => {
  withFile([
    line({ status: 400 }), line({ status: 413 }), line({ status: 499 }),
    line({ status: 404 }), line({ status: 408 }), line({ status: 500 }), line({ status: 504 }),
  ], (path) => {
    const row = readMagpieObservations(path, 24 * HOUR, NOW).rows[0];
    assert.equal(row?.errors, 6);
    assert.equal(row?.availabilityErrors, 4);
  });
});

test("magpie observations: missing file and bad window degrade, never throw", () => {
  assert.equal(readMagpieObservations(join(tmpdir(), "definitely-missing-usage.jsonl"), HOUR, NOW).available, false);
  withFile([line()], (path) => {
    assert.equal(readMagpieObservations(path, 0, NOW).available, false);
    assert.equal(readMagpieObservations(path, Number.NaN, NOW).available, false);
  });
});

test("magpie observations feed the shared speed and cache evaluators", () => {
  withFile(Array.from({ length: 10 }, () => line()), (path) => {
    const rows = readMagpieObservations(path, 24 * HOUR, NOW).rows;
    assert.equal(observedModelSpeed("xingchi/gpt-6.1-sol", rows, NOW).tokensPerSecond, 100);
    assert.equal(observedPromptCache("xingchi/gpt-6.1-sol", rows, NOW), true);
    // Bare release name is a different key: Magpie rows describe Magpie ids only.
    assert.equal(observedPromptCache("gpt-6.1-sol", rows, NOW), null);
  });
});
