import { test } from "node:test";
import assert from "node:assert/strict";
import {
  pickProbeModel,
  runCatalogSync,
  summarizeRefresh,
  type CatalogSyncEngine,
} from "../src/catalog-sync.js";

const NOW = 1_760_000_000_000;

interface FakeCall {
  path: string;
  arg?: unknown;
}

/**
 * 假引擎：`refreshModels` 记录范围参数，探针按 `probes` 队列逐次给结果，
 * 账号启停都留痕 —— 断言因此能落在「按什么顺序做了什么」上。
 */
function fakeEngine(input: {
  full: Record<string, unknown>;
  scoped?: Record<string, unknown>;
  accounts?: CatalogSyncEngine["accounts"];
  models?: Array<{ id: string; ownedBy?: string | null }>;
  probes?: Array<Record<string, unknown>>;
  refreshError?: Error;
}): { engine: CatalogSyncEngine; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const probes = [...(input.probes ?? [{ success: true, account_id: "acct-off" }])];
  const accounts = input.accounts ?? (async () => [
    { engineId: "acct-off", provider: "gonka", name: "Gonka 2", enabled: false, payload: { addedAt: NOW - 1000 } },
    { engineId: "acct-on", provider: "workbuddy", name: "WB", enabled: true, payload: {} },
  ]);
  const engine: CatalogSyncEngine = {
    async refreshModels(options) {
      calls.push({ path: "refreshModels", arg: options });
      if (input.refreshError) throw input.refreshError;
      if (options?.providers) return input.scoped ?? { results: [], models: [] };
      return input.full;
    },
    accounts: async () => {
      calls.push({ path: "accounts" });
      return accounts();
    },
    async models() {
      calls.push({ path: "models" });
      return input.models ?? [
        { id: "glm-5.3", ownedBy: "workbuddy" },
        { id: "gnk-deepseek", ownedBy: "gonka" },
      ];
    },
    async updateAccount(id, changes) {
      calls.push({ path: `updateAccount:${id}`, arg: changes });
      return { ok: true };
    },
    async testModel(arg) {
      const next = probes.shift() ?? { success: false, error: "no more probes" };
      calls.push({ path: "testModel", arg });
      return next;
    },
  };
  return { engine, calls };
}

function fakeStore(): {
  store: { kvGetJson<T>(key: string, fallback: T): T; kvSetJson(key: string, value: unknown): void };
  state: () => unknown;
} {
  const kv = new Map<string, string>();
  return {
    store: {
      kvGetJson<T>(key: string, fallback: T): T {
        const raw = kv.get(key);
        return raw ? (JSON.parse(raw) as T) : fallback;
      },
      kvSetJson(key: string, value: unknown): void {
        kv.set(key, JSON.stringify(value));
      },
    },
    state: () => JSON.parse(kv.get("catalog_sync_state") ?? "null"),
  };
}

/** 一成功、一「没有可用目录账号」、一失败。 */
const FULL = {
  results: [
    { provider: "workbuddy", providerLabel: "WorkBuddy 国内版", status: "refreshed", count: 12 },
    { provider: "gonka", providerLabel: "Gonka Broker", status: "skipped", message: "当前没有可用的目录账号" },
    { provider: "qwenwork", providerLabel: "千问办公", status: "failed", message: "上游目录未能刷新，已保留可用清单" },
  ],
  models: [
    { id: "glm-5.3", provider: "workbuddy", owned_by: "workbuddy" },
    { id: "gnk-deepseek", provider: "gonka", owned_by: "gonka" },
  ],
};

test("summarizeRefresh：按家统计并挑出没有目录账号的家", () => {
  const summary = summarizeRefresh(FULL);
  assert.equal(summary.refreshed, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.gaps, ["gonka"]);
  assert.equal(summary.models, 2);
});

test("pickProbeModel：ownedBy 即 provider id，大小写不敏感", () => {
  assert.equal(pickProbeModel([{ id: "gnk-deepseek", ownedBy: "Gonka" }], "gonka"), "gnk-deepseek");
  assert.equal(pickProbeModel([{ id: "a", ownedBy: "other" }], "gonka"), null);
  assert.equal(pickProbeModel([{ id: "a" }], "gonka"), null);
});

test("禁用态探针即通过：只启用，不再补刷目录", async () => {
  const { engine, calls } = fakeEngine({ full: FULL });
  const { store, state } = fakeStore();
  const report = await runCatalogSync(engine, store, { now: () => NOW });

  assert.deepEqual(report.gaps, ["gonka"]);
  assert.deepEqual(report.revival.map((row) => row.outcome), ["revived"]);
  assert.deepEqual(calls.map((call) => call.path), [
    "refreshModels",
    "accounts",
    "models",
    "testModel",
    "updateAccount:acct-off",
  ]);
  assert.deepEqual(calls[3]?.arg, { provider: "gonka", model: "gnk-deepseek", accountId: "acct-off" });
  assert.deepEqual(calls[4]?.arg, { enabled: true });
  assert.equal(report.refreshed, 2);
  assert.equal(report.skipped, 0);
  assert.equal((state() as { models: number }).models, 2);
});

