import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendRotatingLog } from "../src/rotating-log.js";

test("rotating log batches appends and retains a bounded history", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-rotating-log-"));
  const file = join(dir, "engine.log");
  try {
    appendRotatingLog(file, "first\n", { maxBytes: 8, backups: 2 });
    appendRotatingLog(file, "second\n", { maxBytes: 8, backups: 2 });
    assert.equal(readFileSync(file, "utf8"), "second\n");
    assert.equal(readFileSync(`${file}.1`, "utf8"), "first\n");

    appendRotatingLog(file, "third\n", { maxBytes: 8, backups: 2 });
    appendRotatingLog(file, "fourth\n", { maxBytes: 8, backups: 2 });
    assert.equal(readFileSync(file, "utf8"), "fourth\n");
    assert.equal(readFileSync(`${file}.1`, "utf8"), "third\n");
    assert.equal(readFileSync(`${file}.2`, "utf8"), "second\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotating log creates parent directories and ignores empty chunks", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-rotating-log-empty-"));
  const file = join(dir, "nested", "engine.log");
  try {
    appendRotatingLog(file, "");
    appendRotatingLog(file, "hello\n");
    assert.equal(readFileSync(file, "utf8"), "hello\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
