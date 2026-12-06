import { test } from "node:test";
import assert from "node:assert/strict";
import type { Agent2ApiAdapter } from "@coding-hub/engines";
import { DEFAULT_EXPIRY_PRIORITY_DAYS, RoutingPolicy, type RoutingPolicyOptions } from "../src/routing-policy.js";
import type { RoutingObservation } from "../src/routing-observations.js";

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;

interface FakeState {
  accounts: Array<Record<string, unknown>>;
  usage: Array<Record<string, unknown>>;
  models: Array<{ id: string }>;
  queues: Map<string, { ordered: Array<Record<string, unknown>>; blocked: Array<Record<string, unknown>> } | Error>;
  saved: Array<{ model: string; profile: Record<string, unknown> | null }>;
}

function fakeAdapter(state: FakeState): Agent2ApiAdapter {
  return {
    accountRecords: async () => state.accounts,
    usageResults: async () => state.usage.map((row) => ({ at: NOW, ...row })),
    models: async () => state.models,
    routingQueue: async (model: string) => {
      const queue = state.queues.get(model);
      if (queue instanceof Error) throw queue;
      return queue ?? { ordered: [], blocked: [] };
    },
    saveRoutingProfile: async (model: string, profile: Record<string, unknown> | null) => {
      state.saved.push({ model, profile });
    },
  } as unknown as Agent2ApiAdapter;
}

function setup(tracked: string[] = ["m1"]) {
  const state: FakeState = {
    accounts: [],
    usage: [],
    models: [{ id: "m1" }],
    queues: new Map(),
    saved: [],
  };
  const logs: string[] = [];
  const options: RoutingPolicyOptions = {
    enabled: false,
    expiryDays: 3,
    intervalMs: 30_000,
    spreadStrategy: "rotate",
    spreadSticky: "session",
    trackedModels: () => tracked,
  };
  const adapter = fakeAdapter(state);
  const policy = new RoutingPolicy(
    adapter,
    (level, message) => logs.push(`${level}:${message}`),
    options,
  );
  return { state, logs, policy, options, adapter };
}

function account(id: string, provider: string, enabled = true) {
  return { id, provider, displayName: id.toUpperCase(), enabled };
}

function pack(remain: number, expireAt: number | null) {
  return { remain, expireAt };
}

test("临期积分排前且关闭会话抢占，普通账号仍保留作备用", async () => {
  const { state, policy } = setup(["m1"]);
  state.accounts = [
    account("n1", "p1"),
    account("e2", "p2"),
    account("n3", "p2"),
  ];
  state.usage = [
    { id: "e2", usage: { credits: [pack(5, NOW + DAY)] } },
    { id: "n3", usage: { credits: [pack(5, NOW + 20 * DAY)] } },
  ];
  state.queues.set("m1", {
    ordered: [
      { id: "n1", provider: "p1", state: "usable" },
      { id: "e2", provider: "p2", state: "usable" },
      { id: "n3", provider: "p2", state: "usable" },
    ],
    blocked: [],
  });

  const snapshot = await policy.runNow();
  assert.equal(state.saved.length, 1);
  const [saved] = state.saved;
  assert.equal(saved?.model, "m1");
  assert.deepEqual(saved?.profile?.excludedAccounts, []);
  assert.equal(saved?.profile?.strategy, "order");
  assert.deepEqual(saved?.profile?.accountOrder, { p2: ["e2"] });
  assert.deepEqual(saved?.profile?.providers, ["p2", "p1"]);
  assert.equal(saved?.profile?.sticky, "off");
  assert.equal(snapshot.models[0]?.excluded, 0);
  assert.equal(snapshot.models[0]?.expiring, 1);
  assert.equal(snapshot.mode, "expiry");
});

test("临期账号并发已满：不作为临期档队首，正常备用账号仍参与", async () => {
  const { state, policy } = setup(["m1"]);
  state.accounts = [account("e1", "p1"), account("n1", "p1")];
  state.usage = [{ id: "e1", usage: { credits: [pack(5, NOW + DAY)] } }];
  state.queues.set("m1", {
    ordered: [{ id: "n1", provider: "p1", state: "usable" }],
    blocked: [{ id: "e1", provider: "p1", state: "concurrency" }],
  });

  const snapshot = await policy.runNow();
  assert.equal(state.saved.length, 1);
  const [saved] = state.saved;
  assert.equal(saved?.profile?.strategy, "rotate");
  assert.deepEqual(saved?.profile?.excludedAccounts, []);
  assert.deepEqual(saved?.profile?.accountOrder, {});
  assert.equal(snapshot.models[0]?.strategy, "rotate");
  assert.equal(snapshot.models[0]?.expiring, 0);
  assert.equal(snapshot.mode, "spread");
});

test("routingQueue 全部失败：上报 error 而不是空的成功，恢复后自动重跑", async () => {
  const tracked = ["m1", "m2"];
  const { state, policy } = setup(tracked);
  state.accounts = [account("a1", "p1")];
  state.models = [{ id: "m1" }, { id: "m2" }];
  state.queues.set("m1", new Error("queue offline"));
  state.queues.set("m2", new Error("queue offline"));

  const failed = await policy.runNow();
  assert.equal(state.saved.length, 0);
  assert.equal(failed.mode, "error");
  assert.match(failed.lastError ?? "", /全部读取失败/);
  assert.equal(failed.queueFailed, 2);
  assert.equal(failed.scopeSize, 2);
  // 失败评估不得当作事实缓存：额度/账号快照可复用，但同轮立即重跑仍会
  // 重新读取队列，而不是把失败当成成功跳过。
  const retried = await policy.runNow();
  assert.equal(retried.mode, "error");

  state.queues.set("m1", { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });
  state.queues.set("m2", { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });
  const recovered = await policy.runNow();
  assert.equal(recovered.lastError, null);
  assert.equal(recovered.queueFailed, 0);
  assert.equal(recovered.mode, "spread");
  assert.equal(state.saved.length, 2);
});

test("routingQueue 部分失败：成功的模型照常下发，失败数可观测且下轮恢复", async () => {
  const tracked = ["m1", "m2"];
  const { state, logs, policy } = setup(tracked);
  state.accounts = [account("a1", "p1")];
  state.models = [{ id: "m1" }, { id: "m2" }];
  state.queues.set("m1", new Error("queue offline"));
  state.queues.set("m2", { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });

  const partial = await policy.runNow();
  assert.equal(partial.lastError, null);
  assert.equal(partial.queueFailed, 1);
  assert.equal(partial.scopeSize, 2);
  assert.deepEqual(state.saved.map((item) => item.model), ["m2"]);
  assert.ok(logs.some((line) => line.includes("1/2 个模型候选队列读取失败")));

  state.queues.set("m1", { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });
  const recovered = await policy.runNow();
  assert.equal(recovered.queueFailed, 0);
  assert.deepEqual(state.saved.map((item) => item.model), ["m2", "m1"]);
});

