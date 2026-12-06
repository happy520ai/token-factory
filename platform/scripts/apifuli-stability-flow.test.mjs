import assert from "node:assert/strict";
import test from "node:test";
import { runProvisioningRounds } from "./apifuli-stability-flow.mjs";

function httpError(status, message = `HTTP ${status}`) {
  return Object.assign(new Error(message), { status });
}

function networkError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function fixture({ faultPlan = {} } = {}) {
  const accounts = new Map();
  const keys = new Map();
  const persisted = new Map();
  const calls = { account: 0, findKey: 0, createKey: 0, verify: 0, persist: 0 };
  const faults = new Map();
  let active = 0;
  let maxActive = 0;

  const hitFault = (stage, roundId) => {
    const key = `${stage}:${roundId}`;
    const remaining = faults.get(key) ?? 0;
    if (remaining > 0) {
      faults.set(key, remaining - 1);
      throw faultPlan[key].error();
    }
  };
  for (const [key, config] of Object.entries(faultPlan)) faults.set(key, config.count);

  const flow = {
    async ensureAccount({ roundId }) {
      calls.account += 1;
      hitFault("accountBefore", roundId);
      if (!accounts.has(roundId)) {
        accounts.set(roundId, { id: `acct-${roundId}` });
      }
      hitFault("accountAfter", roundId);
      return accounts.get(roundId);
    },
    async findKey({ accountId, keyName }) {
      calls.findKey += 1;
      return keys.get(`${accountId}:${keyName}`) ?? null;
    },
    async createKey({ accountId, keyName, roundId }) {
      calls.createKey += 1;
      const mapKey = `${accountId}:${keyName}`;
      if (!keys.has(mapKey)) {
        keys.set(mapKey, { id: `key-${roundId}`, value: `sk-test-${roundId}` });
      }
      hitFault("keyAfter", roundId);
      return keys.get(mapKey);
    },
    async verifyKey({ key, roundId }) {
      calls.verify += 1;
      hitFault("verify", roundId);
      assert.equal(key.value, `sk-test-${roundId}`, "key crossed round boundary");
      return true;
    },
    async persist({ roundId, accountId, keyName, key }) {
      calls.persist += 1;
      const existing = persisted.get(roundId);
      assert.ok(!existing || existing.key.id === key.id, "retry attempted to overwrite a round with another key");
      persisted.set(roundId, { accountId, keyName, key });
      hitFault("persistAfter", roundId);
    },
  };

  const measuredFlow = Object.fromEntries(Object.entries(flow).map(([name, operation]) => [name, async (input) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await operation(input);
    } finally {
      active -= 1;
    }
  }]));

  return { flow: measuredFlow, accounts, keys, persisted, calls, get maxActive() { return maxActive; } };
}

const transientFaults = {
  "accountBefore:round-0001": { count: 1, error: () => httpError(429) },
  "accountAfter:round-0002": { count: 1, error: () => networkError("ECONNRESET") },
  "keyAfter:round-0003": { count: 1, error: () => networkError("ETIMEDOUT") },
  "verify:round-0004": { count: 1, error: () => httpError(503) },
  "persistAfter:round-0005": { count: 1, error: () => networkError("EPIPE") },
};

function createFixtureWithFaults(faultPlan) {
  return fixture({ faultPlan });
}

test("100 rounds isolate accounts and keys under transient failures at concurrency 8", async () => {
  const f = createFixtureWithFaults(transientFaults);
  const results = await runProvisioningRounds({
    count: 100,
    concurrency: 8,
    maxRetries: 2,
    flow: f.flow,
  });

  assert.equal(results.length, 100);
  assert.equal(results.filter((result) => result.status === "ok").length, 100);
  assert.equal(new Set(results.map((result) => result.roundId)).size, 100);
  assert.equal(new Set(results.map((result) => result.accountId)).size, 100);
  assert.equal(new Set(results.map((result) => result.keyId)).size, 100);
  assert.equal(f.accounts.size, 100);
  assert.equal(f.keys.size, 100);
  assert.equal(f.persisted.size, 100);
  assert.ok(f.maxActive > 1 && f.maxActive <= 8, `unexpected peak concurrency ${f.maxActive}`);

  for (const result of results) {
    const record = f.persisted.get(result.roundId);
    assert.equal(record.accountId, result.accountId);
    assert.equal(record.key.id, result.keyId);
    assert.equal(record.key.value, `sk-test-${result.roundId}`);
  }
  assert.ok(results[0].retries.account >= 1, "429 should be retried");
  assert.ok(results[1].retries.account >= 1, "unknown account outcome should reconcile on retry");
  assert.ok(results[2].retries.key >= 1, "key create response loss should reconcile via lookup");
  assert.ok(results[3].retries.verify >= 1, "transient verification failure should be retried");
  assert.ok(results[4].retries.persist >= 1, "persistence response loss should be retried idempotently");
});

test("403 is not retried and does not create a key or persisted record", async () => {
  const f = fixture();
  const flow = {
    ...f.flow,
    async ensureAccount() { throw httpError(403, "forbidden"); },
  };
  const results = await runProvisioningRounds({ count: 1, maxRetries: 3, flow });
  assert.equal(results[0].status, "failed");
  assert.equal(results[0].stage, "account");
  assert.equal(f.calls.createKey, 0);
  assert.equal(f.persisted.size, 0);
  assert.equal(f.calls.account, 0);
});

test("retries are bounded and failed rounds are reported without leaking key contents", async () => {
  let attempts = 0;
  const f = fixture();
  const flow = {
    ...f.flow,
    async ensureAccount() {
      attempts += 1;
      throw httpError(429, "rate limited");
    },
  };
  const results = await runProvisioningRounds({ count: 1, maxRetries: 2, flow });
  assert.equal(attempts, 3);
  assert.equal(results[0].status, "failed");
  assert.equal(results[0].error.status, 429);
  assert.doesNotMatch(JSON.stringify(results), /sk-test-/);
});

test("input bounds reject unsafe or invalid worker counts", async () => {
  const f = fixture();
  await assert.rejects(runProvisioningRounds({ count: 0, flow: f.flow }), /count/);
  await assert.rejects(runProvisioningRounds({ count: 1, concurrency: 33, flow: f.flow }), /concurrency/);
});
