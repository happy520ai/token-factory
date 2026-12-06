// Live end-to-end acceptance for one already-used model and two proven accounts.
// Destructive only to this model's temporary mapping. It refuses to run if the
// managed-only flag is on or a model-scope publication already exists, and always
// attempts restore-to-auto plus temporary-token deletion in finally.
import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const base = process.env.PLATFORM_URL ?? "http://127.0.0.1:8480";
const root = new URL("../", import.meta.url);
const model = "kimi-k2.8-preview";
const gatewayModel = `pool/${model}`;
const accounts = [
  "workbuddy-account-f91962cd235474da93904bebe0a95949b6fb88dda602b5c74f1a10997203523a",
  "workbuddy-account-12aa74abc9eb670e99e51e66708353d1a9d6bbabda265bc5c3b9ae92e3883b1a",
];
// The live catalog may retain rows from an interrupted attempt; accept only the
// exact selected accounts for this exact model and never overwrite other rows.

const adminToken = readFileSync(new URL("data/admin-token.txt", root), "utf8").trim();
const stages = [];
let clientToken = null;
let clientTokenId = null;
let preflightPassed = false;
  let restored = false;
  let before = null;


async function api(path, { method = "GET", token = adminToken, body, timeoutMs = 240_000 } = {}) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text;
  }
  return { status: response.status, payload };
}

function mappingAlias(value) {
  let hash = 2166136261;
  for (const char of `map|${value.toLowerCase()}`) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const hashHex = hash.toString(16).padStart(8, "0");
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "model";
  return `account-map-${hashHex}-${slug}`;
}

