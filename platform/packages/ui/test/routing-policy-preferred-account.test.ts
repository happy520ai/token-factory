import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import RoutingPolicyPanel, {
  eligiblePreferredAccounts,
  preferredAccountEligibility,
  preferredAccountLabel,
  preferredAccountMissing,
  routingPolicyHint,
  routingModelStrategyLabel,
} from "../src/RoutingPolicyPanel.js";
import { api, type AccountRecord, type RoutingPolicySnapshot } from "../src/api.js";

function account(overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    engine: "agent2api",
    engineId: "acc-1",
    provider: "xingchi",
    name: "星驰主号",
    enabled: true,
    payload: {},
    updatedAt: 0,
    ...overrides,
  };
}

function snapshot(overrides: Partial<RoutingPolicySnapshot> = {}): RoutingPolicySnapshot {
  return {
    enabled: true,
    expiryDays: 7,
    intervalMs: 60_000,
    mode: "manual",
    preferredAccountId: "acc-1",
    running: false,
    lastRunAt: null,
    lastError: null,
    updatedAt: null,
    expiring: [],
    models: [],
    ...overrides,
  };
}

test("routing labels distinguish manual priority from automatic safety floors", () => {
  assert.equal(routingModelStrategyLabel({ strategy: "order", preferredAccountId: "manual" }),
    "有序（手动优先，引擎校验可用性）");
  assert.equal(routingModelStrategyLabel({ strategy: "order", preferredAccountId: null }),
    "有序（临期优先，底线约束）");
  assert.equal(routingModelStrategyLabel({ strategy: "rotate" }), "轮询分摊");
});

test("disabled automatic routing hint still describes explicit manual operations accurately", () => {
  assert.match(routingPolicyHint(snapshot()), /人工优先高于临期/);
  assert.equal(routingPolicyHint(snapshot({ enabled: false })), "自动执行已停用；手动操作仍会更新路由配置");
});

test("preferred account is not declared missing before accounts load successfully", () => {
  assert.equal(preferredAccountMissing("manual", [], false), false);
  assert.equal(preferredAccountMissing("manual", [], true), true);
  assert.equal(preferredAccountMissing("manual", [{ engineId: "manual" }], true), false);
  assert.equal(preferredAccountMissing(null, [], true), false);
});

// 静态渲染不运行 effect，不读取真实账号或凭据。
test("routing policy panel renders its idle shell without a snapshot", () => {
  const markup = renderToStaticMarkup(createElement(RoutingPolicyPanel));
  assert.match(markup, /账号路由策略/);
  assert.match(markup, /读取中/);
});

test("preferRoutingAccount posts the selected account id and returns the snapshot", async (t) => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (path: string, options: RequestInit) => {
    calls.push({ path, options });
    return new Response(JSON.stringify(snapshot({ preferredAccountId: "acc-9" })), { status: 200 });
  });
  const result = await api.preferRoutingAccount("acc-9");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/routing-policy/preferred-account");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.credentials, "same-origin");
  assert.deepEqual(JSON.parse(String(calls[0].options.body)), { accountId: "acc-9" });
  assert.equal(result.mode, "manual");
  assert.equal(result.preferredAccountId, "acc-9");
});

test("preferRoutingAccount(null) clears manual preference to restore auto policy", async (t) => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (path: string, options: RequestInit) => {
    calls.push({ path, options });
    return new Response(JSON.stringify(snapshot({ mode: "expiry", preferredAccountId: null })), { status: 200 });
  });
  const result = await api.preferRoutingAccount(null);
  assert.deepEqual(JSON.parse(String(calls[0].options.body)), { accountId: null });
  assert.equal(result.preferredAccountId, null);
});

test("preferRoutingAccount surfaces the server error text over the HTTP status", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ error: "账号已停用，不可设为优先" }), { status: 409 }),
  );
  await assert.rejects(api.preferRoutingAccount("acc-disabled"), { message: "账号已停用，不可设为优先" });
});

test("only enabled Agent2API accounts are eligible; disabled or other engines are not", () => {
  assert.equal(preferredAccountEligibility(account()), "eligible");
  assert.equal(preferredAccountEligibility(account({ enabled: false })), "disabled");
  assert.equal(preferredAccountEligibility(account({ engine: "magpie" })), "unsupported");
  const eligible = eligiblePreferredAccounts([
    account({ engineId: "disabled", enabled: false }),
    account({ engineId: "magpie", engine: "magpie" }),
    account({ engineId: "ok" }),
  ]);
  assert.deepEqual(eligible.map((item) => item.engineId), ["ok"]);
});

test("preferred account label resolves by engineId and falls back to the raw id", () => {
  const accounts = [account({ engineId: "acc-1", name: "星驰主号", provider: "xingchi" })];
  assert.equal(preferredAccountLabel("acc-1", accounts), "星驰主号（xingchi）");
  assert.equal(preferredAccountLabel("acc-404", accounts), "acc-404");
  assert.equal(preferredAccountLabel(null, accounts), null);
});
