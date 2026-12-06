#!/usr/bin/env node
// Preview Magpie lane limits without changing providers or contacting upstream.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const keyID = (key) => createHash("sha256").update(key).digest("hex").slice(0, 10);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function limit(value, label, maximum = 1000) {
  check(Number.isInteger(value) && value >= 0 && value <= maximum, `Invalid ${label}`);
  return value;
}

function activeKeys(provider) {
  check(provider?.id === "xingchi", "Expected the xingchi provider");
  check(typeof provider.key === "string" && provider.key.trim(), "Xingchi has no primary key");
  check(provider.keys === undefined || Array.isArray(provider.keys), "Invalid provider key list");
  const keys = new Set([provider.key]);
  for (const entry of provider.keys || []) {
    const key = typeof entry === "string" ? entry : entry?.key;
    check(typeof key === "string" && key.trim(), "Invalid provider key entry");
    if (typeof entry !== "object" || !entry.off) keys.add(key);
  }
  return [...keys];
}

export function planXingchiScheduling(provider, rows, { accountLimit = 10 } = {}) {
  limit(accountLimit, "account limit", 10);
  check(accountLimit > 0, "Account limit must be positive; zero means unlimited in Magpie");
  check(Array.isArray(rows), "Expected account/key records");
  const keys = activeKeys(provider);
  const active = new Set(keys);
  const owners = new Map();
  for (const row of rows) {
    check(typeof row?.email === "string" && row.email.trim(), "Record is missing an account email");
    check(typeof row.key === "string" && row.key.trim(), "Record is missing an API key");
    const account = row.email.trim().toLowerCase();
    check(!owners.has(row.key) || owners.get(row.key) === account, "One key maps to conflicting accounts");
    owners.set(row.key, account);
  }
  const missing = keys.filter((key) => !owners.has(key)).length;
  const accounts = new Map();
  for (const key of keys) {
    if (!owners.has(key)) continue;
    const account = owners.get(key);
    if (!accounts.has(account)) accounts.set(account, []);
    accounts.get(account).push(key);
  }
  const summary = {
    active_keys: keys.length,
    mapped_keys: keys.length - missing,
    unmapped_keys: missing,
    mapped_accounts: accounts.size,
    accounts_with_multiple_keys: [...accounts.values()].filter((group) => group.length > 1).length,
    account_limit: accountLimit,
    unused_mapping_keys: [...owners.keys()].filter((key) => !active.has(key)).length,
  };
  // A partial mapping cannot establish an account-wide limit. Do not guess
  // that unknown keys each belong to a different account or emit a partial patch.
  if (missing) return { ready: false, reason: "Incomplete account/key mapping", summary, settings: null };

  const inherited = provider.maxConcurrency == null ? 0 : limit(provider.maxConcurrency, "provider concurrency");
  const current = provider.accountConcurrency ?? {};
  check(current && typeof current === "object" && !Array.isArray(current), "Invalid account concurrency settings");
  for (const [id, value] of Object.entries(current)) {
    check(/^[a-f0-9]{10}$/.test(id), "Invalid key limit reference");
    limit(value, "key concurrency");
  }
  const planned = { ...current };
  const fingerprints = new Map();
  let slots = 0;
  for (const group of accounts.values()) {
    // Zero disables a lane limit; it must never stand for a disabled key.
    check(group.length <= accountLimit, "An account has more active keys than its slot budget");
    const base = Math.floor(accountLimit / group.length);
    const remainder = accountLimit % group.length;
    for (let index = 0; index < group.length; index++) {
      const key = group[index];
      const id = keyID(key);
      check(!fingerprints.has(id) || fingerprints.get(id) === key, "Key fingerprint collision");
      fingerprints.set(id, key);
      const existing = Object.hasOwn(current, id) ? limit(current[id], "key concurrency") : inherited;
      const share = base + (index < remainder ? 1 : 0);
      planned[id] = existing > 0 ? Math.min(existing, share) : share;
      slots += planned[id];
    }
  }
  return {
    ready: true,
    summary: { ...summary, planned_slots: slots },
    settings: { accountConcurrency: planned },
  };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Could not read JSON input; contents suppressed to protect credentials");
  }
}

function main(args) {
  check(args.length >= 1 && args.length <= 2 && args.every((arg) => !arg.startsWith("--")),
    "Usage: node xingchi-scheduling.mjs <accounts.jsonl> [providers.json] (preview only)");
  let rows;
  try {
    rows = readFileSync(resolve(args[0]), "utf8").replace(/^\uFEFF/, "")
      .split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  } catch {
    throw new Error("Could not read account/key JSONL; contents suppressed to protect credentials");
  }
  const config = readJson(resolve(args[1] || resolve(root, "data/engines/magpie/config/magpie/providers.json")));
  check(Array.isArray(config?.providers), "Invalid providers configuration");
  const matches = config.providers.filter((provider) => provider.id === "xingchi");
  check(matches.length === 1, "Expected exactly one xingchi provider");
  const plan = planXingchiScheduling(matches[0], rows);
  console.log(JSON.stringify({ mode: "preview", upstream_requests: 0, ...plan }, null, 2));
  if (!plan.ready) process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  }
}
