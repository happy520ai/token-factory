#!/usr/bin/env node
// Import a supplied JSONL into the existing pools without probing upstream.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const source = args.find((arg) => !arg.startsWith("--"));
const apply = args.includes("--apply");
const verifyOnly = args.includes("--verify-only");
const accountsPath = process.env.XINGCHI_ACCOUNTS || "D:/密钥/xingchi-pool/accounts.json";
const configHome = join(root, "data/engines/magpie/config");
const providersPath = join(configHome, "magpie/providers.json");
const binary = join(root, "engines/magpie/magpie-cli-windows-amd64.exe");
const reportPath = process.env.XINGCHI_IMPORT_REPORT || join(root, "data/logs/xingchi-jsonl-import-latest.json");

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON input; contents suppressed to protect credentials");
  }
}

function readJson(path) {
  return parseJson(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

function cli(command, input) {
  const result = spawnSync(binary, ["provider", "keys", "xingchi", ...command], {
    input, encoding: "utf8", windowsHide: true, timeout: 30_000,
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
  });
  // Never echo CLI output: it can contain complete API keys.
  assert.equal(result.status, 0, `Magpie CLI failed (exit ${result.status}, ${result.error?.code || "no error code"})`);
  return result.stdout;
}

function readKeys() {
  return new Set(cli([]).match(/sk-[A-Za-z0-9_-]+/g) || []);
}

function providerSettings(provider) {
  const { key, keys, ...settings } = provider;
  return settings;
}

function acquireLock() {
  const lockPath = `${accountsPath}.lock`;
  const fd = openSync(lockPath, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }));
  } finally {
    closeSync(fd);
  }
  return () => unlinkSync(lockPath);
}

