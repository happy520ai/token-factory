import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SecretBox } from "@coding-hub/core";
import { SnowCheckinManaged } from "../apps/server/src/snow-checkin-managed.ts";
import { readAccountsFromDatabase, writeAccountStatuses } from "./snow-checkin-storage.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(process.env.TEMP || process.env.TMP || ".", "snow-db-test-"));
  const dbPath = join(dir, "platform.db");
  const masterKey = "0123456789abcdef".repeat(4);
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = {
    kvGet(key) { return db.prepare("SELECT value FROM kv WHERE key=?").get(key)?.value ?? null; },
    kvSet(key, value) { db.prepare("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value); },
    kvDelete(key) { db.prepare("DELETE FROM kv WHERE key=?").run(key); },
  };
  return { dir, dbPath, masterKey, store, box: new SecretBox(masterKey), manager: new SnowCheckinManaged(store, new SecretBox(masterKey), join(dir, "snow-checkin.lock"), () => Date.UTC(2026, 11, 1, 0, 0)) };
}

test("multiple Snow website credentials are encrypted separately and hidden from account listing", (t) => {
  const f = fixture(t);
  f.manager.add({ userId: 105, label: "first", accessToken: "website-token-one", providerId: "custom-snow", engineAccountId: "engine-one" });
  f.manager.add({ userId: 106, label: "second", accessToken: "website-token-two", providerId: "custom-snow", engineAccountId: "engine-two" });
  const raw = f.store.kvGet("snow_checkin_accounts");
  assert.doesNotMatch(raw, /website-token-one|website-token-two/);
  assert.deepEqual(f.manager.credentials().map(({ userId, accessToken }) => ({ userId, accessToken })), [
    { userId: 105, accessToken: "website-token-one" },
    { userId: 106, accessToken: "website-token-two" },
  ]);
  assert.deepEqual(f.manager.list().map((row) => ({ userId: row.userId, hasAccessToken: row.hasAccessToken })), [
    { userId: 105, hasAccessToken: true },
    { userId: 106, hasAccessToken: true },
  ]);
});

test("duplicate identity is rejected without changing encrypted store", (t) => {
  const f = fixture(t);
  f.manager.add({ userId: 105, label: "first", accessToken: "website-token-one", providerId: "custom-snow", engineAccountId: "engine-one" });
  const before = f.store.kvGet("snow_checkin_accounts");
  assert.throws(() => f.manager.add({ userId: 105, label: "duplicate", accessToken: "replacement-token", providerId: "custom-snow", engineAccountId: "engine-two" }), /already managed/);
  assert.equal(f.store.kvGet("snow_checkin_accounts"), before);
});

test("legacy unlinked identity can link without rotating its saved token", (t) => {
  const f = fixture(t);
  f.manager.add({ userId: 105, label: "legacy", accessToken: "original-token", providerId: "unlinked", engineAccountId: "unlinked" });
  assert.throws(() => f.manager.add({ userId: 105, label: "legacy", accessToken: "different-token", providerId: "custom-snow", engineAccountId: "engine-one", allowExistingUnlinked: true }), /refusing to replace/);
  const linked = f.manager.add({ userId: 105, label: "legacy", accessToken: "original-token", providerId: "custom-snow", engineAccountId: "engine-one", allowExistingUnlinked: true });
  assert.equal(linked.engineAccountId, "engine-one");
  assert.equal(f.manager.credentials()[0].accessToken, "original-token");
});

test("legacy plaintext file is deleted only after encrypted SQLite verification", async (t) => {
  const f = fixture(t);
  const legacyPath = join(f.dir, "old-accounts.json");
  const legacyToken = "legacy-plaintext-token";
  writeFileSync(legacyPath, JSON.stringify({
    baseUrl: "https://snow-router.com", userId: 105, accessToken: legacyToken,
  }));
  const migrated = await f.manager.migrateLegacyFile(legacyPath, async (userId, token) => userId === 105 && token === legacyToken);
  assert.equal(migrated.migrated, 1);
  assert.equal(existsSync(legacyPath), false);
  assert.equal(readFileSync(migrated.backupPath, "utf8").includes(legacyToken), false);
  assert.equal(f.manager.credentials()[0].accessToken, legacyToken);
  assert.equal(f.manager.list()[0].providerId, "unlinked");
});

test("scheduled runner reads Hub ciphertext and writes only account status metadata", (t) => {
  const f = fixture(t);
  f.manager.add({ userId: 105, label: "first", accessToken: "website-token-one", providerId: "custom-snow", engineAccountId: "engine-one" });
  const legacy = f.store.kvGet("snow_checkin_accounts");
  assert.doesNotMatch(legacy, /website-token-one/);
  const keyPath = join(f.dir, "master.key");
  writeFileSync(keyPath, `${f.masterKey}\n`);
  const rows = readAccountsFromDatabase(f.dbPath, keyPath);
  assert.equal(rows.accounts[0].accessToken, "website-token-one");
  writeFileSync(join(f.dir, "master.key"), `${f.masterKey}\n`);
  writeAccountStatuses(f.dbPath, join(f.dir, "master.key"), [{ userId: 105, status: "checked_in", checkinDate: "2026-12-01", checkedAt: 1, lastError: null }]);
  assert.equal(f.manager.list()[0].checkedInToday, true);
  assert.equal(f.manager.list()[0].lastError, null);
});
