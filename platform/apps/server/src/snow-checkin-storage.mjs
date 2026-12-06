import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";

// These keys and the raw v1 SecretBox envelopes are shared with SnowCheckinManaged.
export const SNOW_ACCOUNT_KEY = "snow_checkin_accounts";
export const SNOW_STATUS_KEY = "snow_checkin_status";
export const SNOW_LEGACY_ACCOUNT_KEYS = ["secret:snow_checkin_accounts", "secret:snow_checkin_accounts_legacy_v0", "snow_checkin_accounts_encrypted_v1"];

function assertMasterKey(masterKeyHex) {
  if (!/^[a-f0-9]{64}$/i.test(masterKeyHex)) throw new Error("Coding Hub master key is invalid");
}

export function decryptEnvelope(envelope, masterKeyHex) {
  assertMasterKey(masterKeyHex);
  const [version, iv, tag, ciphertext] = String(envelope).split(":");
  if (version !== "v1" || !iv || !tag || !ciphertext) throw new Error("Invalid Snow credential envelope");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(masterKeyHex, "hex"), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

function encryptEnvelope(plainText, masterKeyHex) {
  assertMasterKey(masterKeyHex);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(masterKeyHex, "hex"), iv);
  const ciphertext = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(":");
}

function readKv(db, key) {
  return db.prepare("SELECT value FROM kv WHERE key = ?").get(key)?.value ?? null;
}

