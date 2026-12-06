import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { planXingchiScheduling } from "./xingchi-scheduling.mjs";

const script = fileURLToPath(new URL("./xingchi-scheduling.mjs", import.meta.url));
const keyID = (key) => createHash("sha256").update(key).digest("hex").slice(0, 10);
const rows = [
  { email: "a@example.test", key: "sk-test-primary-credential" },
  { email: "a@example.test", key: "sk-test-second-credential" },
  { email: "b@example.test", key: "sk-test-third-credential" },
];

function provider(overrides = {}) {
  return {
    id: "xingchi", key: rows[0].key,
    keys: [{ key: rows[1].key }, { key: rows[2].key }],
    routing: "rotate", http1: true, limitRestOff: true,
    ...overrides,
  };
}

function slots(plan) {
  return rows.map((row) => plan.settings.accountConcurrency[keyID(row.key)]);
}

function run(args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10_000, windowsHide: true });
}

function fixture(t, records = rows, config = { providers: [provider()] }) {
  const dir = mkdtempSync(join(tmpdir(), "xingchi-scheduling-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "accounts.jsonl");
  const providers = join(dir, "providers.json");
  writeFileSync(source, records.map((row) => JSON.stringify(row)).join("\n"));
  writeFileSync(providers, JSON.stringify(config));
  return { source, providers };
}

test("incomplete mapping fails closed without a partial patch", () => {
  const plan = planXingchiScheduling(provider(), rows.slice(0, 2));
  assert.equal(plan.ready, false);
  assert.equal(plan.reason, "Incomplete account/key mapping");
  assert.equal(plan.summary.active_keys, 3);
  assert.equal(plan.summary.mapped_keys, 2);
  assert.equal(plan.summary.unmapped_keys, 1);
  assert.equal(plan.settings, null);
});

test("primary key counts even when it is not in keys[]", () => {
  const plan = planXingchiScheduling(provider(), rows.slice(1));
  assert.equal(plan.ready, false);
  assert.equal(plan.summary.active_keys, 3);
  assert.equal(plan.summary.unmapped_keys, 1);
});

test("multiple keys of one account share ten slots, not ten slots each", () => {
  const plan = planXingchiScheduling(provider(), rows);
  assert.equal(plan.ready, true);
  assert.deepEqual(slots(plan), [5, 5, 10]);
  assert.equal(plan.summary.planned_slots, 20);
  assert.equal(plan.summary.mapped_accounts, 2);
  assert.equal(plan.summary.accounts_with_multiple_keys, 1);
});

test("an odd account budget is allocated deterministically", () => {
  const plan = planXingchiScheduling(provider(), rows.map((row) => ({ ...row, email: "one@example.test" })));
  assert.deepEqual(slots(plan), [4, 3, 3]);
  assert.equal(plan.summary.planned_slots, 10);
});

test("duplicate keys and case-insensitive account rows count only once", () => {
  const config = provider({ keys: [...provider().keys, { key: rows[0].key }] });
  const plan = planXingchiScheduling(config, [...rows, { ...rows[0], email: " A@EXAMPLE.TEST " }]);
  assert.equal(plan.summary.active_keys, 3);
  assert.equal(plan.summary.mapped_accounts, 2);
  assert.deepEqual(slots(plan), [5, 5, 10]);
});

test("disabled keys need no mapping and consume no account slots", () => {
  const config = provider({ keys: [{ key: rows[1].key }, { key: rows[2].key, off: true }] });
  const plan = planXingchiScheduling(config, rows.slice(0, 2));
  assert.equal(plan.ready, true);
  assert.equal(plan.summary.active_keys, 2);
  assert.equal(plan.settings.accountConcurrency[keyID(rows[2].key)], undefined);
});

test("conflicting ownership is rejected even if coverage is incomplete", () => {
  assert.throws(() => planXingchiScheduling(provider(), [
    rows[0], { ...rows[0], email: "other@example.test" },
  ]), /conflicting accounts/);
});

test("stricter explicit and inherited caps remain stricter", () => {
  const explicit = planXingchiScheduling(provider({ accountConcurrency: { [keyID(rows[0].key)]: 2 } }), rows);
  assert.deepEqual(slots(explicit), [2, 5, 10]);
  const inherited = planXingchiScheduling(provider({ maxConcurrency: 2 }), rows);
  assert.deepEqual(slots(inherited), [2, 2, 2]);
});

test("zero is treated as unlimited, never as a disabled key", () => {
  const plan = planXingchiScheduling(provider({
    maxConcurrency: 0, accountConcurrency: { [keyID(rows[0].key)]: 0 },
  }), rows);
  assert.deepEqual(slots(plan), [5, 5, 10]);
  assert.ok(Object.values(plan.settings.accountConcurrency).every((n) => n > 0));
});

test("more active keys than the account budget fails instead of using zero", () => {
  const records = Array.from({ length: 11 }, (_, n) => ({ email: "one@example.test", key: `test-key-${n}` }));
  const config = provider({ key: records[0].key, keys: records.slice(1).map(({ key }) => ({ key })) });
  assert.throws(() => planXingchiScheduling(config, records), /more active keys/);
});

test("custom account limits may be lower but never above ten", () => {
  assert.deepEqual(slots(planXingchiScheduling(provider(), rows, { accountLimit: 4 })), [2, 2, 4]);
  for (const accountLimit of [0, -1, 1.5, 11, "10", NaN]) {
    assert.throws(() => planXingchiScheduling(provider(), rows, { accountLimit }));
  }
});

test("the input provider, other settings and account records are not mutated", () => {
  const config = provider({ accountConcurrency: { abcdef0123: 1 }, queueWait: 20 });
  const before = JSON.stringify({ config, rows });
  const plan = planXingchiScheduling(config, rows);
  assert.equal(JSON.stringify({ config, rows }), before);
  assert.deepEqual(Object.keys(plan.settings), ["accountConcurrency"]);
  assert.equal(plan.settings.accountConcurrency.abcdef0123, 1);
});

test("unrelated mapping keys are counted without becoming provider keys", () => {
  const plan = planXingchiScheduling(provider(), [...rows, { email: "extra@example.test", key: "unused-key" }]);
  assert.equal(plan.summary.unused_mapping_keys, 1);
  assert.equal(plan.summary.active_keys, 3);
  assert.equal(plan.settings.accountConcurrency[keyID("unused-key")], undefined);
});

test("invalid provider and limit shapes fail closed", () => {
  for (const config of [
    provider({ id: "other" }), provider({ key: "" }), provider({ keys: {} }),
    provider({ keys: [null] }), provider({ maxConcurrency: -1 }),
    provider({ accountConcurrency: [] }), provider({ accountConcurrency: { secret: 1 } }),
    provider({ accountConcurrency: { abcdef0123: -1 } }),
  ]) assert.throws(() => planXingchiScheduling(config, rows));
  assert.throws(() => planXingchiScheduling(provider(), [{ key: rows[0].key }]));
});

test("CLI preview is read-only and discloses no keys, emails or tokens", (t) => {
  const records = rows.map((row) => ({ ...row, refresh_token: "private-refresh-token" }));
  const { source, providers } = fixture(t, records);
  const beforeSource = readFileSync(source);
  const beforeProviders = readFileSync(providers);
  const result = run([source, providers]);
  assert.equal(result.status, 0);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.ready, true);
  assert.equal(plan.mode, "preview");
  assert.equal(plan.upstream_requests, 0);
  assert.deepEqual(slots(plan), [5, 5, 10]);
  const output = result.stdout + result.stderr;
  for (const row of records) {
    for (const value of Object.values(row)) assert.ok(!output.includes(value));
  }
  assert.ok(beforeSource.equals(readFileSync(source)));
  assert.ok(beforeProviders.equals(readFileSync(providers)));
});

test("CLI returns coverage counts and exit two for an incomplete real-shaped pool", (t) => {
  const { source, providers } = fixture(t, rows.slice(0, 2));
  const result = run([source, providers]);
  assert.equal(result.status, 2);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.ready, false);
  assert.equal(plan.summary.unmapped_keys, 1);
  assert.equal(plan.settings, null);
});

test("CLI suppresses malformed credential input instead of printing JSON excerpts", (t) => {
  const { source, providers } = fixture(t);
  writeFileSync(source, '{"key":"sk-do-not-print-this-credential", broken');
  const result = run([source, providers]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /contents suppressed/);
  assert.ok(!(result.stdout + result.stderr).includes("sk-do-not-print-this-credential"));
});

test("CLI has no implicit or explicit live-apply mode", () => {
  const result = run(["--apply"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preview only/);
});