function engineApiKey() {
  const dataDir = new URL("data/", root);
  const master = readFileSync(new URL("master.key", dataDir), "utf8").trim();
  const db = new DatabaseSync(new URL("platform.db", dataDir), { readOnly: true });
  let envelope;
  try {
    envelope = db.prepare("SELECT value FROM kv WHERE key = ?").get("secret:agent2api_api_key")?.value;
  } finally {
    db.close();
  }
  const [version, iv, tag, ciphertext] = String(envelope ?? "").split(":");
  if (version !== "v1" || !iv || !tag || !ciphertext) throw new Error("Agent2API key envelope unavailable");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(master, "hex"), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

async function queue(modelName) {
  const key = engineApiKey();
  const response = await fetch(`http://127.0.0.1:3065/api/routing/queue?model=${encodeURIComponent(modelName)}`, {
    headers: { authorization: `Bearer ${key}`, "x-api-key": key },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  assert.equal(response.status, 200, `routing queue ${modelName} HTTP ${response.status}`);
  return body?.data ?? body;
}

async function chat(token, requestModel) {
  const response = await fetch(new URL("/gw/v1/chat/completions", base), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: requestModel,
      messages: [{ role: "user", content: "只回复：映射成功" }],
      max_tokens: 128,
      stream: false,
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  return { status: response.status, payload };
}

async function reset() {
  return api("/api/account-models/mapping/reset", {
    method: "POST",
    body: { engine: "agent2api", model },
  });
}

try {
  const baseline = await api("/api/account-models");
  assert.equal(baseline.status, 200, "account-model catalog HTTP 200");
  before = baseline.payload;
  assert.equal(before.managedOnly, false, "do not alter a managed-only gateway in this test");
  const existingTargetRows = (before.publications ?? []).filter(
    (row) => row.engine === "agent2api" && row.scope === "model" && row.model.toLowerCase() === model,
  );
  assert.ok(
    existingTargetRows.every((row) => accounts.includes(row.accountId)),
    "refuse to overwrite mappings for accounts outside this acceptance pair",
  );
  for (const id of accounts) {
    const account = before.catalog.accounts.find((row) => row.id === id);
    assert.ok(account?.enabled, `account ${id} must be enabled`);
    assert.ok(account.models.some((entry) => entry.id.toLowerCase() === model), `account ${id} must offer ${model}`);
  }
  preflightPassed = true;

  for (const [index, accountId] of accounts.entries()) {
    const enabled = await api("/api/account-models/publication", {
      method: "PUT",
      body: { engine: "agent2api", accountId, model, enabled: true },
    });
    assert.equal(enabled.status, 200, `enable account ${index + 1} HTTP 200`);
    assert.equal(enabled.payload.ok, true, `enable account ${index + 1}: ${enabled.payload.error ?? "failed"}`);
    assert.equal(enabled.payload.publication?.enabled, true);
    assert.equal(enabled.payload.probe?.ok, true);
    stages.push({ stage: `enable-${index + 1}`, ok: true, probe: enabled.payload.probe.message });
  }

  const mapped = await api("/api/account-models");
  assert.equal(mapped.status, 200);
  const rows = mapped.payload.publications.filter(
    (row) => row.engine === "agent2api" && row.scope === "model" && row.model.toLowerCase() === model && row.enabled,
  );
  assert.equal(rows.length, 2, "two accounts must be enabled for one model");
  assert.equal(new Set(rows.map((row) => row.gatewayModel)).size, 1, "both rows share one original gateway name");
  assert.equal(rows[0].gatewayModel, gatewayModel);

  const client = await api("/api/tokens", { method: "POST", body: { name: "verify-account-model-mapping-live" } });
  assert.equal(client.status, 200, "create temporary client token");
  clientToken = client.payload.token;
  clientTokenId = client.payload.record?.id;
  assert.ok(clientToken && clientTokenId, "temporary token response shape");

  const alias = mappingAlias(model);
  let queueResult = await queue(alias);
  if (queueResult.model) assert.equal(queueResult.model, alias, "queue response identifies the requested alias");
  const members = (queueResult.ordered ?? []).map((row) => row.id);
  for (const id of accounts) assert.ok(members.includes(id), `mapped engine queue contains ${id}`);
  stages.push({ stage: "group-has-both-accounts", ok: true, accounts: members.filter((id) => accounts.includes(id)).length });

  let response = await chat(clientToken, gatewayModel);
  assert.equal(response.status, 200, `two-account call HTTP ${response.status}`);
  assert.ok(response.payload?.choices?.[0]?.message?.content, "two-account call returned answer text");
  stages.push({ stage: "call-with-both", ok: true, content: response.payload.choices[0].message.content });

  const disabled = await api("/api/account-models/publication", {
    method: "PUT",
    body: { engine: "agent2api", accountId: accounts[0], model, enabled: false },
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.payload.ok, true, disabled.payload.error);
  queueResult = await queue(alias);
  assert.deepEqual((queueResult.ordered ?? []).map((row) => row.id).filter((id) => accounts.includes(id)), [accounts[1]]);
  response = await chat(clientToken, gatewayModel);
  assert.equal(response.status, 200, `second-account-only call HTTP ${response.status}`);
  assert.ok(response.payload?.choices?.[0]?.message?.content, "second-account-only call returned answer text");
  stages.push({ stage: "call-after-withdraw-one", ok: true, accountCount: 1, content: response.payload.choices[0].message.content });

  const last = await api("/api/account-models/publication", {
    method: "PUT",
    body: { engine: "agent2api", accountId: accounts[1], model, enabled: false },
  });
  assert.equal(last.status, 200);
  assert.equal(last.payload.ok, true, last.payload.error);
  const refused = await chat(clientToken, gatewayModel);
  assert.equal(refused.status, 403, `fully withdrawn mapping should return 403, received ${refused.status}`);
  stages.push({ stage: "withdrawn-refusal", ok: true, status: refused.status });
} catch (error) {
  stages.push({ stage: "failure", error: error instanceof Error ? error.message : String(error) });
} finally {
  if (preflightPassed) {
    try {
      // Restore the target model's full pre-test publication slice, including any
      // legacy disabled rows. Never silently replace the state that preflight saved.
      const baselineRows = before.publications.filter(
        (row) => row.engine === "agent2api" && row.model.toLowerCase() === model,
      );
      const current = await api("/api/account-models");
      const currentRows = current.payload.publications.filter(
        (row) => row.engine === "agent2api" && row.model.toLowerCase() === model,
      );
      const activeMappingRows = currentRows.filter((row) => row.scope === "model");
      if (activeMappingRows.length > 0) {
        const cleared = await reset();
        assert.equal(cleared.status, 200);
        assert.equal(cleared.payload.ok, true, cleared.payload.error);
      }
      const cleaned = await api("/api/account-models");
      const cleanedRows = cleaned.payload.publications.filter(
        (row) => row.engine === "agent2api" && row.model.toLowerCase() === model,
      );
      const baselineKeys = new Set(baselineRows.map((row) => `${row.scope}|${row.accountId}|${row.id}`));
      for (const row of cleanedRows) {
        const key = `${row.scope}|${row.accountId}|${row.id}`;
        if (!baselineKeys.has(key)) {
          const undone = await api("/api/account-models/publication", {
            method: "PUT",
            body: { engine: row.engine, accountId: row.accountId, model: row.model, enabled: false },
          });
          assert.equal(undone.status, 200);
          assert.equal(undone.payload.ok, true, undone.payload.error);
        }
      }
      const final = await api("/api/account-models");
      const finalRows = final.payload.publications.filter(
        (row) => row.engine === "agent2api" && row.model.toLowerCase() === model,
      );
      assert.deepEqual(finalRows, baselineRows, "restore all pre-test rows for the selected model");
      restored = true;
      stages.push({ stage: "restore-baseline", ok: true, targetRows: finalRows.length });
    } catch (error) {
      stages.push({ stage: "restore-auto-failed", error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (clientTokenId) {
    try {
      const deleted = await api(`/api/tokens/${encodeURIComponent(clientTokenId)}`, { method: "DELETE" });
      assert.equal(deleted.status, 200);
      stages.push({ stage: "delete-temporary-token", ok: true });
    } catch (error) {
      stages.push({ stage: "delete-temporary-token-failed", error: error instanceof Error ? error.message : String(error) });
    }
  }
}

console.log(JSON.stringify({ model, gatewayModel, restored, stages }, null, 2));
if (!restored || stages.some((stage) => stage.stage.includes("failed") || stage.error)) process.exitCode = 1;
