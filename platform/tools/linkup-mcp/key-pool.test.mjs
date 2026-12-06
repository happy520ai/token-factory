import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importKeys, KeyPool, loadKeys } from "./key-pool.mjs";

const keys = ["lk_testAlpha", "lk_testBeta", "lk_testGamma"];
const ok = () => Response.json({ answer: "OK", sources: [] });

test("key import is encrypted, additive, deduplicated, and rejects invalid keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "linkup-pool-"));
  try {
    assert.deepEqual(importKeys(keys.slice(0, 2), dir), { total: 2, added: 2 });
    assert.deepEqual(importKeys(keys.slice(1), dir), { total: 3, added: 1 });
    assert.deepEqual(loadKeys(dir), keys);
    const encrypted = readFileSync(join(dir, "keys.enc"), "utf8");
    assert.ok(encrypted.startsWith("v1:"));
    for (const key of keys) assert.ok(!encrypted.includes(key));
    assert.throws(() => importKeys(["not-a-key"], dir));
    assert.deepEqual(loadKeys(dir), keys);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requests rotate all keys, use the official endpoint, and strip secrets from results", async () => {
  const pool = new KeyPool(keys, { startIndex: 0 });
  const used = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url, "https://api.linkup.so/v1/search");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.deepEqual(JSON.parse(init.body), { q: "test" });
    used.push(init.headers.Authorization);
    return Response.json({ answer: keys.join(" ") });
  };
  for (let i = 0; i < 4; i++) {
    const data = await pool.request("search", { q: "test" }, { fetchImpl });
    for (const key of keys) assert.ok(!JSON.stringify(data).includes(key));
  }
  assert.deepEqual(used, [...keys, keys[0]].map(key => `Bearer ${key}`));
  assert.deepEqual(pool.status().keys.map(entry => entry.successes), [2, 1, 1]);
  for (const key of keys) assert.ok(!JSON.stringify(pool.status()).includes(key));
});

for (const status of [401, 402, 403, 429, 500, 503]) {
  test(`HTTP ${status} cools the failing key and fails over once`, async () => {
    const pool = new KeyPool(keys, { startIndex: 0, now: () => 1000 });
    let count = 0;
    await pool.request("fetch", { url: "https://example.com" }, {
      fetchImpl: async () => ++count === 1 ? new Response("provider error", { status }) : ok(),
    });
    assert.equal(count, 2);
    assert.equal(pool.status().available, 2);
    assert.equal(pool.status().keys[0].lastStatus, status);
    assert.equal(pool.status().keys[1].successes, 1);
  });
}

test("Retry-After is respected and the key becomes eligible after cooldown", async () => {
  let now = 1000;
  const pool = new KeyPool(keys.slice(0, 1), { now: () => now });
  await assert.rejects(pool.request("search", {}, {
    fetchImpl: async () => new Response("", { status: 429, headers: { "retry-after": "120" } }),
  }), /HTTP 429/);
  assert.equal(pool.status().keys[0].cooldownSeconds, 120);
  await assert.rejects(pool.request("search", {}, { fetchImpl: () => assert.fail("must not send") }), /cooling down/);
  now += 120_001;
  await pool.request("search", {}, { fetchImpl: async () => ok() });
  assert.equal(pool.status().available, 1);
});

test("all-key failure is bounded and never includes upstream secrets", async () => {
  const pool = new KeyPool(keys, { startIndex: 0 });
  let count = 0;
  await assert.rejects(pool.request("search", {}, {
    fetchImpl: async () => {
      count++;
      return new Response(keys.join(" "), { status: 401 });
    },
  }), error => error.message === "Linkup request failed (HTTP 401)");
  assert.equal(count, keys.length);
});

test("HTTP 400, transport errors, cancellation, and invalid JSON are not retried", async () => {
  for (const fetchImpl of [
    async () => new Response("bad request", { status: 400 }),
    async () => { throw new Error(keys[0]); },
    async () => new Response("not-json", { status: 200 }),
  ]) {
    const pool = new KeyPool(keys, { startIndex: 0 });
    let count = 0;
    await assert.rejects(pool.request("search", {}, { fetchImpl: async (...args) => { count++; return fetchImpl(...args); } }));
    assert.equal(count, 1);
  }
  const pool = new KeyPool(keys);
  await assert.rejects(pool.request("search", {}, {
    signal: AbortSignal.abort(), fetchImpl: () => assert.fail("must not send"),
  }));
});

test("concurrent requests select distinct keys before awaiting responses", async () => {
  const pool = new KeyPool(keys, { startIndex: 0 });
  const used = [];
  await Promise.all(keys.map(() => pool.request("search", {}, {
    fetchImpl: async (_, init) => {
      used.push(init.headers.Authorization);
      await new Promise(resolve => setTimeout(resolve, 5));
      return ok();
    },
  })));
  assert.equal(new Set(used).size, 3);
});