test("禁用态不算证据：启用→点名补刷→仍不通则回滚禁用", async () => {
  const { engine, calls } = fakeEngine({
    full: FULL,
    scoped: { results: [{ provider: "gonka", status: "refreshed", count: 4 }], models: [] },
    probes: [
      { success: true, account_id: "acct-other" }, // 禁用态被改派别家 → 不是证据
      { success: false, status: 401, error: "account blocked" },
    ],
  });
  const { store } = fakeStore();
  const report = await runCatalogSync(engine, store, { now: () => NOW });

  assert.deepEqual(report.revival.map((row) => row.outcome), ["reverted"]);
  assert.match(report.revival[0]!.detail, /401/);
  const scoped = calls.find((call) => call.path === "refreshModels" && (call.arg as { providers?: string[] } | undefined)?.providers);
  assert.deepEqual(scoped?.arg, { providers: ["gonka"], accounts: { gonka: "acct-off" } });
  const revert = calls.find((call) => call.path === "updateAccount:acct-off" && (call.arg as { enabled?: boolean }).enabled === false);
  assert.ok(revert, "探针不通必须把账号禁用回去");
  assert.equal(report.refreshed, 1);
});

test("该家没有禁用账号可试：如实记录 no-candidate，不动任何账号", async () => {
  const { engine, calls } = fakeEngine({
    full: FULL,
    accounts: async () => [{ engineId: "acct-on", provider: "workbuddy", name: "WB", enabled: true, payload: {} }],
  });
  const { store } = fakeStore();
  const report = await runCatalogSync(engine, store, { now: () => NOW });
  assert.deepEqual(report.revival.map((row) => row.outcome), ["no-candidate"]);
  assert.equal(calls.filter((call) => call.path.startsWith("updateAccount")).length, 0);
});

test("目录里没有该家的模型：不做探针也不启用", async () => {
  const { engine, calls } = fakeEngine({ full: FULL, models: [{ id: "glm-5.3", ownedBy: "workbuddy" }] });
  const { store } = fakeStore();
  const report = await runCatalogSync(engine, store, { now: () => NOW });
  assert.deepEqual(report.revival.map((row) => row.outcome), ["no-model"]);
  assert.equal(calls.filter((call) => call.path.startsWith("updateAccount")).length, 0);
});

test("账号全禁用但目录刷新不提它：仍进唤醒目标（custom-* 不走引擎刷新）", async () => {
  const { engine, calls } = fakeEngine({
    full: {
      results: [{ provider: "workbuddy", providerLabel: "WorkBuddy 国内版", status: "refreshed", count: 12 }],
      models: [{ id: "glm-5.3", provider: "workbuddy" }],
    },
    accounts: async () => [
      { engineId: "workbuddy-1", provider: "workbuddy", name: "WB", enabled: true, payload: {} },
      { engineId: "casa-1", provider: "custom-095ea3ce988f", name: "apikey.casa", enabled: false, payload: {} },
    ],
    models: [{ id: "glm-5.3", ownedBy: "workbuddy" }, { id: "casa-gpt-6.2-sol", ownedBy: "custom-095ea3ce988f" }],
    probes: [{ success: true, status: 200, account_id: "casa-1" }],
  });
  const { store } = fakeStore();
  const report = await runCatalogSync(engine, store, { now: () => NOW });
  assert.deepEqual(report.gaps, []);
  assert.deepEqual(report.revival.map((row) => row.provider), ["custom-095ea3ce988f"]);
  assert.equal(report.revival[0]?.outcome, "revived");
  assert.ok(calls.some((call) => call.path === "updateAccount:casa-1"));
});

test("revive=false 时只做目录刷新；引擎报错也留台账", async () => {
  const off = fakeEngine({ full: FULL });
  const { store: storeOff } = fakeStore();
  const skipped = await runCatalogSync(off.engine, storeOff, { now: () => NOW, revive: false });
  assert.deepEqual(skipped.revival, []);
  assert.equal(off.calls.filter((call) => call.path === "refreshModels").length, 1);

  const broken = fakeEngine({ full: FULL, refreshError: new Error("engine down") });
  const { store: storeBroken, state } = fakeStore();
  const failed = await runCatalogSync(broken.engine, storeBroken, { now: () => NOW });
  assert.equal(failed.error, "engine down");
  assert.equal((state() as { error: string }).error, "engine down");
});