test("单模型准备不会覆盖最近整轮扫描的失败计数和范围", async () => {
  const { state, policy, options } = setup(["m1", "m2"]);
  options.enabled = true;
  state.accounts = [account("a1", "p1")];
  state.usage = [{ id: "a1", usage: { credits: [pack(5, NOW + DAY)] } }];
  state.models = [{ id: "m1" }, { id: "m2" }, { id: "m3" }];
  state.queues.set("m1", new Error("queue offline"));
  for (const model of ["m2", "m3"]) {
    state.queues.set(model, { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });
  }
  await policy.runNow();
  assert.equal(policy.snapshot().queueFailed, 1);
  assert.equal(await policy.prepareModel("m3"), true);
  assert.deepEqual(state.saved.map((item) => item.model), ["m2", "m3"]);
  assert.equal(policy.snapshot().queueFailed, 1);
  assert.equal(policy.snapshot().scopeSize, 2);
});

test("跨 provider 临期顺序：最早到期的 provider 排前，正常账号仍保留", async () => {
  const { state, policy } = setup(["m1"]);
  state.accounts = [account("n1", "p1"), account("e1", "p1"), account("e2", "p2")];
  state.usage = [
    { id: "e1", usage: { credits: [pack(5, NOW + 2 * DAY)] } },
    { id: "e2", usage: { credits: [pack(5, NOW + DAY)] } },
  ];
  state.queues.set("m1", {
    ordered: [
      { id: "n1", provider: "p1", state: "usable" },
      { id: "e1", provider: "p1", state: "usable" },
      { id: "e2", provider: "p2", state: "usable" },
    ],
    blocked: [],
  });

  const snapshot = await policy.runNow();
  const [saved] = state.saved;
  assert.equal(saved?.profile?.strategy, "order");
  assert.deepEqual(saved?.profile?.accountOrder, { p2: ["e2"], p1: ["e1"] });
  assert.deepEqual(saved?.profile?.providers, ["p2", "p1"]);
  assert.deepEqual(saved?.profile?.excludedAccounts, []);
  assert.equal(snapshot.models[0]?.expiring, 2);
});

test("临期账号并发满但另一个临期可用：只把可用临期排前，正常账号仍作溢出", async () => {
  const { state, policy } = setup(["m1"]);
  state.accounts = [account("e1", "p1"), account("e2", "p1"), account("n1", "p1")];
  state.usage = [
    { id: "e1", usage: { credits: [pack(5, NOW + DAY)] } },
    { id: "e2", usage: { credits: [pack(5, NOW + 2 * DAY)] } },
  ];
  state.queues.set("m1", {
    ordered: [
      { id: "e2", provider: "p1", state: "usable" },
      { id: "n1", provider: "p1", state: "usable" },
    ],
    blocked: [{ id: "e1", provider: "p1", state: "concurrency" }],
  });

  const snapshot = await policy.runNow();
  const [saved] = state.saved;
  assert.equal(saved?.profile?.strategy, "order");
  assert.deepEqual(saved?.profile?.accountOrder, { p1: ["e2"] });
  assert.deepEqual(saved?.profile?.excludedAccounts, []);
  assert.equal(snapshot.models[0]?.expiring, 1);
  assert.equal(snapshot.mode, "expiry");
});

test("临期余额用完后恢复会话粘性，不重复下发相同配置", async () => {
  const { state, policy } = setup();
  state.accounts = [account("e1", "p1"), account("n1", "p1")];
  state.usage = [{ id: "e1", usage: { credits: [pack(5, NOW + DAY)] } }];
  state.queues.set("m1", {
    ordered: [{ id: "n1", provider: "p1" }, { id: "e1", provider: "p1" }], blocked: [],
  });
  await policy.runNow();
  await policy.runNow();
  assert.equal(state.saved.length, 1);
  assert.equal(state.saved[0]?.profile?.sticky, "off");
  state.usage = [{ id: "e1", usage: { credits: [pack(0, NOW + DAY)] } }];
  const snapshot = await policy.runNow();
  assert.equal(state.saved.length, 2);
  assert.equal(state.saved[1]?.profile?.strategy, "rotate");
  assert.equal(state.saved[1]?.profile?.sticky, "session");
  assert.deepEqual(state.saved[1]?.profile?.excludedAccounts, []);
  assert.equal(snapshot.mode, "spread");
});

test("只将未来到期且有真实余额的有限积分包识别为临期，不混用 token/套餐重置日期", async () => {
  const { state, policy } = setup();
  const ids = ["real", "empty", "unknown", "expired", "rolling", "unlimited", "snapshot", "record", "daily", "reset", "disabled"];
  state.accounts = ids.map((id) => account(id, "p1", id !== "disabled"));
  state.usage = [
    { id: "real", usage: { credits: [pack(5, NOW + DAY)] } },
    { id: "empty", usage: { credits: [pack(0, NOW + DAY)], available: 100 } },
    { id: "unknown", usage: { credits: [{ expireAt: NOW + DAY }] } },
    { id: "expired", usage: { credits: [pack(5, NOW - DAY)] } },
    { id: "rolling", usage: { credits: [{ ...pack(5, NOW + DAY), rolling: true }] } },
    { id: "unlimited", usage: { credits: [{ ...pack(5, NOW + DAY), total: -1 }] } },
    { id: "snapshot", usage: { credits: [{ ...pack(5, NOW + DAY), snapshot: true }] } },
    { id: "record", usage: { credits: [{ ...pack(5, NOW + DAY), record: true }] } },
    { id: "daily", usage: { credits: [{ ...pack(5, NOW + DAY), daily: true }] } },
    { id: "reset", usage: { available: 100, windows: [{ resetsAt: NOW + DAY }], subscription: { expireAt: NOW + DAY } } },
    { id: "disabled", usage: { credits: [pack(5, NOW + DAY)] } },
  ];
  state.queues.set("m1", { ordered: ids.map((id) => ({ id, provider: "p1" })), blocked: [] });
  const snapshot = await policy.runNow();
  assert.deepEqual(snapshot.expiring.map((item) => item.id), ["real"]);
  assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["real"] });
});

