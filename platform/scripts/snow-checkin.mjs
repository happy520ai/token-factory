#!/usr/bin/env node
// Snow Router daily multi-account check-in. Credentials are read from Hub's encrypted SQLite store.
// node scripts/snow-checkin.mjs          # Check each account; claim only accounts not yet checked in
// node scripts/snow-checkin.mjs --status # Read status only

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acquireSnowCheckinLock, runSnowCheckinFromDatabase } from "../apps/server/src/snow-checkin-storage.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLATFORM_ROOT = resolve(HERE, "..");
const DATA_DIR = process.env.PLATFORM_DATA_DIR ? resolve(process.env.PLATFORM_DATA_DIR) : join(PLATFORM_ROOT, "data");
const DB_PATH = process.env.SNOW_CHECKIN_TEST_DB || join(DATA_DIR, "platform.db");
const MASTER_KEY_PATH = process.env.SNOW_CHECKIN_TEST_MASTER_KEY_PATH || join(DATA_DIR, "master.key");
const LOG_FILE = process.env.SNOW_CHECKIN_LOG || join(DATA_DIR, "logs", "snow-checkin.log");
const STATUS_ONLY = process.argv.includes("--status");
const REQUEST_INTERVAL_MS = Number(process.env.SNOW_CHECKIN_REQUEST_INTERVAL_MS ?? 1000);

function log(line) {
  try { mkdirSync(dirname(LOG_FILE), { recursive: true }); appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`, "utf8"); } catch { /* best effort */ }
}

function acquireLock() {
  mkdirSync(DATA_DIR, { recursive: true });
  return acquireSnowCheckinLock(DATA_DIR);
}

export async function main({ statusOnly = STATUS_ONLY } = {}) {
  if (!Number.isFinite(REQUEST_INTERVAL_MS) || REQUEST_INTERVAL_MS < 0) throw new Error("request interval must be non-negative");
  const release = acquireLock();
  try {
    const testConfig = process.env.SNOW_CHECKIN_TEST_CONFIG ? JSON.parse(process.env.SNOW_CHECKIN_TEST_CONFIG) : undefined;
    if (!testConfig && (!existsSync(MASTER_KEY_PATH) || !existsSync(DB_PATH))) {
      throw new Error("Coding Hub encrypted Snow account store is unavailable");
    }
    const result = await runSnowCheckinFromDatabase({
      dataDir: DATA_DIR,
      statusOnly,
      requestIntervalMs: REQUEST_INTERVAL_MS,
      configOverride: testConfig,
      persistStatuses: !testConfig,
      databasePath: DB_PATH,
      masterKeyPath: MASTER_KEY_PATH,
      baseUrlOverride: process.env.SNOW_CHECKIN_TEST_BASE_URL,
      onLog: (message) => {
        console.log(message);
        log(message);
      },
    });
    const summary = `SUMMARY total=${result.total} processed=${result.processed} ok=${result.processed - result.failed} failed=${result.failed} pending=${result.pending}`;
    console.log(summary);
    log(summary);
    return result.failed === 0 && result.processed === result.total ? 0 : 1;
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    const message = error instanceof SyntaxError ? "Encrypted Snow account data is invalid" : error.message;
    console.error(`Snow check-in failed: ${message}`);
    log(`FAIL ${message}`);
    process.exitCode = 1;
  });
}
