import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SecretBox } from "../src/crypto.js";
import { Store } from "../src/store.js";

function tempStore(): { store: Store; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "hub-test-"));
  const store = new Store(join(dir, "test.db"));
  return { store, path: dir };
}

test("SecretBox round-trips and rejects a wrong key", () => {
  const box = SecretBox.load("/tmp/hub-crypto-test");
  const envelope = box.encrypt("a2a_secret");
  assert.notEqual(envelope, "a2a_secret");
  assert.equal(box.decrypt(envelope), "a2a_secret");
  assert.throws(() => new SecretBox("abcd"));
  const other = new SecretBox("1".repeat(64));
  assert.throws(() => other.decrypt(envelope));
});

test("tokens: create, authenticate, disable", () => {
  const { store, path } = tempStore();
  try {
    const created = store.createToken("claude-code");
    const found = store.authenticate(created.token);
    assert.equal(found?.kind, "client");
    store.setTokenDisabled(found!.id, true);
    assert.equal(store.authenticate(created.token), null);
    const admin = store.createToken("root", "admin");
    assert.equal(store.authenticate(admin.token)?.kind, "admin");
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("routes: prefix, exact and default resolution", () => {
  const { store, path } = tempStore();
  try {
    store.upsertRoute({ pattern: "pool/*", engine: "agent2api", targetModel: null, priority: 10, enabled: true });
    store.upsertRoute({ pattern: "gpt-fast", engine: "agent2api", targetModel: "pool/gpt-5-mini", priority: 5, enabled: true });
    store.upsertRoute({ pattern: "claude*", engine: "magpie", targetModel: null, priority: 8, enabled: true });

    const poolRule = store.listRoutes().find((rule) => rule.pattern === "pool/*");
    assert.deepEqual(store.resolveRoute("pool/deepseek-v4"), {
      engine: "agent2api",
      model: "deepseek-v4",
      ruleId: poolRule!.id,
    });
    const exactRule = store.listRoutes().find((rule) => rule.pattern === "gpt-fast");
    assert.deepEqual(store.resolveRoute("gpt-fast"), {
      engine: "agent2api",
      model: "pool/gpt-5-mini",
      ruleId: exactRule!.id,
    });
    const claudeRule = store.listRoutes().find((rule) => rule.pattern === "claude*");
    assert.deepEqual(store.resolveRoute("claude-fable-5"), {
      engine: "magpie",
      model: "claude-fable-5",
      ruleId: claudeRule!.id,
    });
    assert.deepEqual(store.resolveRoute("unknown-model"), { engine: store.defaultEngine(), model: "unknown-model", ruleId: null });

    store.setDefaultEngine("agent2api");
    assert.equal(store.defaultEngine(), "agent2api");
    assert.equal(store.resolveRoute("unknown").engine, "agent2api");

    // higher priority wins
    const [priority] = store.listRoutes();
    assert.ok(priority!.priority >= 10);
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("accounts and usage snapshots are replace-safe", () => {
  const { store, path } = tempStore();
  try {
    store.replaceAccounts("agent2api", [
      { engineId: "acc-1", provider: "qoder", name: "qoder #1", enabled: true, payload: { plan: "pro" } },
    ]);
    store.replaceAccounts("agent2api", [
      { engineId: "acc-2", provider: "zcode", name: "zcode #1", enabled: false, payload: {} },
    ]);
    assert.equal(store.listAccounts().length, 1);
    assert.equal(store.listAccounts()[0]?.name, "zcode #1");

    store.upsertUsageDaily({ date: "2026-11-11", engine: "agent2api", requests: 10, successes: 9, tokens: 1200, cacheHitTokens: 400 });
    store.upsertUsageDaily({ date: "2026-11-11", engine: "agent2api", requests: 12, successes: 11, tokens: 1500, cacheHitTokens: 500 });
    const usage = store.listUsageDaily("agent2api");
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.requests, 12);
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("gateway request summary counts 24h window", () => {
  const { store, path } = tempStore();
  try {
    store.recordGatewayRequest({ ts: Date.now(), tokenId: null, engine: "magpie", model: "gpt-5", status: 200, ms: 120, stream: true });
    store.recordGatewayRequest({ ts: Date.now(), tokenId: null, engine: "agent2api", model: "pool/gpt-5", status: 500, ms: 40, stream: false });
    const summary = store.gatewaySummary();
    assert.equal(summary.requests, 2);
    assert.equal(summary.errors, 1);
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("gateway debug capture is opt-in and bounded", () => {
  const { store, path } = tempStore();
  try {
    assert.deepEqual(store.gatewayDebugSettings(), { enabled: false, retentionDays: 7, maxBytes: 65536 });
    const settings = store.setGatewayDebugSettings({ enabled: true, retentionDays: 0, maxBytes: 99999999 });
    assert.equal(settings.enabled, true);
    assert.equal(settings.retentionDays, 1);
    assert.equal(settings.maxBytes, 1024 * 1024);

    const id = store.recordGatewayDebug({
      ts: Date.now(),
      requestId: "req-1",
      tokenId: null,
      engine: "magpie",
      model: "gpt-5",
      status: 200,
      ms: 12,
      stream: false,
      requestBody: '{"model":"gpt-5"}',
      responseBody: '{"ok":true}',
      truncated: false,
    });
    const list = store.listGatewayDebug();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, id);
    assert.equal(list[0]?.requestBytes, 17);
    assert.equal(store.getGatewayDebug(id)?.responseBody, '{"ok":true}');

    store.clearGatewayDebug();
    assert.equal(store.listGatewayDebug().length, 0);
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});