test("首个请求先配置未进入历史流量的新模型，并发请求合并且保持其他模型状态", async () => {
  const { state, policy } = setup();
  policy.options.enabled = true;
  const model = "Doubao-Seed-2.1-Pro/Code/Evolving";
  state.models.push({ id: model });
  state.accounts = [account("e1", "trae")];
  state.usage = [{ id: "e1", usage: { credits: [pack(499, NOW + DAY)] } }];
  const queue = { ordered: [{ id: "e1", provider: "trae", state: "usable" }], blocked: [] };
  state.queues.set("m1", queue);
  state.queues.set(model, queue);
  await policy.runNow();
  assert.deepEqual(state.saved.map((item) => item.model), ["m1"]);
  const results = await Promise.all(Array.from({ length: 8 }, () => policy.prepareModel(model)));
  assert.deepEqual(results, Array(8).fill(true));
  assert.deepEqual(state.saved.map((item) => item.model), ["m1", model.toLowerCase()]);
  assert.deepEqual(state.saved[1]?.profile?.accountOrder, { trae: ["e1"] });
  assert.equal(state.saved[1]?.profile?.sticky, "off");
  assert.deepEqual(policy.snapshot().models.map((item) => item.model).sort(), [model, "m1"].sort());
  assert.equal(await policy.prepareModel(model.toLowerCase()), true);
  assert.equal(state.saved.length, 2);
});

test("策略关闭、未知模型与写入失败均不宣称已获得临期优先", async () => {
  const { state, policy } = setup();
  state.accounts = [account("e1", "p1")];
  state.usage = [{ id: "e1", usage: { credits: [pack(5, NOW + DAY)] } }];
  state.queues.set("m1", { ordered: [{ id: "e1", provider: "p1" }], blocked: [] });
  assert.equal(await policy.prepareModel("m1"), false);
  policy.options.enabled = true;
  assert.equal(await policy.prepareModel("unknown"), false);
  assert.equal(state.saved.length, 0);
  const adapter = fakeAdapter(state);
  let writes = 0;
  adapter.saveRoutingProfile = async () => { writes += 1; throw new Error("profile limit reached"); };
  const rejected = new RoutingPolicy(adapter, () => {}, policy.options);
  assert.equal(await rejected.prepareModel("m1"), false);
  assert.equal(await rejected.prepareModel("m1"), false);
  assert.equal(writes, 1);
  assert.notEqual(rejected.snapshot().mode, "expiry");
});

test("默认七天窗口覆盖三天外真实积分，显式三天配置仍有效", async () => {
  const { state, policy } = setup();
  state.accounts = [account("e1", "trae")];
  state.usage = [{ id: "e1", usage: { credits: [pack(499, NOW + 4 * DAY)] } }];
  state.queues.set("m1", { ordered: [{ id: "e1", provider: "trae" }], blocked: [] });
  assert.equal(DEFAULT_EXPIRY_PRIORITY_DAYS, 7);
  assert.equal((await policy.runNow()).mode, "spread");
  policy.options.expiryDays = DEFAULT_EXPIRY_PRIORITY_DAYS;
  assert.equal((await policy.runNow()).mode, "expiry");
  assert.equal(state.saved.at(-1)?.profile?.sticky, "off");
});

function observation(accountId: string, overrides: Partial<RoutingObservation> = {}): RoutingObservation {
  return {
    accountId, model: "m1", requests: 10, successes: 10, errors: 0,
    credentialErrors: 0, capacityErrors: 0, firstResponseSamples: 10, speedSamples: 10,
    avgFirstResponseMs: 1000, tokensPerSecond: 40, lastUsedAt: NOW,
    ...overrides,
  };
}

function performancePool() {
  const context = setup();
  context.state.accounts = [account("early", "p1"), account("later", "p1"), account("normal", "p1")];
  context.state.usage = [
    { id: "early", usage: { credits: [pack(5, NOW + DAY)] } },
    { id: "later", usage: { credits: [pack(5, NOW + 2 * DAY)] } },
  ];
  context.state.queues.set("m1", {
    ordered: context.state.accounts.map((item) => ({ id: item.id, provider: "p1", state: "usable" })),
    blocked: [],
  });
  return context;
}

/** A pool with nobody expiring: the model stays in the rotation branch. */
function spreadPool() {
  const context = setup();
  context.state.accounts = [account("a1", "p1"), account("a2", "p1"), account("a3", "p1")];
  context.state.queues.set("m1", {
    ordered: context.state.accounts.map((item) => ({ id: item.id, provider: "p1", state: "usable" })),
    blocked: [],
  });
  return context;
}

test("临期是首位：达到底线后，较慢但更早到期的账号必须排在更快账号前", async () => {
  const { state, policy, options } = performancePool();
  options.observations = () => ({ available: true, note: null, rows: [
    observation("early", { avgFirstResponseMs: 10_000, tokensPerSecond: 40, successes: 8, errors: 2 }),
    observation("later", { avgFirstResponseMs: 50, tokensPerSecond: 200 }),
    observation("normal", { avgFirstResponseMs: 1, tokensPerSecond: 500 }),
  ] });
  const snapshot = await policy.runNow();
  assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["early", "later"] });
  assert.equal(snapshot.models[0]?.expiring, 2);
  assert.equal(snapshot.models[0]?.guarded, 0);
  assert.equal(snapshot.models[0]?.assessments?.[0]?.state, "pass");
});

test("明显低于底线的临期账号只撤销优先，不排除；其他临期仍先于普通账号", async () => {
  const { state, policy, options } = performancePool();
  options.observations = () => ({ available: true, note: null, rows: [
    observation("early", { successes: 3, errors: 7 }), observation("later"), observation("normal"),
  ] });
  const snapshot = await policy.runNow();
  assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["later", "normal"] });
  assert.deepEqual(state.saved[0]?.profile?.excludedAccounts, []);
  assert.equal(snapshot.models[0]?.expiring, 1);
  assert.equal(snapshot.models[0]?.guarded, 1);
  assert.match(snapshot.models[0]?.assessments?.[0]?.reasons.join() ?? "", /成功率/);
});

test("默认吞吐底线为40：39.99撤销优先，40及以上通过", async () => {
  for (const [tokensPerSecond, expected] of [[39.99, "degraded"], [40, "pass"], [40.01, "pass"]] as const) {
    const { policy, options } = performancePool();
    options.observations = () => ({ available: true, note: null, rows: [observation("early", { tokensPerSecond })] });
    const snapshot = await policy.runNow();
    assert.equal(snapshot.performance.minTokensPerSecond, 40);
    assert.equal(snapshot.models[0]?.assessments?.find((item) => item.accountId === "early")?.state, expected);
  }
});

