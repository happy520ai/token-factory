import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts/import-xingchi-jsonl.mjs");
const source = process.env.XINGCHI_IMPORT_SOURCE || join(homedir(), "Desktop/星驰账号.jsonl");
const reportPath = process.env.XINGCHI_IMPORT_REPORT || join(root, "data/logs/xingchi-jsonl-import-latest.json");
const providersPath = join(root, "data/engines/magpie/config/magpie/providers.json");
const accountsPath = process.env.XINGCHI_ACCOUNTS || "D:/密钥/xingchi-pool/accounts.json";
const localAvailable = existsSync(source) && existsSync(reportPath);
const localOptions = { skip: !localAvailable };
const readJson = (path) => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
const keySet = (provider) => new Set([provider.key, ...(provider.keys || []).map((entry) => typeof entry === "string" ? entry : entry.key)].filter(Boolean));

function run(args) {
  return spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60_000, windowsHide: true });
}

function settings(provider) {
  const { key, keys, ...rest } = provider;
  return rest;
}

test("import script passes syntax validation", () => {
  const result = run(["--check", script]);
  assert.equal(result.status, 0, "Syntax check failed");
});

test("missing source fails closed without credential output", () => {
  const result = run([script]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage:/);
  assert.doesNotMatch(result.stdout + result.stderr, /sk-[A-Za-z0-9_-]{10,}/);
});

test("all supplied credentials are present and a repeat import is a no-op", localOptions, () => {
  const providerBytes = readFileSync(providersPath);
  const accountBytes = readFileSync(accountsPath);
  const result = run([script, source, "--verify-only"]);
  assert.equal(result.status, 0, "Read-only verification failed; credential output suppressed");
  const summary = JSON.parse(result.stdout);
  const report = readJson(reportPath);
  assert.equal(summary.source_records, report.source_records);
  assert.equal(summary.keys_to_add, 0);
  assert.equal(summary.checkin_accounts_to_add, 0);
  assert.equal(summary.source_keys_covered, summary.source_unique_keys);
  assert.equal(summary.source_checkin_accounts_covered, summary.source_unique_accounts);
  assert.equal(summary.source_auth_tokens_covered, summary.source_unique_accounts);
  assert.equal(summary.upstream_requests, 0);
  assert.equal(summary.verified, true);
  assert.ok(providerBytes.equals(readFileSync(providersPath)), "Read-only verification changed provider data");
  assert.ok(accountBytes.equals(readFileSync(accountsPath)), "Read-only verification changed check-in data");

  const rows = readFileSync(source, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  const accounts = readJson(accountsPath).accounts;
  const byName = new Map(accounts.map((account) => [account.name.toLowerCase(), account]));
  const keys = keySet(readJson(providersPath).providers.find((provider) => provider.id === "xingchi"));
  for (const row of rows) {
    const account = byName.get(row.email.toLowerCase());
    assert.ok(keys.has(row.key), "A supplied API key is missing");
    assert.ok(account?.refresh_token === row.refresh_token, "A supplied refresh token is missing");
    assert.ok(account?.auth_token === row.auth_token, "A supplied auth token is missing");
    assert.ok(!result.stdout.includes(row.key) && !result.stdout.includes(row.refresh_token) && !result.stdout.includes(row.auth_token), "Verifier exposed a secret");
  }
});

test("backup comparison preserves old accounts, keys and provider settings", localOptions, () => {
  const report = readJson(reportPath);
  const beforeProviders = readJson(report.backups.providers);
  const afterProviders = readJson(providersPath);
  const beforeProvider = beforeProviders.providers.find((provider) => provider.id === "xingchi");
  const afterProvider = afterProviders.providers.find((provider) => provider.id === "xingchi");
  const beforeAccounts = readJson(report.backups.accounts);
  const afterAccounts = readJson(accountsPath);
  const beforeKeys = keySet(beforeProvider);
  const afterKeys = keySet(afterProvider);
  assert.equal(beforeKeys.size, report.keys_before);
  assert.equal(afterKeys.size, report.keys_after);
  assert.ok([...beforeKeys].every((key) => afterKeys.has(key)), "An old API key was lost");
  assert.ok(isDeepStrictEqual(settings(beforeProvider), settings(afterProvider)), "Xingchi settings changed");
  assert.ok(isDeepStrictEqual(beforeProviders.providers.filter((provider) => provider.id !== "xingchi"), afterProviders.providers.filter((provider) => provider.id !== "xingchi")), "Another provider changed");
  assert.equal(beforeAccounts.accounts.length, report.checkin_accounts_before);
  assert.equal(afterAccounts.accounts.length, report.checkin_accounts_after);
  assert.ok(isDeepStrictEqual(beforeAccounts.accounts, afterAccounts.accounts.slice(0, beforeAccounts.accounts.length)), "An old check-in account changed");
  assert.ok(isDeepStrictEqual({ ...beforeAccounts, accounts: [], updated_at: null }, { ...afterAccounts, accounts: [], updated_at: null }), "Check-in global settings changed");
});