function writeAccounts(config) {
  const temp = `${accountsPath}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, accountsPath);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function main() {
  assert.ok(source, "Usage: node import-xingchi-jsonl.mjs <source.jsonl> [--apply | --verify-only]");
  assert.ok(!(apply && verifyOnly), "Choose --apply or --verify-only, not both");
  const rows = readFileSync(resolve(source), "utf8").replace(/^\uFEFF/, "")
    .split(/\r?\n/).filter((line) => line.trim()).map(parseJson);
  assert.ok(rows.length > 0, "Source contains no records");
  const byEmail = new Map();
  const sourceKeys = new Set();
  for (const row of rows) {
    assert.ok(row && typeof row === "object" && !Array.isArray(row), "Invalid JSONL record");
    for (const field of ["email", "key", "refresh_token", "auth_token"]) {
      assert.ok(typeof row[field] === "string" && row[field].trim(), `Missing source field: ${field}`);
    }
    assert.match(row.key, /^sk-[A-Za-z0-9_-]+$/, "Invalid API key shape");
    const email = row.email.trim().toLowerCase();
    const previous = byEmail.get(email);
    assert.ok(!previous || (previous.key === row.key && previous.refresh_token === row.refresh_token), "Conflicting duplicate account");
    byEmail.set(email, row);
    sourceKeys.add(row.key);
  }

  let release;
  try {
    if (apply) release = acquireLock();
    const providersBefore = readJson(providersPath);
    const providerBefore = providersBefore.providers.find((provider) => provider.id === "xingchi");
    assert.ok(providerBefore, "Existing xingchi provider not found");
    const accountsBefore = readJson(accountsPath);
    assert.ok(Array.isArray(accountsBefore.accounts), "Invalid check-in accounts configuration");
    const keysBefore = readKeys();
    const labelsBefore = new Set(accountsBefore.accounts.map((account) => String(account.name || account.email || "").toLowerCase()));
    const tokensBefore = new Set(accountsBefore.accounts.map((account) => account.refresh_token));
    const missingKeys = [...sourceKeys].filter((key) => !keysBefore.has(key));
    const newAccounts = [...byEmail.entries()].filter(([email, row]) => !labelsBefore.has(email) && !tokensBefore.has(row.refresh_token));
    const summary = {
      mode: apply ? "apply" : verifyOnly ? "verify-only" : "dry-run",
      source_records: rows.length, source_unique_accounts: byEmail.size, source_unique_keys: sourceKeys.size,
      keys_before: keysBefore.size, keys_to_add: missingKeys.length,
      checkin_accounts_before: accountsBefore.accounts.length, checkin_accounts_to_add: newAccounts.length,
    };
    if (!apply && !verifyOnly) return summary;

    if (apply) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const providerBackup = `${providersPath}.bak-jsonl-${stamp}`;
      const accountsBackup = `${accountsPath}.bak-jsonl-${stamp}`;
      copyFileSync(providersPath, providerBackup);
      copyFileSync(accountsPath, accountsBackup);
      summary.backups = { providers: providerBackup, accounts: accountsBackup };
      if (missingKeys.length) cli(["add", "-"], `${missingKeys.join("\n")}\n`);
      if (newAccounts.length) {
        const importedAt = new Date().toISOString();
        const next = {
          ...accountsBefore,
          accounts: [...accountsBefore.accounts, ...newAccounts.map(([email, row]) => ({
            name: email, refresh_token: row.refresh_token, auth_token: row.auth_token,
            note: "user-jsonl-import-20261128", imported_at: importedAt,
          }))],
          updated_at: importedAt,
        };
        writeAccounts(next);
      }
    }

    const keysAfter = readKeys();
    const accountsAfter = readJson(accountsPath);
    const byNameAfter = new Map(accountsAfter.accounts.map((account) => [String(account.name || account.email || "").toLowerCase(), account]));
    const tokensAfter = new Set(accountsAfter.accounts.map((account) => account.refresh_token));
    const keysCovered = [...sourceKeys].filter((key) => keysAfter.has(key)).length;
    const accountsCovered = [...byEmail.entries()].filter(([email, row]) => byNameAfter.has(email) || tokensAfter.has(row.refresh_token)).length;
    const authTokensCovered = [...byEmail.entries()].filter(([email, row]) => byNameAfter.get(email)?.auth_token === row.auth_token).length;
    assert.equal(keysCovered, sourceKeys.size, "Source keys are not fully covered");
    assert.equal(accountsCovered, byEmail.size, "Source check-in accounts are not fully covered");
    assert.ok([...keysBefore].every((key) => keysAfter.has(key)), "An existing API key was lost");
    assert.ok(isDeepStrictEqual(accountsAfter.accounts.slice(0, accountsBefore.accounts.length), accountsBefore.accounts), "Existing check-in accounts changed");
    if (apply) {
      assert.equal(keysAfter.size, keysBefore.size + missingKeys.length, "Unexpected key count");
      assert.equal(accountsAfter.accounts.length, accountsBefore.accounts.length + newAccounts.length, "Unexpected account count");
      for (const [email, row] of newAccounts) {
        assert.ok(byNameAfter.get(email)?.refresh_token === row.refresh_token, "New refresh token mismatch");
        assert.ok(byNameAfter.get(email)?.auth_token === row.auth_token, "New auth token mismatch");
      }
      const providersAfter = readJson(providersPath);
      const providerAfter = providersAfter.providers.find((provider) => provider.id === "xingchi");
      assert.ok(isDeepStrictEqual(providerSettings(providerAfter), providerSettings(providerBefore)), "Xingchi provider settings changed");
      assert.ok(isDeepStrictEqual(providersAfter.providers.filter((p) => p.id !== "xingchi"), providersBefore.providers.filter((p) => p.id !== "xingchi")), "Other providers changed");
      assert.ok(isDeepStrictEqual({ ...accountsAfter, accounts: [], updated_at: null }, { ...accountsBefore, accounts: [], updated_at: null }), "Check-in global settings changed");
    }
    Object.assign(summary, {
      keys_after: keysAfter.size, checkin_accounts_after: accountsAfter.accounts.length,
      source_keys_covered: keysCovered, source_checkin_accounts_covered: accountsCovered,
      source_auth_tokens_covered: authTokensCovered, existing_keys_preserved: true,
      existing_checkin_accounts_preserved: true, upstream_requests: 0, verified: true,
    });
    if (apply) {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify({ timestamp: new Date().toISOString(), ...summary }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    }
    return summary;
  } finally {
    if (release) release();
  }
}

try {
  console.log(JSON.stringify(main(), null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }));
  process.exitCode = 1;
}