test("首响应与生成速度各有底线，但不对合格账号按速度排名", async () => {
  for (const overrides of [{ avgFirstResponseMs: 30_000 }, { tokensPerSecond: 2 }]) {
    const { state, policy, options } = performancePool();
    options.observations = () => ({ available: true, note: null, rows: [observation("early", overrides)] });
    const snapshot = await policy.runNow();
    assert.equal(snapshot.models[0]?.guarded, 1);
    assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["later", "normal"] });
    assert.deepEqual(state.saved[0]?.profile?.excludedAccounts, []);
  }
});

test("无生成样本也不能掩盖实测慢首响应，两个速度底线分别检查", async () => {
  for (const minTokensPerSecond of [0, 40]) {
    const { state, policy, options } = performancePool();
    options.performance = { minTokensPerSecond };
    options.observations = () => ({ available: true, note: null, rows: [
      observation("early", { firstResponseSamples: 10, avgFirstResponseMs: 30_000, speedSamples: 0, tokensPerSecond: null }),
    ] });
    const snapshot = await policy.runNow();
    assert.equal(snapshot.models[0]?.assessments?.[0]?.state, "degraded");
    assert.match(snapshot.models[0]?.assessments?.[0]?.reasons.join() ?? "", /首响应/);
    assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["later", "normal"] });
    assert.deepEqual(state.saved[0]?.profile?.excludedAccounts, []);
  }
});

test("仅首响应底线不要求生成样本，但仍要求足量首响应样本", async () => {
  for (const [firstResponseSamples, avgFirstResponseMs, expected] of [
    [10, 1_000, "pass"],
    [4, 30_000, "unverified"],
  ] as const) {
    const { state, policy, options } = performancePool();
    options.performance = { minTokensPerSecond: 0 };
    options.observations = () => ({ available: true, note: null, rows: [
      observation("early", { firstResponseSamples, avgFirstResponseMs, speedSamples: 0, tokensPerSecond: null }),
    ] });
    const snapshot = await policy.runNow();
    assert.equal(snapshot.models[0]?.assessments?.[0]?.state, expected);
    assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["early", "later"] });
  }
});

test("样本不足、速度未知或观测不可用均保留临期优先，不伪装为已验证", async () => {
  for (const rows of [
    [],
    [observation("early", { requests: 1, successes: 0, errors: 1, speedSamples: 0 })],
    [observation("early", { speedSamples: 0, avgFirstResponseMs: null, tokensPerSecond: null })],
    [observation("early", { lastUsedAt: NOW - 2 * DAY })],
    [observation("early", { model: "different-model", successes: 0, errors: 10 })],
  ]) {
    const { state, policy, options } = performancePool();
    options.observations = () => ({ available: true, note: null, rows });
    const snapshot = await policy.runNow();
    assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["early", "later"] });
    assert.equal(snapshot.models[0]?.assessments?.[0]?.state, "unverified");
  }
  const { state, policy, options } = performancePool();
  options.observations = () => { throw new Error("database busy"); };
  const snapshot = await policy.runNow();
  assert.equal(snapshot.performance?.available, false);
  assert.equal(snapshot.lastError, null);
  assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["early", "later"] });
});

test("显式关闭速度底线后，无速度样本也可按调用稳定性通过底线", async () => {
  const { state, policy, options } = performancePool();
  options.performance = { minSamples: 5, maxFirstResponseMs: 0, minTokensPerSecond: 0 };
  options.observations = () => ({ available: true, note: null, rows: [
    observation("early", { requests: 10, successes: 8, errors: 2, speedSamples: 0, avgFirstResponseMs: null, tokensPerSecond: null }),
  ] });
  const snapshot = await policy.runNow();
  assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["early", "later"] });
  assert.equal(snapshot.models[0]?.assessments?.find((item) => item.accountId === "early")?.state, "pass");
});

test("所有账号均不达底线时仍保留候选池，不把观测当成硬熔断", async () => {
  const { state, policy, options } = performancePool();
  options.observations = () => ({ available: true, note: null, rows: [
    observation("early", { successes: 0, errors: 10 }),
    observation("later", { successes: 0, errors: 10 }),
    observation("normal", { successes: 0, errors: 10 }),
  ] });
  const snapshot = await policy.runNow();
  assert.equal(snapshot.models[0]?.guarded, 3);
  assert.equal(snapshot.models[0]?.expiring, 0);
  assert.deepEqual(state.saved[0]?.profile?.excludedAccounts, []);
  assert.equal(state.saved[0]?.profile?.strategy, "rotate");
});

test("降级账号被摘出轮转，但健康账号仍均摊，不退回单账号独占", async () => {
  // Regression: a single degraded account used to switch the whole model to
  // `order`, where the engine's head account takes every request and the
  // rest of the pool idles. The floor must now cost only the offending
  // account its traffic.
  const { state, policy, options } = spreadPool();
  options.observations = () => ({ available: true, note: null, rows: [
    observation("a1", { tokensPerSecond: 2 }),
    observation("a2"),
    observation("a3"),
  ] });
  const snapshot = await policy.runNow();
  assert.equal(snapshot.models[0]?.strategy, "rotate");
  assert.equal(snapshot.models[0]?.excluded, 1);
  assert.deepEqual(state.saved[0]?.profile?.excludedAccounts, ["a1"]);
  // No pinned order: the engine keeps rotating over the healthy accounts.
  assert.deepEqual(state.saved[0]?.profile?.accountOrder, {});
  assert.deepEqual(state.saved[0]?.profile?.providers, []);
});

test("降级账号不因排除而失去兜底：人工优先仍可指向它", async () => {
  const { state, policy, options } = spreadPool();
  options.observations = () => ({ available: true, note: null, rows: [
    observation("a1", { tokensPerSecond: 2 }),
    observation("a2"),
    observation("a3"),
  ] });
  // A manually preferred account wins over the floor: the operator asked for
  // it explicitly, so it must not be excluded by an automated measurement.
  const preferred = await policy.setPreferredAccount("a1");
  assert.equal(preferred.models[0]?.preferredAccountId, "a1");
  assert.equal(state.saved.at(-1)?.profile?.strategy, "order");
  assert.deepEqual(state.saved.at(-1)?.profile?.excludedAccounts, []);
  assert.deepEqual(state.saved.at(-1)?.profile?.accountOrder, { p1: ["a1", "a2", "a3"] });
});