function openDatabase(databasePath, readOnly = false) {
  const db = readOnly ? new DatabaseSync(databasePath, { readOnly: true }) : new DatabaseSync(databasePath);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

export function acquireSnowAccountMutationLock(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = join(dataDir, "snow-checkin.lock");
  const guardPath = `${lockPath}.guard`;
  let guard;
  try { guard = openSync(guardPath, "wx", 0o600); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("Snow check-in lock maintenance is in progress");
    throw error;
  }
  if (existsSync(lockPath)) {
    closeSync(guard);
    unlinkSync(guardPath);
    throw new Error("Snow check-in is running; account store was not changed");
  }
  return () => {
    try { closeSync(guard); } finally { try { unlinkSync(guardPath); } catch { /* already removed */ } }
  };
}

export function acquireSnowCheckinLock(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = join(dataDir, "snow-checkin.lock");
  const guardPath = `${lockPath}.guard`;
  let guard;
  try { guard = openSync(guardPath, "wx", 0o600); }
  catch (error) { if (error.code === "EEXIST") throw new Error("Snow check-in lock maintenance is in progress"); throw error; }
  const owner = { pid: process.pid, token: randomUUID() };
  try {
    if (existsSync(lockPath)) {
      let previous;
      try { previous = JSON.parse(readFileSync(lockPath, "utf8")); }
      catch { throw new Error("Snow check-in lock is invalid; inspect it manually"); }
      try { process.kill(previous.pid, 0); throw new Error("A Snow check-in task is already running"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
      unlinkSync(lockPath);
    }
    const fd = openSync(lockPath, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(owner)); }
    catch (error) { closeSync(fd); unlinkSync(lockPath); throw error; }
    closeSync(fd);
  } finally {
    closeSync(guard);
    unlinkSync(guardPath);
  }
  return () => {
    try {
      const current = JSON.parse(readFileSync(lockPath, "utf8"));
      if (current.token === owner.token) unlinkSync(lockPath);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  };
}

function decodeAccountRows(raw, masterKeyHex) {
  if (typeof raw !== "string" || !raw) throw new Error("No encrypted Snow accounts configured in Coding Hub");
  let rows;
  try { rows = JSON.parse(decryptEnvelope(raw, masterKeyHex)); }
  catch { throw new Error("Snow account database could not decrypt the credential list"); }
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 50) throw new Error("Encrypted Snow account list is malformed");
  const seen = new Set();
  const accounts = rows.map((row) => {
    if (!row || typeof row !== "object" || !Number.isSafeInteger(row.userId) || row.userId <= 0 ||
        typeof row.label !== "string" || typeof row.envelope !== "string" || typeof row.providerId !== "string" ||
        typeof row.engineAccountId !== "string") throw new Error("Encrypted Snow account list is malformed");
    if (seen.has(row.userId)) throw new Error("Encrypted Snow account IDs are duplicated");
    seen.add(row.userId);
    let accessToken;
    try { accessToken = decryptEnvelope(row.envelope, masterKeyHex); }
    catch { throw new Error("Snow website credential could not be decrypted"); }
    if (!accessToken) throw new Error("Snow website credential is empty");
    return { userId: row.userId, label: row.label, providerId: row.providerId, engineAccountId: row.engineAccountId, accessToken };
  });
  return accounts;
}

export function readAccountsFromDatabase(databasePath, masterKeyPath) {
  const masterKeyHex = readFileSync(masterKeyPath, "utf8").trim();
  assertMasterKey(masterKeyHex);
  const db = openDatabase(databasePath, true);
  let raw;
  try { raw = readKv(db, SNOW_ACCOUNT_KEY); }
  finally { db.close(); }
  return { baseUrl: "https://snow-router.com", accounts: decodeAccountRows(raw, masterKeyHex) };
}

export function writeAccountStatuses(databasePath, masterKeyPath, updates, { persist = true } = {}) {
  if (!persist) return;
  const masterKeyHex = readFileSync(masterKeyPath, "utf8").trim();
  assertMasterKey(masterKeyHex);
  const db = openDatabase(databasePath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const raw = readKv(db, SNOW_STATUS_KEY);
    let current = [];
    if (raw !== null) {
      try { current = JSON.parse(decryptEnvelope(raw, masterKeyHex)); }
      catch { throw new Error("Snow check-in status database could not be decrypted"); }
      if (!Array.isArray(current)) throw new Error("Snow check-in status database is malformed");
    }
    const byId = new Map(current.map((row) => [row.userId, row]));
    for (const row of updates) {
      if (!Number.isSafeInteger(row.userId) || row.userId <= 0 ||
          !["pending", "checked_in", "claimed", "error"].includes(row.status) ||
          typeof row.checkinDate !== "string" || typeof row.checkedAt !== "number" ||
          (row.lastError !== null && typeof row.lastError !== "string")) throw new Error("Snow check-in status update is malformed");
      byId.set(row.userId, row);
    }
    const next = [...byId.values()];
    db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(SNOW_STATUS_KEY, encryptEnvelope(JSON.stringify(next), masterKeyHex));
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no open transaction */ }
    throw error;
  } finally { db.close(); }
}

function shanghaiDate(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

async function fetchCheckin(config, account, method, month, fetchImpl, requestIntervalMs) {
  if (requestIntervalMs > 0) await new Promise((resolve) => setTimeout(resolve, requestIntervalMs));
  const url = new URL("/api/user/checkin", config.baseUrl);
  if (month) url.searchParams.set("month", month);
  const headers = { Authorization: `Bearer ${account.accessToken}`, "New-Api-User": String(account.userId), Accept: "application/json" };
  let response;
  try { response = await fetchImpl(url, { method, headers, signal: AbortSignal.timeout(30_000), redirect: "error" }); }
  catch { throw new Error("Snow API network error or timeout"); }
  let body = null;
  try { body = await response.json(); } catch { /* never log or persist upstream bodies */ }
  if (response.status === 429) {
    const error = new Error("Snow API rate-limited (HTTP 429); stopped without retry");
    error.rateLimited = true;
    throw error;
  }
  return { response, body };
}

function isCheckedIn(data, today) {
  if (data?.stats?.checked_in_today === true) return true;
  if (data?.stats?.checked_in_today === false) return false;
  return Array.isArray(data?.stats?.records) && data.stats.records.some((row) => row?.checkin_date === today);
}

export async function runSnowCheckinFromDatabase({
  dataDir, statusOnly = false, onStatus, onLog, fetchImpl = fetch,
  now = () => new Date(), requestIntervalMs = 1000, configOverride, persistStatuses = true,
  databasePath: suppliedDatabasePath, masterKeyPath: suppliedMasterKeyPath, baseUrlOverride,
} = {}) {
  if (!Number.isFinite(requestIntervalMs) || requestIntervalMs < 0) throw new Error("Snow request interval must be non-negative");
  const databasePath = suppliedDatabasePath ?? join(dataDir, "platform.db");
  const masterKeyPath = suppliedMasterKeyPath ?? join(dataDir, "master.key");
  const config = configOverride ?? readAccountsFromDatabase(databasePath, masterKeyPath);
  if (baseUrlOverride) {
    const testUrl = new URL(baseUrlOverride);
    if (testUrl.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(testUrl.hostname)) {
      throw new Error("Snow test URL override must target loopback HTTP");
    }
    config.baseUrl = testUrl.origin;
  }
  if (!Array.isArray(config.accounts) || !config.accounts.length || config.accounts.length > 50) throw new Error("Snow account list is empty or invalid");
  const seen = new Set();
  for (const account of config.accounts) {
    if (!Number.isSafeInteger(account.userId) || account.userId <= 0 || typeof account.accessToken !== "string" || !account.accessToken) {
      throw new Error("Snow account identity or credential is invalid");
    }
    if (seen.has(account.userId)) throw new Error("Snow account IDs are duplicated");
    seen.add(account.userId);
  }
  const today = shanghaiDate(now());
  const month = today.slice(0, 7);
  let failed = 0;
  let processed = 0;
  for (const [index, account] of config.accounts.entries()) {
    let record;
    try {
      const status = async () => {
        const result = await fetchCheckin(config, account, "GET", month, fetchImpl, requestIntervalMs);
        if (!result.response.ok || result.body?.success !== true || result.body?.data?.enabled !== true) {
          throw new Error(`status query failed (HTTP ${result.response.status})`);
        }
        return isCheckedIn(result.body.data, today);
      };
      if (await status()) {
        record = { userId: account.userId, status: "checked_in", checkinDate: today, checkedAt: Date.now(), lastError: null };
      } else if (statusOnly) {
        record = { userId: account.userId, status: "pending", checkinDate: today, checkedAt: Date.now(), lastError: null };
      } else {
        const claim = await fetchCheckin(config, account, "POST", "", fetchImpl, requestIntervalMs);
        if (claim.response.status !== 409 && (!claim.response.ok || claim.body?.success !== true)) throw new Error(`check-in failed (HTTP ${claim.response.status})`);
        let confirmed = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
          if (await status()) { confirmed = true; break; }
        }
        if (!confirmed) throw new Error("claim was not confirmed by status query");
        record = { userId: account.userId, status: claim.response.status === 409 ? "checked_in" : "claimed", checkinDate: today, checkedAt: Date.now(), lastError: null };
      }
    } catch (error) {
      const lastError = error instanceof Error ? error.message : "request failed";
      record = { userId: account.userId, status: "error", checkinDate: today, checkedAt: Date.now(), lastError };
      failed += 1;
    }
    processed += 1;
    writeAccountStatuses(databasePath, masterKeyPath, [record], { persist: persistStatuses });
    onStatus?.(record);
    const label = String(account.label || `Snow account ${index + 1}`).replace(/[\r\n\t]/g, " ").slice(0, 48);
    const kind = record.status === "checked_in" ? "already checked in; skipped" : record.status === "claimed" ? "claim submitted and verified" : record.status === "pending" ? "not checked in (status only)" : `failed (${record.lastError})`;
    onLog?.(`${record.status === "error" ? "FAIL" : "OK"} account=${index + 1} ${label}: ${kind}`);
    if (record.status === "error" && /rate-limited/i.test(record.lastError ?? "")) break;
  }
  return { total: config.accounts.length, processed, failed, pending: config.accounts.length - processed };
}
