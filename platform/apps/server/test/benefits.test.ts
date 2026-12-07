import { test } from "node:test";
import assert from "node:assert/strict";
import { connectMagpieProvider, resolveBenefitEngine } from "../src/benefits.js";

const benefit = (over: Record<string, unknown> = {}) =>
  ({
    slug: "acme",
    provider: "Acme AI",
    baseUrl: "https://api.acme.ai/v1",
    apiKeyUrl: "",
    status: "ok",
    freeModels: 1,
    maxContext: null,
    protocols: [],
    tagline: "",
    fetchedAt: 0,
    ...over,
  }) as never;

const agent2api = (options: Array<{ id: string; label: string }>) =>
  ({ providerOptions: async () => options }) as never;

const magpie = (providers: Array<Record<string, unknown>>) =>
  ({ providerConfig: async () => ({ providers }) }) as never;

test("resolveBenefitEngine: 手动指定优先", async () => {
  assert.equal((await resolveBenefitEngine(agent2api([]), magpie([]), benefit(), "magpie")).engine, "magpie");
  assert.equal(
    (await resolveBenefitEngine(agent2api([{ id: "acme", label: "Acme AI" }]), magpie([]), benefit(), "agent2api"))
      .engine,
    "agent2api",
  );
});

test("resolveBenefitEngine: 有 Agent2API 原生 provider → agent2api（签到/任务只在那边）", async () => {
  const result = await resolveBenefitEngine(
    agent2api([{ id: "acme", label: "Acme AI" }]),
    magpie([]),
    benefit(),
    "auto",
  );
  assert.equal(result.engine, "agent2api");
});

test("resolveBenefitEngine: Magpie 已有同 id → 复用 magpie", async () => {
  const result = await resolveBenefitEngine(
    agent2api([]),
    magpie([{ id: "acme", name: "Acme", models: ["m1"] }]),
    benefit(),
    "auto",
  );
  assert.equal(result.engine, "magpie");
  assert.match(result.reason, /已有 provider/);
});

test("resolveBenefitEngine: 纯 key 默认进 Magpie key 池", async () => {
  const result = await resolveBenefitEngine(agent2api([]), magpie([]), benefit(), "auto");
  assert.equal(result.engine, "magpie");
  assert.match(result.reason, /key 池/);
});

test("resolveBenefitEngine: 共享通用词不算同一家（Kilo Code ≠ minimax-code）", async () => {
  const result = await resolveBenefitEngine(
    agent2api([]),
    magpie([{ id: "minimax-code", name: "MiniMax", models: ["m1"] }]),
    benefit({ slug: "kilo-code", provider: "Kilo Code" }),
    "auto",
  );
  // 仍然默认进 Magpie，但理由是「纯 key」，不是误判成「已有 provider」。
  assert.equal(result.engine, "magpie");
  assert.doesNotMatch(result.reason, /已有 provider/);
});

// ── connectBenefit：同 provider 追加轮换账号 vs 覆盖密钥 ─────────────────────

import { connectBenefit } from "../src/benefits.js";

const storeWith = (accounts: Array<Record<string, unknown>>) =>
  ({
    listBenefits: () => [benefit()],
    listAccounts: () => accounts,
  }) as never;

const a2aCustom = (over: Record<string, unknown> = {}) => {
  const calls: Record<string, unknown> = { created: [], updated: [] };
  const adapter = {
    providerOptions: async () => [],
    customProviders: async () => [{ id: "custom-x", baseUrl: "https://api.acme.ai/v1" }],
    createAccount: async (input: unknown) => {
      (calls.created as unknown[]).push(input);
      return { ok: true };
    },
    updateAccount: async (id: string, changes: unknown) => {
      (calls.updated as unknown[]).push({ id, changes });
      return { ok: true };
    },
    fetchCustomModels: async () => ({ models: [] }),
    setCustomModels: async () => ({ ok: true }),
    ...over,
  };
  return { adapter: adapter as never, calls };
};

const poolAccount = {
  engine: "agent2api",
  engineId: "acct-old",
  provider: "custom-x",
  name: "Acme AI",
  enabled: 1,
};