test("观测恢复后降级账号自动回到轮转池", async () => {
  const { state, policy, options } = spreadPool();
  let slow = true;
  options.observations = () => ({ available: true, note: null, rows: [
    observation("a1", { tokensPerSecond: slow ? 2 : 40 }),
    observation("a2"),
    observation("a3"),
  ] });
  await policy.runNow();
  assert.deepEqual(state.saved[0]?.profile?.excludedAccounts, ["a1"]);
  slow = false;
  await policy.runNow();
  assert.deepEqual(state.saved.at(-1)?.profile?.excludedAccounts, []);
  assert.equal(state.saved.at(-1)?.profile?.strategy, "rotate");
});

test("观测恢复后自动重获临期优先，重复观测不重复下发", async () => {
  const { state, policy, options } = performancePool();
  let slow = true;
  options.observations = () => ({ available: true, note: null, rows: [
    observation("early", { tokensPerSecond: slow ? 2 : 40 }), observation("later"), observation("normal"),
  ] });
  await policy.runNow();
  await policy.runNow();
  assert.equal(state.saved.length, 1);
  slow = false;
  await policy.runNow();
  assert.equal(state.saved.length, 2);
  assert.deepEqual(state.saved[1]?.profile?.accountOrder, { p1: ["early", "later"] });
});

test("队列与账号的 provider 不一致时不按错误分组授予临期优先", async () => {
  const { state, policy } = performancePool();
  const queue = state.queues.get("m1");
  assert.ok(queue && !(queue instanceof Error));
  queue.ordered[0]!.provider = "queue-provider";
  const snapshot = await policy.runNow();
  assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["later"] });
  assert.deepEqual(state.saved[0]?.profile?.providers, ["p1", "queue-provider"]);
  assert.equal(snapshot.models[0]?.assessments?.some((item) => item.accountId === "early"), false);
  assert.deepEqual(state.saved[0]?.profile?.excludedAccounts, []);
});

test("额度未知、失败、陈旧与无效时间均不认定耗尽，也不获得虚假的临期优先", async () => {
  const invalid: Array<Record<string, unknown> | null> = [
    null,
    { usage: null },
    { usage: { credits: [pack(5, NOW + DAY)] }, error: "unavailable" },
    { usage: { error: "unavailable", credits: [pack(5, NOW + DAY)] } },
    { usage: { credits: [pack(5, NOW + DAY)] }, at: undefined },
    { usage: { credits: [pack(5, NOW + DAY)] }, at: NOW + DAY },
    { usage: { credits: [pack(5, NOW + DAY)] }, at: NOW - 2 * DAY },
    { usage: { credits: [pack(5, NOW + DAY)] }, at: NOW, lastSuccessAt: NOW - 2 * DAY },
    { usage: { credits: [pack(Number.NaN, NOW + DAY)] } },
  ];
  for (const row of invalid) {
    const { state, policy } = performancePool();
    state.usage = state.usage.filter((item) => item.id !== "early");
    if (row) state.usage.push({ id: "early", ...row });
    const snapshot = await policy.runNow();
    assert.equal(snapshot.expiring.some((item) => item.id === "early"), false);
    assert.ok(snapshot.creditWarnings?.some((item) => item.accountId === "early"));
    assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["later"] });
    assert.deepEqual(state.saved[0]?.profile?.excludedAccounts, []);
    assert.equal(snapshot.models[0]?.excluded, 0);
  }
});

test("额度成功快照恢复后重获临期优先，时效阈值可配置", async () => {
  const { state, policy, options } = performancePool();
  options.creditMaxAgeMs = 60_000;
  const early = state.usage.find((item) => item.id === "early")!;
  early.at = NOW - 120_000;
  await policy.runNow();
  assert.deepEqual(state.saved[0]?.profile?.accountOrder, { p1: ["later"] });
  early.at = Date.now();
  const restored = await policy.runNow();
  assert.deepEqual(state.saved[1]?.profile?.accountOrder, { p1: ["early", "later"] });
  assert.equal(restored.creditWarnings?.some((item) => item.accountId === "early"), false);
});

test("首请求打断长周期扫描：仅当前批次继续，准备真实请求模型后不再开启新批次", async () => {
  const { state, policy, adapter } = setup(["m1", "m2", "m3", "m4", "m5", "m6"]);
  policy.options.enabled = true;
  state.models = ["m1", "m2", "m3", "m4", "m5", "m6", "new/model"].map((id) => ({ id }));
  state.accounts = [account("e1", "trae")];
  state.usage = [{ id: "e1", usage: { credits: [pack(5, NOW + DAY)] } }];
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const queued: string[] = [];
  adapter.routingQueue = async (model) => {
    queued.push(model);
    if (model === "m1") {
      entered();
      await blocked;
    }
    return { ordered: [{ id: "e1", provider: "trae" }], blocked: [] };
  };
  const sweep = policy.runNow();
  await started;
  const first = policy.prepareModel("new/model");
  release();
  await sweep;
  assert.equal(await first, true);
  // 首批 m1..m4 已在途照常完成；prepare 到达后不再开启第二批（m5、m6），
  // 由 prepare 自己读取 new/model。等待上界 = 当前批次（4 个队列读取）。
  assert.deepEqual(queued.slice(0, 4).sort(), ["m1", "m2", "m3", "m4"]);
  assert.equal(queued.at(-1), "new/model");
  assert.equal(queued.length, 5);
  assert.deepEqual(
    policy.snapshot().models.map((item) => item.model).sort(),
    ["m1", "m2", "m3", "m4", "new/model"].sort(),
  );
});

// ── 吞吐优化回归：共享快照 / 批次并行 / 失效 / 失败恢复 ───────────────

/**
 * 可计数的假适配器：记录各端点读取次数与队列读取并发峰值。
 * 包装时先捕获原方法，避免 wrapper 调用自身造成递归。
 */
function countingAdapter(state: FakeState) {
  const adapter = fakeAdapter(state);
  const reads = { accounts: 0, usage: 0, models: 0, queues: 0 };
  let queueConcurrent = 0;
  let queuePeak = 0;
  const readAccounts = adapter.accountRecords.bind(adapter);
  adapter.accountRecords = async () => {
    reads.accounts += 1;
    return readAccounts();
  };
  const readUsage = adapter.usageResults.bind(adapter);
  adapter.usageResults = async () => {
    reads.usage += 1;
    return readUsage();
  };
  const readModels = adapter.models.bind(adapter);
  adapter.models = async () => {
    reads.models += 1;
    return readModels();
  };
  const readQueue = adapter.routingQueue.bind(adapter);
  adapter.routingQueue = async (model: string) => {
    reads.queues += 1;
    queueConcurrent += 1;
    queuePeak = Math.max(queuePeak, queueConcurrent);
    try {
      return await readQueue(model);
    } finally {
      queueConcurrent -= 1;
    }
  };
  return { adapter, reads, peak: () => queuePeak };
}

