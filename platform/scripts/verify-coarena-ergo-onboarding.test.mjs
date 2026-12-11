import assert from "node:assert/strict";
import { test } from "node:test";
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const DATA_DIR = "F:/token管理工厂/platform/data";
const ENGINE_BASE = "http://127.0.0.1:3065";
const PROVIDER_ID = "custom-04b269144539";
const EXPECTED_TAILS = ["94e5", "4918", "d18e", "b68a", "a478"];

function engineKey() {
  const master = readFileSync(`${DATA_DIR}/master.key`, "utf8").trim();
  const db = new DatabaseSync(`${DATA_DIR}/platform.db`, { readOnly: true });
  let envelope;
  try {
    envelope = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key")?.value;
  } finally {
    db.close();
  }
  const [version, iv, tag, ciphertext] = String(envelope ?? "").split(":");
  assert.equal(version, "v1", "Agent2API key envelope must exist");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(master, "hex"), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

async function get(path, key) {
  const response = await fetch(`${ENGINE_BASE}${path}`, {
    headers: { authorization: `Bearer ${key}`, "x-api-key": key },
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200, `${path} should return HTTP 200`);
  return response.json();
}

test("Coarena is Ergo-only with five credentialed accounts and safe concurrency caps", async () => {
  const key = engineKey();
  const [accountsBody, providersBody] = await Promise.all([
    get("/api/accounts", key),
    get("/api/custom-providers", key),
  ]);
  const accounts = (accountsBody.data?.accounts ?? accountsBody.accounts ?? [])
    .filter((account) => account.provider === PROVIDER_ID);
  assert.equal(accounts.length, 5);
  for (const tail of EXPECTED_TAILS) {
    const account = accounts.find((row) => row.tokenTail === tail);
    assert.ok(account, `account ending ${tail} should exist`);
    assert.equal(account.enabled, true);
    assert.equal(account.hasApiKey, true);
    assert.equal(account.maxConcurrent, tail === "94e5" ? 2 : 1);
  }

  const providers = providersBody.data?.providers ?? providersBody.providers ?? providersBody.data ?? [];
  const provider = providers.find((row) => row.id === PROVIDER_ID);
  assert.ok(provider);
  assert.deepEqual(provider.models.filter((row) => row.enabled !== false).map((row) => row.id), ["ergo-1-0"]);
  assert.deepEqual(
    provider.mappings.filter((row) => row.enabled !== false).map(({ alias, target }) => ({ alias, target })),
    [{ alias: "coarena-ergo-1-0", target: "ergo-1-0" }],
  );

  const config = JSON.parse(readFileSync("C:/Users/Administrator/.zcode/v2/provider_config.json", "utf8"));
  const rule = config.config.providerConfigRules.providerRules.find((row) => row.providerId === "coding-hub");
  assert.deepEqual(rule.config.personalModelIds.filter((id) => id.startsWith("pool/coarena-")), ["pool/coarena-ergo-1-0"]);
  assert.deepEqual(rule.config.modelOrder.filter((id) => id.startsWith("pool/coarena-")), ["pool/coarena-ergo-1-0"]);
});