test("connectBenefit: mode=add 追加轮换账号，不覆盖旧密钥", async () => {
  const { adapter, calls } = a2aCustom();
  const result = await connectBenefit(storeWith([poolAccount]), adapter, magpie([]), {
    slug: "acme",
    token: "sk-new-key",
    engine: "agent2api",
    mode: "add",
  });
  assert.equal(result.mode, "custom-existing");
  assert.equal(result.added, true);
  assert.notEqual(result.updated, true);
  assert.equal((calls.updated as unknown[]).length, 0);
  const created = calls.created as Array<Record<string, unknown>>;
  assert.equal(created.length, 1);
  assert.equal(created[0].provider, "custom-x");
  assert.equal(created[0].apiKey, "sk-new-key");
  // 命名沿用「同名 + 序号」的约定：池里已有 1 个 → 新账号叫 2
  assert.equal(created[0].name, "Acme AI 2");
});

test("connectBenefit: 默认仍是更新密钥（覆盖既有账号）", async () => {
  const { adapter, calls } = a2aCustom();
  const result = await connectBenefit(storeWith([poolAccount]), adapter, magpie([]), {
    slug: "acme",
    token: "sk-new-key",
    engine: "agent2api",
  });
  assert.equal(result.updated, true);
  assert.notEqual(result.added, true);
  const updated = calls.updated as Array<{ id: string; changes: Record<string, unknown> }>;
  assert.equal(updated.length, 1);
  assert.equal(updated[0].id, "acct-old");
  assert.equal(updated[0].changes.apiKey, "sk-new-key");
  assert.equal((calls.created as unknown[]).length, 0);
});

test("connectBenefit: mode=add 但池里没有账号 → 走新建（不加序号）", async () => {
  const { adapter, calls } = a2aCustom();
  const result = await connectBenefit(storeWith([]), adapter, magpie([]), {
    slug: "acme",
    token: "sk-new-key",
    engine: "agent2api",
    mode: "add",
  });
  assert.equal(result.added, undefined);
  assert.equal(result.updated, false);
  const created = calls.created as Array<Record<string, unknown>>;
  assert.equal(created.length, 1);
  assert.equal(created[0].name, "Acme AI");
});

test("connectMagpieProvider: keys 以 KeyAccount 对象数组回写（字符串会让 Magpie 400 unmarshal）", async () => {
  const saved: Array<Record<string, unknown>> = [];
  const fake = {
    providerConfig: async () => ({
      providers: [
        { id: "acme", name: "Acme AI", keys: [{ key: "sk-existing-1111111111111111111111111111111" }, "sk-legacy-string-111111111111111111111"], models: ["m1"] },
      ],
    }),
    saveProvider: async (body: Record<string, unknown>) => {
      saved.push(body);
      return { ok: true };
    },
  } as never;
  const result = await connectMagpieProvider(
    fake,
    { name: "Acme AI", slug: "acme", baseUrl: "http://127.0.0.1:9/v1", token: "sk-new-2" },
    "regression",
  );
  assert.equal(result.engine, "magpie");
  assert.equal(saved.length, 1);
  const body = saved[0];
  assert.equal(
    body.chat,
    "http://127.0.0.1:9/v1",
    "chat 必须是端点 URL 字符串，bool 会让 Magpie 400 unmarshal",
  );
  assert.ok(Array.isArray(body.keys), "keys 必须是数组");
  assert.deepEqual(
    body.keys,
    [
      { key: "sk-existing-1111111111111111111111111111111" },
      { key: "sk-legacy-string-111111111111111111111" },
      { key: "sk-new-2" },
    ],
    "对象+legacy 字符串都归一成 KeyAccount 对象回写，新 key 去重追加",
  );
});

test("resolveBenefitEngine: agent2api 自定义 provider 按 host 匹配，更新密钥不再误投 Magpie", async () => {
  const agnesAdapter = {
    providerOptions: async () => [],
    customProviders: async () => [
      { id: "custom-agnes", name: "Agnes AI", baseUrl: "https://apihub.agnes-ai.com/v1" },
    ],
  } as never;
  const decided = await resolveBenefitEngine(
    agnesAdapter,
    magpie([]),
    benefit({ slug: "agnes-ai", provider: "Agnes AI", baseUrl: "https://apihub.agnes-ai.com/v1" }),
    "auto",
  );
  assert.equal(decided.engine, "agent2api");
  assert.match(decided.reason, /custom-agnes/);
});