function countingSetup(tracked: string[], modelIds: string[], overrides: Partial<RoutingPolicyOptions> = {}) {
  const state: FakeState = {
    accounts: [account("a1", "p1")],
    usage: [{ id: "a1", usage: { credits: [pack(5, NOW + DAY)] } }],
    models: modelIds.map((id) => ({ id })),
    queues: new Map(),
    saved: [],
  };
  for (const id of modelIds) {
    state.queues.set(id, { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });
  }
  const { adapter, reads, peak } = countingAdapter(state);
  const logs: string[] = [];
  const policy = new RoutingPolicy(
    adapter,
    (level, message) => logs.push(`${level}:${message}`),
    {
      enabled: true,
      expiryDays: 3,
      intervalMs: 30_000,
      spreadStrategy: "rotate",
      spreadSticky: "session",
      trackedModels: () => tracked,
      ...overrides,
    },
  );
  return { state, policy, adapter, logs, reads, peak };
}

test("整池只读一次：连续/并行 prepare 不同模型共享同一份账号/额度/模型快照", async () => {
  const ids = ["model-0", "model-1", "model-2", "model-3", "model-4"];
  const { state, policy, reads } = countingSetup(ids, ids);
  assert.equal(await policy.prepareModel("model-0"), true);
  assert.equal(await policy.prepareModel("model-1"), true);
  await Promise.all([
    policy.prepareModel("model-2"),
    policy.prepareModel("model-3"),
    policy.prepareModel("model-4"),
  ]);
  assert.equal(state.saved.length, 5);
  assert.equal(reads.accounts, 1);
  assert.equal(reads.usage, 1);
  assert.equal(reads.models, 1);
  assert.equal(reads.queues, 5);
});

test("TTL 内共享快照；TTL 过期后下一次评估重新读取整池", async () => {
  const ids = ["model-0", "model-1"];
  const { policy, reads } = countingSetup(ids, ids);
  await policy.prepareModel("model-0");
  assert.equal(reads.accounts, 1);
  await policy.prepareModel("model-1");
  assert.equal(reads.accounts, 1, "TTL 内不同模型共享同一份快照");
  const ttl = policy.options.intervalMs;
  const original = Date.now;
  try {
    Date.now = () => original() + ttl + 1_000;
    await policy.prepareModel("model-1");
    assert.equal(reads.accounts, 2, "TTL 过期后下一次评估重新读取整池");
  } finally {
    Date.now = original;
  }
});

test("runNow 强制刷新绕过 TTL，手动刷新总是重新读取整池", async () => {
  const ids = ["model-0"];
  const { policy, reads } = countingSetup(ids, ids);
  await policy.runNow();
  assert.equal(reads.accounts, 1);
  await policy.runNow();
  assert.equal(reads.accounts, 2, "手动刷新必须重新读取整池");
});

test("invalidate()：旧在途整池读取不得下发、回填缓存或重新授予临期", async () => {
  const ids = ["model-0"];
  const { state, policy, adapter, reads } = countingSetup(ids, ids);
  let started!: () => void;
  let release!: () => void;
  const fleetStarted = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const readAccounts = adapter.accountRecords.bind(adapter);
  adapter.accountRecords = async () => {
    started();
    await gate;
    return readAccounts();
  };
  const first = policy.prepareModel("model-0");
  await fleetStarted;
  state.usage = [];
  policy.invalidate();
  release();
  assert.equal(await first, false, "失效前的评估不能在返回后重新授予临期");
  assert.equal(state.saved.length, 0, "旧快照不能继续下发配置");
  assert.equal(await policy.prepareModel("model-0"), false);
  assert.equal(reads.accounts, 2, "普通 prepare 必须立即重读，不依赖 runNow 强刷掩盖陈旧回填");
  assert.equal(state.saved[0]?.profile?.strategy, "rotate");
});

test("额度时效按实际评估时间老化：快照年龄从读取时刻起算", async () => {
  const ids = ["model-0"];
  const { state, policy } = countingSetup(ids, ids);
  policy.options.creditMaxAgeMs = 120_000;
  const row = state.usage[0]!;
  const early = Date.now();
  row.at = early;
  await policy.runNow();
  assert.equal(policy.snapshot().expiring.length, 1, "新读取的额度在时效阈值内");
  const original = Date.now;
  try {
    Date.now = () => early + 130_000;
    await policy.runNow();
    assert.equal(policy.snapshot().expiring.length, 0, "额度时效必须从实际评估时间起算");
    assert.ok(policy.snapshot().creditWarnings?.some((item) => item.accountId === "a1"));
  } finally {
    Date.now = original;
  }
});

test("队列全失败不被缓存为成功：恢复后立即重试并恢复下发", async () => {
  const ids = ["m-a", "m-b"];
  const { state, policy } = countingSetup(ids, ids);
  state.queues.set("m-a", new Error("queue offline"));
  state.queues.set("m-b", new Error("queue offline"));
  const failed = await policy.runNow();
  assert.equal(failed.mode, "error");
  state.queues.set("m-a", { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });
  state.queues.set("m-b", { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });
  const recovered = await policy.runNow();
  assert.equal(recovered.mode, "expiry");
  assert.equal(state.saved.length, 2);
});

test("批次上限：500 个模型全部被读取，队列并发峰值不超过 4", async () => {
  const ids = Array.from({ length: 500 }, (_unused, index) => `model-${index}`);
  const { state, policy, adapter, reads, peak } = countingSetup(ids, ids);
  // 假适配器必须真正异步（至少一个微任务让出），否则并发峰值恒为 1。
  const readQueue = adapter.routingQueue.bind(adapter);
  let innerConcurrent = 0;
  let innerPeak = 0;
  adapter.routingQueue = async (model: string) => {
    innerConcurrent += 1;
    innerPeak = Math.max(innerPeak, innerConcurrent);
    try {
      return await readQueue(model);
    } finally {
      innerConcurrent -= 1;
    }
  };
  const snapshot = await policy.runNow();
  assert.equal(snapshot.scopeSize, 500);
  assert.equal(reads.queues, 500);
  assert.equal(state.saved.length, 500);
  assert.ok(peak() <= 4, `队列并发峰值必须 <=4，实测 ${peak()}`);
  assert.ok(innerPeak >= 2, `异步队列读取应出现并行，实测峰值 ${innerPeak}`);
});

test("批次内部分失败：成功模型照常下发，失败计入 queueFailed", async () => {
  const ids = ["m-a", "m-b", "m-c", "m-d"];
  const { state, policy } = countingSetup(ids, ids);
  state.queues.set("m-b", new Error("queue offline"));
  state.queues.set("m-d", new Error("queue offline"));
  const snapshot = await policy.runNow();
  assert.equal(snapshot.queueFailed, 2);
  assert.equal(snapshot.scopeSize, 4);
  assert.deepEqual(state.saved.map((item) => item.model).sort(), ["m-a", "m-c"].sort());
});

test("批次让出：批次间有 prepare 等待时不再开启新批次，模型状态合并保留旧条目", async () => {
  const ids = ["m-0", "m-1", "m-2", "m-3", "m-4"];
  const { state, policy, adapter } = countingSetup(ids, ids);
  const tracks: string[] = [];
  const readQueue = adapter.routingQueue.bind(adapter);
  adapter.routingQueue = async (model: string) => {
    tracks.push(model);
    return readQueue(model);
  };
  const sweep = policy.runNow();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const first = policy.prepareModel("m-4");
  await sweep;
  await first;
  // 首批 4 个照常完成；第二批因 prepare 等待而让出，由 prepare 自己读取 m-4。
  assert.equal(tracks.length, 5);
  assert.deepEqual(tracks.slice(0, 4).sort(), ["m-0", "m-1", "m-2", "m-3"].sort());
  assert.equal(tracks.at(-1), "m-4");
  assert.deepEqual(state.saved.map((item) => item.model).sort(), ["m-0", "m-1", "m-2", "m-3", "m-4"].sort());
});

test("串行写：批次并行只作用于队列读取，profile 写入不重叠", async () => {
  const ids = Array.from({ length: 12 }, (_unused, index) => `model-${index}`);
  const { state, policy, adapter } = countingSetup(ids, ids);
  let writes = 0;
  let writePeak = 0;
  const save = adapter.saveRoutingProfile.bind(adapter);
  adapter.saveRoutingProfile = async (model: string, profile: Record<string, unknown> | null) => {
    writes += 1;
    writePeak = Math.max(writePeak, writes);
    await new Promise((resolve) => setImmediate(resolve));
    try {
      return await save(model, profile);
    } finally {
      writes -= 1;
    }
  };
  await policy.runNow();
  assert.equal(state.saved.length, 12);
  assert.ok(writePeak <= 1, `profile 写入必须串行，实测峰值 ${writePeak}`);
});

test("首次 prepare 失败不阻塞恢复：短负窗口过后立即重试并恢复临期", async () => {
  const ids = ["model-0"];
  const { state, policy } = countingSetup(ids, ids);
  state.queues.set("model-0", new Error("queue offline"));
  assert.equal(await policy.prepareModel("model-0"), false);
  assert.equal(state.saved.length, 0);
  // 失败只进入短负窗口（interval 的 1/10）：窗口内仍去重防风暴，
  // 窗口过后下一次真实请求立即重试，而不是被挡满整个 intervalMs。
  assert.equal(await policy.prepareModel("model-0"), false, "短负窗口内仍去重，避免风暴");
  assert.equal(state.saved.length, 0);
  const original = Date.now;
  try {
    Date.now = () => original() + policy.options.intervalMs / 10 + 1;
    state.queues.set("model-0", { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });
    assert.equal(await policy.prepareModel("model-0"), true, "失败评估不得当作成功缓存，窗口过后立即重试");
  } finally {
    Date.now = original;
  }
  assert.equal(state.saved.length, 1);
});

test("未变化的模型不重复下发：共享快照下重复评估不产生新写入", async () => {
  const ids = ["model-0", "model-1", "model-2"];
  const { state, policy } = countingSetup(ids, ids);
  await policy.runNow();
  await policy.runNow();
  assert.equal(state.saved.length, 3);
});

// ── queueConcurrency 选项 / runNow 强刷不失效结论 / 失败集上限 ────────

test("queueConcurrency=1 退化为逐个串行读取，默认 4 并发保持有界", async () => {
  const ids = ["model-0", "model-1", "model-2", "model-3"];
  const serial = countingSetup(ids, ids, { queueConcurrency: 1 });
  await serial.policy.runNow();
  assert.equal(serial.reads.queues, 4);
  assert.ok(serial.peak() <= 1, `串行模式并发峰值必须为 1，实测 ${serial.peak()}`);
  assert.equal(serial.state.saved.length, 4);

  const parallel = countingSetup(ids, ids);
  await parallel.policy.runNow();
  assert.equal(parallel.reads.queues, 4);
  assert.ok(parallel.peak() <= 4, `默认并发峰值必须 <=4，实测 ${parallel.peak()}`);
});

test("queueConcurrency 越界值被钳制：0/负数=1，超过 8=8，NaN 回落默认 4", async () => {
  const ids = Array.from({ length: 20 }, (_value, index) => `model-${index}`);
  for (const [raw, expectedPeak] of [[0, 1], [-5, 1], [99, 8], [Number.NaN, 4]] as const) {
    const { policy, reads, peak } = countingSetup(ids, ids, { queueConcurrency: raw });
    await policy.runNow();
    assert.equal(reads.queues, ids.length, `queueConcurrency=${raw} 仍须读取全部模型`);
    assert.equal(peak(), expectedPeak, `queueConcurrency=${raw} 必须使用钳制后的并发上限`);
  }
});

test("runNow 强刷绕过 TTL 但不清除临期结论：evaluatedAt 去重窗口保留", async () => {
  const ids = ["model-0", "model-1"];
  const { policy, reads } = countingSetup(ids, ids);
  // 第一次评估建立 evaluatedAt 标记。
  await policy.prepareModel("model-0");
  assert.equal(reads.accounts, 1);
  // runNow 重新读池（绕过 TTL）……
  await policy.runNow();
  assert.equal(reads.accounts, 2, "runNow 必须绕过 TTL 重新读取整池");
  // ……但保留 evaluatedAt：TTL 窗口内同模型 prepare 仍去重（不触发新评估）。
  const before = reads.queues;
  assert.equal(await policy.prepareModel("model-0"), true);
  assert.equal(reads.queues, before, "runNow 不得清除 evaluatedAt，去重窗口必须保留");
  assert.equal(reads.accounts, 2, "去重命中时不得触发新的整池读取");
});

test("并发 runNow 与 prepare 共享一次强制读池：整池只读一次", async () => {
  const ids = ["model-0", "model-1"];
  const { policy, reads } = countingSetup(ids, ids);
  const [snapshot, prepared] = await Promise.all([
    policy.runNow(),
    policy.prepareModel("model-1"),
  ]);
  assert.equal(prepared, true);
  // prepare 到达后 sweep 按让出语义不再开启批次，快照来自让出的空轮。
  assert.equal(snapshot.mode, "spread");
  assert.equal(policy.snapshot().mode, "expiry", "prepare 自己完成后恢复临期结论");
  assert.equal(reads.accounts, 1, "并发的 runNow 与 prepare 必须共享同一份强制加载的快照");
  assert.equal(reads.usage, 1);
  assert.equal(reads.models, 1);
});

test("prepareFailedAt 有上限：连续失败的不同模型不无限增长", async () => {
  const ids = Array.from({ length: 5 }, (_unused, index) => `model-${index}`);
  const { state, policy } = countingSetup(ids, ids, { maxModels: 2 });
  for (const id of ids) {
    state.queues.set(id, new Error("queue offline"));
    assert.equal(await policy.prepareModel(id), false);
  }
  // maxModels=2：失败集合最多保留 2 个最近条目，早前失败标记被逐出。
  // 逐出后该模型不再享受短负窗口，而是回到 intervalMs 完整去重窗口。
  const internals = policy as unknown as { prepareFailedAt: Set<string> };
  assert.ok(internals.prepareFailedAt.size <= 2, `失败标记集合必须 <=maxModels，实测 ${internals.prepareFailedAt.size}`);
  // 恢复队列后，最近失败的两个模型在短负窗口过后立即可重试成功。
  for (const id of ids) {
    state.queues.set(id, { ordered: [{ id: "a1", provider: "p1", state: "usable" }], blocked: [] });
  }
  const original = Date.now;
  try {
    Date.now = () => original() + policy.options.intervalMs / 10 + 1;
    assert.equal(await policy.prepareModel("model-4"), true, "窗口过后最近失败的模型立即重试");
    assert.equal(await policy.prepareModel("model-3"), true);
  } finally {
    Date.now = original;
  }
  assert.equal(state.saved.length, 2);
});

test("同模型去重不冻结额度年龄：原始成功快照过期后立即撤销临期", async () => {
  const { state, policy, reads } = countingSetup(["m1"], ["m1"], { creditMaxAgeMs: 120_000 });
  const original = Date.now;
  let clock = original();
  state.usage[0]!.lastSuccessAt = clock - 119_000;
  try {
    Date.now = () => clock;
    assert.equal(await policy.prepareModel("m1"), true);
    clock += 2_000;
    assert.equal(await policy.prepareModel("m1"), false, "不能把读取完成时间当成额度的新成功时间");
    assert.equal(reads.accounts, 2, "即使未满常规30秒窗口，也必须刷新跨越时效边界的事实");
    assert.equal(state.saved.at(-1)?.profile?.strategy, "rotate");
    assert.ok(policy.snapshot().creditWarnings?.some((row) => row.reason.includes("陈旧")));
  } finally {
    Date.now = original;
  }
});

test("积分包到期早于常规去重窗口：到期后的同模型请求不沿用旧临期结论", async () => {
  const { state, policy, reads } = countingSetup(["m1"], ["m1"]);
  const original = Date.now;
  let clock = original();
  state.usage = [{ id: "a1", lastSuccessAt: clock, usage: { credits: [pack(5, clock + 1_000)] } }];
  try {
    Date.now = () => clock;
    assert.equal(await policy.prepareModel("m1"), true);
    clock += 1_001;
    assert.equal(await policy.prepareModel("m1"), false);
    assert.equal(reads.accounts, 2);
    assert.equal(state.saved.at(-1)?.profile?.strategy, "rotate");
  } finally {
    Date.now = original;
  }
});

test("队列在途时 invalidate：旧评估不能继续下发或写回成功去重标记", async () => {
  const { state, policy, adapter, reads } = countingSetup(["m1"], ["m1"]);
  const readQueue = adapter.routingQueue.bind(adapter);
  let started!: () => void;
  let release!: () => void;
  const queued = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  adapter.routingQueue = async (model) => {
    const result = await readQueue(model);
    started();
    await gate;
    return result;
  };
  const first = policy.prepareModel("m1");
  await queued;
  state.usage = [];
  policy.invalidate();
  release();
  assert.equal(await first, false);
  assert.equal(state.saved.length, 0);
  assert.equal(await policy.prepareModel("m1"), false);
  assert.equal(reads.accounts, 2);
  assert.equal(state.saved[0]?.profile?.strategy, "rotate");
});

test("写入在途时 invalidate：不重授临期且记住已落地签名以便纠正旧配置", async () => {
  const { state, policy, adapter } = countingSetup(["m1"], ["m1"]);
  state.usage = [];
  assert.equal(await policy.prepareModel("m1"), false);
  const save = adapter.saveRoutingProfile.bind(adapter);
  let started!: () => void;
  let release!: () => void;
  const saving = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  adapter.saveRoutingProfile = async (model, profile) => {
    await save(model, profile);
    if (profile?.strategy === "order") {
      started();
      await gate;
    }
  };
  state.usage = [{ id: "a1", usage: { credits: [pack(5, NOW + DAY)] } }];
  policy.invalidate();
  const first = policy.prepareModel("m1");
  await saving;
  state.usage = [];
  policy.invalidate();
  release();
  assert.equal(await first, false, "已发送的旧写入返回后也不能重授临期");
  assert.equal(await policy.prepareModel("m1"), false);
  assert.deepEqual(state.saved.map((row) => row.profile?.strategy), ["rotate", "order", "rotate"],
    "记住已落地的旧签名，下一次评估才能纠正，不能误判为未变化而跳过");
});

test("慢扫描超过整池TTL：下次请求刷新事实而非给过期快照续命，签名仍去重", async () => {
  const { state, policy, adapter, reads } = countingSetup(["m1", "m2"], ["m1", "m2"]);
  const original = Date.now;
  let clock = original();
  const save = adapter.saveRoutingProfile.bind(adapter);
  adapter.saveRoutingProfile = async (model, profile) => {
    await save(model, profile);
    if (model === "m1") clock += policy.options.intervalMs + 1;
  };
  try {
    Date.now = () => clock;
    await policy.runNow();
    assert.equal(reads.accounts, 1);
    assert.equal(state.saved.length, 2);
    assert.equal(await policy.prepareModel("m2"), true);
    assert.equal(reads.accounts, 2, "扫描期间过期的事实必须重新读取");
    assert.equal(reads.queues, 3);
    assert.equal(await policy.prepareModel("m2"), true);
    assert.equal(reads.accounts, 2, "新事实在有效期内继续复用");
    assert.equal(reads.queues, 3);
    assert.equal(state.saved.length, 2, "事实刷新不应重复下发未变化的配置");
  } finally {
    Date.now = original;
  }
});
