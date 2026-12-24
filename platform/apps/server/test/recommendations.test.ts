import { test } from "node:test";
import assert from "node:assert/strict";
import type { Agent2ApiAdapter } from "@coding-hub/engines";
import {
  buildAccountFacts,
  rankModels,
  RecommendationEngine,
  type AccountFacts,
  type QueueFacts,
} from "../src/recommendations.js";
import type { RoutingObservation, RoutingObservationsSnapshot } from "../src/routing-observations.js";
import { modelCapabilityRank } from "../src/model-performance.js";
import { selectModelFallbacks } from "../src/model-fallback.js";

const NOW = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

// 能力榜 Top40 的确切发行版（替换旧的 m1/m2/m3，保持各测试原有语义）。
const FAST = "claude-fable-5.2"; // rank 1
const MID = "gpt-6.2-astra"; // rank 2
const SLOW = "gemini-4-neon"; // rank 3

function account(id: string, overrides: Partial<AccountFacts> = {}): AccountFacts {
  return {
    id,
    provider: "prov",
    name: id.toUpperCase(),
    enabled: true,
    remaining: null,
    soonestExpiry: null,
    ...overrides,
  };
}

function queue(
  ...entries: Array<{ id: string; state?: string; provider?: string }>
): QueueFacts {
  return {
    ordered: entries
      .filter((entry) => (entry.state ?? "ok") !== "__blocked__")
      .map((entry) => ({
        id: entry.id,
        provider: entry.provider ?? "prov",
        state: entry.state ?? "ok",
      })),
    blocked: entries
      .filter((entry) => entry.state === "__blocked__")
      .map((entry) => ({
        id: entry.id,
        provider: entry.provider ?? "prov",
        state: "limiter",
      })),
  };
}

/** 构造一条满足「已测」门槛的观测行；可用 opts 下调到不达标以测缺判。 */
function observation(
  accountId: string,
  model: string,
  tokensPerSecond: number,
  opts: Partial<RoutingObservation> = {},
): RoutingObservation {
  return {
    accountId,
    model,
    requests: 10,
    successes: 10,
    errors: 0,
    credentialErrors: 0,
    capacityErrors: 0,
    firstResponseSamples: 0,
    speedSamples: 5,
    avgFirstResponseMs: null,
    tokensPerSecond,
    lastUsedAt: NOW,
    ...opts,
  };
}

test("buildAccountFacts: 累加有余额的积分包并取最早到期", () => {
  const facts = buildAccountFacts(
    [
      { id: "a1", provider: "p1", name: "A1", enabled: true },
      { id: "a2", provider: "p2", name: "A2", enabled: false },
    ],
    [
      {
        id: "a1",
        at: NOW,
        usage: {
          credits: [
            { remain: 10, expireAt: NOW + 2 * DAY },
            { remain: 0, expireAt: NOW + DAY },
            { remain: 5, expireAt: NOW + 5 * DAY },
          ],
        },
      },
      { id: "a2", at: NOW, usage: { available: 7 } },
    ],
    NOW,
  );
  const a1 = facts.find((item) => item.id === "a1");
  const a2 = facts.find((item) => item.id === "a2");
  assert.equal(a1?.remaining, 15);
  assert.equal(a1?.soonestExpiry, NOW + 2 * DAY);
  assert.equal(a2?.remaining, 7);
  assert.equal(a2?.soonestExpiry, null);
});

test("buildAccountFacts: stale, future and failed quota snapshots never grant expiry priority", () => {
  const facts = buildAccountFacts(
    ["stale", "future", "failed", "fresh"].map((id) => ({ id, provider: "p", enabled: true })),
    [
      { id: "stale", at: NOW - DAY - 1, usage: { credits: [{ remain: 50, expireAt: NOW + 1 }] } },
      { id: "future", at: NOW + 1, usage: { credits: [{ remain: 50, expireAt: NOW + 1 }] } },
      { id: "failed", at: NOW, error: "snapshot unavailable", usage: { credits: [{ remain: 50, expireAt: NOW + 1 }] } },
      { id: "fresh", at: NOW, usage: { credits: [{ remain: 50, expireAt: NOW + 1 }] } },
    ],
    NOW,
  );
  for (const id of ["stale", "future", "failed"]) {
    assert.equal(facts.find((item) => item.id === id)?.remaining, null, id);
    assert.equal(facts.find((item) => item.id === id)?.soonestExpiry, null, id);
  }
  assert.equal(facts.find((item) => item.id === "fresh")?.remaining, 50);
  assert.equal(facts.find((item) => item.id === "fresh")?.soonestExpiry, NOW + 1);
});

test("rankModels: 临期模式只推荐有临期账号的模型，越临期越靠前", () => {
  const accounts = [
    account("a1", { soonestExpiry: NOW + DAY, remaining: 100 }),
    account("a2", { soonestExpiry: NOW + 2 * DAY, remaining: 50 }),
    account("a3", { soonestExpiry: NOW + 10 * DAY, remaining: 80 }),
  ];
  const queues = new Map<string, QueueFacts>([
    [FAST, queue({ id: "a1" }, { id: "a3" })],
    [MID, queue({ id: "a2" }, { id: "a3" })],
    [SLOW, queue({ id: "a3" })],
  ]);
  // 没有观测行 → 速度全未测 → 退回临期/打分口径，语义与改动前一致。
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 2, accounts, queues });
  assert.equal(items.length, 2);
  assert.equal(items[0]?.model, FAST);
  assert.equal(items[0]?.mode, "expiry");
  assert.equal(items[0]?.expiringAccounts[0]?.id, "a1");
  assert.equal(items[0]?.availableAccounts, 2);
  assert.match(items[0]?.reason ?? "", /临期/);
  assert.equal(items[1]?.model, MID);
});

test("rankModels: 被限流/禁用的账号不算可用头部", () => {
  const accounts = [account("a1", { soonestExpiry: NOW + DAY, remaining: 100 })];
  const queues = new Map<string, QueueFacts>([
    [FAST, queue({ id: "a1", state: "limiter" })],
    [MID, queue({ id: "a1" })],
  ]);
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 5, accounts, queues });
  assert.equal(items.length, 1);
  assert.equal(items[0]?.model, MID);
});

test("rankModels: 无临期时按可用账号数推荐（分摊优先）", () => {
  const accounts = [
    account("a1", { soonestExpiry: NOW + 10 * DAY, remaining: 80 }),
    account("a2"),
    account("a3"),
    account("a4"),
  ];
  const queues = new Map<string, QueueFacts>([
    [FAST, queue({ id: "a1" })],
    [MID, queue({ id: "a1" }, { id: "a2" }, { id: "a3" }, { id: "a4" })],
    [SLOW, queue({ id: "a1" }, { id: "a2" })],
  ]);
  // 无速度样本 → 分摊打分保持原顺序。
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 3, accounts, queues });
  assert.deepEqual(items.map((item) => item.model), [MID, SLOW, FAST]);
  assert.ok(items.every((item) => item.mode === "spread"));
  assert.match(items[0]?.reason ?? "", /无临期积分/);
});

test("rankModels: 临期候选不足时用分摊候选补齐到 limit", () => {
  const accounts = [
    account("a1", { soonestExpiry: NOW + DAY, remaining: 100 }),
    account("a3", { soonestExpiry: NOW + 10 * DAY, remaining: 80 }),
    account("a4"),
  ];
  const queues = new Map<string, QueueFacts>([
    [FAST, queue({ id: "a1" })],
    [MID, queue({ id: "a3" })],
    [SLOW, queue({ id: "a3" }, { id: "a4" })],
  ]);
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 3, accounts, queues });
  assert.equal(items.length, 3);
  assert.equal(items[0]?.model, FAST);
  assert.equal(items[0]?.mode, "expiry");
  assert.ok(items.slice(1).every((item) => item.mode === "spread"));
});

test("rankModels: 队列为空时返回空清单", () => {
  const items = rankModels({
    now: NOW,
    expiryDays: 3,
    limit: 5,
    accounts: [account("a1", { soonestExpiry: NOW + DAY })],
    queues: new Map(),
  });
  assert.deepEqual(items, []);
});

// —— 能力榜入榜门槛（新口径）——

test("rankModels: 只保留能力榜 Top40 的确切发行版，榜外与同族变体一律剔除", () => {
  // 榜外模型 + 一个不在榜的同族写法（kimi-k3 不在表内，表内是 kimi-k3.1-pro）。
  assert.equal(modelCapabilityRank("kimi-k3"), null);
  assert.equal(modelCapabilityRank("kimi-k3.1-pro"), 12);
  const accounts = [
    account("a1", { soonestExpiry: NOW + DAY, remaining: 100 }),
    account("a2"),
  ];
  const queues = new Map<string, QueueFacts>([
    ["not-a-real-model", queue({ id: "a1" })],
    ["kimi-k3", queue({ id: "a1" })], // 同族变体不得放宽入榜
    [MID, queue({ id: "a2" })], // 唯一确切入榜
  ]);
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 5, accounts, queues });
  assert.deepEqual(items.map((item) => item.model), [MID]);
  assert.equal(items[0]?.capabilityRank, 2);
});

test("rankModels: 入榜门槛先于 limit 生效，榜外模型不占名额", () => {
  const accounts = [account("a1", { soonestExpiry: NOW + DAY, remaining: 100 })];
  const queues = new Map<string, QueueFacts>([
    ["zzz-off-list", queue({ id: "a1" })],
    [FAST, queue({ id: "a1" })],
  ]);
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 1, accounts, queues });
  assert.deepEqual(items.map((item) => item.model), [FAST]);
});

// —— 实测速度第一优先级 ——

test("rankModels: 实测 TPS 降序优先，缺测排在已测之后（非 0）", () => {
  const accounts = [account("a1"), account("a2"), account("a3")];
  const queues = new Map<string, QueueFacts>([
    [FAST, queue({ id: "a1" })],
    [MID, queue({ id: "a2" })],
    [SLOW, queue({ id: "a3" })],
  ]);
  const observations = [
    observation("a1", FAST, 20),
    observation("a2", MID, 80),
    // SLOW 没有任何观测行 → 速度未测。
  ];
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 3, accounts, queues, observations });
  assert.deepEqual(items.map((item) => item.model), [MID, FAST, SLOW]);
  assert.equal(items[0]?.tokensPerSecond, 80);
  assert.equal(items[1]?.tokensPerSecond, 20);
  assert.equal(items[2]?.tokensPerSecond, null);
  assert.equal(items[2]?.speedSamples, 0);
  assert.match(items[2]?.reason ?? "", /速度未测/);
});

test("rankModels: 已测速度击败临期与更多可用账号（速度为第一优先级）", () => {
  const accounts = [
    account("a1", { soonestExpiry: NOW + DAY, remaining: 100 }), // 临期头部
    account("b1"),
    account("b2"),
    account("b3"),
  ];
  const queues = new Map<string, QueueFacts>([
    // 临期、可用账号多，但速度未测。
    [FAST, queue({ id: "a1" })],
    // 纯分摊（无临期）、可用账号少，但实测很快。
    [MID, queue({ id: "b1" })],
  ]);
  const observations = [observation("b1", MID, 120)];
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 2, accounts, queues, observations });
  assert.deepEqual(items.map((item) => item.model), [MID, FAST]);
  assert.equal(items[0]?.mode, "spread");
  assert.equal(items[0]?.tokensPerSecond, 120);
  assert.equal(items[1]?.mode, "expiry"); // 临期只作并列时的 tie-breaker
});

test("rankModels: 不达标样本算缺测，不会因观测存在而被当成已测", () => {
  const accounts = [account("a1"), account("a2")];
  const queues = new Map<string, QueueFacts>([
    [FAST, queue({ id: "a1" })],
    [MID, queue({ id: "a2" })],
  ]);
  // FAST 的行样本数不足门槛 → 视为未测；MID 正常。
  const observations = [
    observation("a1", FAST, 999, { speedSamples: 3 }),
    observation("a2", MID, 30),
  ];
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 2, accounts, queues, observations });
  assert.deepEqual(items.map((item) => item.model), [MID, FAST]);
  assert.equal(items[0]?.tokensPerSecond, 30);
  assert.equal(items[1]?.tokensPerSecond, null);
});

test("rankModels: 被排除/限流账号的观测样本不计入速度", () => {
  const accounts = [account("a1"), account("blocked"), account("off")];
  const queues = new Map<string, QueueFacts>([
    // 仅 a1 在 ordered+ok；blocked 被限流、off 在 blocked 队列，均不可用。
    [FAST, queue({ id: "a1" }, { id: "blocked", state: "limiter" }, { id: "off", state: "__blocked__" })],
  ]);
  const observations = [
    observation("blocked", FAST, 500), // 限流账号的高速样本必须被忽略
    observation("off", FAST, 600), // blocked 队列账号同样被忽略
    observation("a1", FAST, 12), // 唯一可用账号的真实速度
  ];
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 5, accounts, queues, observations });
  assert.equal(items.length, 1);
  assert.equal(items[0]?.availableAccounts, 1);
  // 若被排除账号混入，TPS 会被抬到远高于 12；这里应严格按可用账号证据得到 12。
  assert.equal(items[0]?.tokensPerSecond, 12);
});

// —— 引擎侧接线 ——

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeRecommendations() {
  const calls = { accounts: 0, usage: 0, models: 0, queues: 0 };
  let accountRead: () => Promise<Record<string, unknown>[]> = async () => [{
    id: "a1",
    provider: "p",
    name: "A1",
    enabled: true,
  }];
  const adapter = {
    async accountRecords() { calls.accounts += 1; return accountRead(); },
    async usageResults() { calls.usage += 1; return []; },
    async models() { calls.models += 1; return [{ id: MID }]; },
    async routingQueue() {
      calls.queues += 1;
      return { ordered: [{ id: "a1", provider: "p", state: "ok" }], blocked: [] };
    },
  };
  const engine = new RecommendationEngine(adapter as unknown as Agent2ApiAdapter, () => {}, {});
  return {
    engine,
    calls,
    setAccountRead(read: () => Promise<Record<string, unknown>[]>) { accountRead = read; },
  };
}

test("RecommendationEngine: 冷缓存并发只计算一次，缓存时长仍为 60 秒", async (t) => {
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  const { engine, calls, setAccountRead } = fakeRecommendations();
  const gate = deferred<Record<string, unknown>[]>();
  t.after(() => gate.resolve([]));
  setAccountRead(() => gate.promise);
  const first = engine.snapshot();
  const concurrent = Array.from({ length: 9 }, () => engine.snapshot());
  assert.equal(calls.accounts, 1);
  assert.ok(concurrent.every((pending) => pending === first));
  gate.resolve([{ id: "a1", provider: "p", name: "A1", enabled: true }]);
  const result = await first;
  assert.ok((await Promise.all(concurrent)).every((value) => value === result));
  assert.deepEqual(calls, { accounts: 1, usage: 1, models: 1, queues: 1 });
  now += 59_999;
  assert.strictEqual(await engine.snapshot(), result);
  assert.equal(calls.accounts, 1);
  now += 1;
  const expired = await engine.snapshot();
  assert.notStrictEqual(expired, result);
  assert.equal(calls.accounts, 2);
  assert.notStrictEqual(await engine.snapshot(true), expired);
  assert.equal(calls.accounts, 3);
});

test("RecommendationEngine: 强刷绕过结果缓存，旧查询不能覆盖新快照", async (t) => {
  const { engine, calls, setAccountRead } = fakeRecommendations();
  const oldGate = deferred<Record<string, unknown>[]>();
  t.after(() => oldGate.resolve([{ id: "a1", provider: "p", name: "OLD", enabled: true }]));
  setAccountRead(() => oldGate.promise);
  const old = engine.snapshot();
  setAccountRead(async () => [{ id: "a1", provider: "p", name: "NEW", enabled: true }]);
  const fresh = await engine.snapshot(true);
  assert.equal(fresh.items.length, 1);
  oldGate.resolve([]);
  assert.equal((await old).items.length, 0);
  assert.strictEqual(await engine.snapshot(), fresh);
  assert.equal(calls.accounts, 2);
});

test("RecommendationEngine: 旧查询先完成不能清除强刷的在途请求", async (t) => {
  const { engine, calls, setAccountRead } = fakeRecommendations();
  const oldGate = deferred<Record<string, unknown>[]>();
  const freshGate = deferred<Record<string, unknown>[]>();
  t.after(() => { oldGate.resolve([]); freshGate.resolve([]); });
  setAccountRead(() => oldGate.promise);
  const old = engine.snapshot();
  setAccountRead(() => freshGate.promise);
  const fresh = engine.snapshot(true);
  oldGate.resolve([]);
  await old;
  assert.strictEqual(engine.snapshot(), fresh);
  assert.equal(calls.accounts, 2);
  freshGate.resolve([{ id: "a1", provider: "p", name: "A1", enabled: true }]);
  assert.equal((await fresh).items.length, 1);
  assert.strictEqual(await engine.snapshot(), await fresh);
});

test("RecommendationEngine: 失败不缓存，下一批并发请求可以重试", async (t) => {
  const { engine, calls, setAccountRead } = fakeRecommendations();
  setAccountRead(async () => { throw new Error("engine offline"); });
  const failed = engine.snapshot();
  assert.strictEqual(failed, engine.snapshot());
  const error = await failed;
  assert.match(error.note, /engine offline/);
  assert.equal(calls.accounts, 1);
  setAccountRead(async () => [{ id: "a1", provider: "p", name: "A1", enabled: true }]);
  const recovered = engine.snapshot();
  assert.strictEqual(recovered, engine.snapshot());
  assert.ok((await recovered).note.includes("当前没有"));
  assert.equal(calls.accounts, 2);
});

// —— 引擎侧目录/观测接线（能力榜先过滤、tracked 不饿死、绝不主动探测）——

const READ_ONLY_ADAPTER_METHODS = new Set([
  "accountRecords",
  "usageResults",
  "models",
  "routingQueue",
  "then",
]);

/** 包一层代理：记录适配器上被取用的所有成员，任何额外方法（探测/推理）都会现形。 */
function recordingAdapter(adapter: Record<string, unknown>) {
  const touched: string[] = [];
  const proxy = new Proxy(adapter, {
    get(target, prop: string) {
      touched.push(prop);
      return target[prop];
    },
  });
  return { proxy, touched };
}

test("RecommendationEngine: 能力榜过滤先于 maxModels 截断（榜外不占名额）", async () => {
  const calls = { queues: [] as string[] };
  const catalog = ["zz-off-1", "zz-off-2", FAST, MID, SLOW];
  const adapter = {
    async accountRecords() { return [{ id: "a1", provider: "p", name: "A1", enabled: true }]; },
    async usageResults() { return []; },
    async models() { return catalog.map((id) => ({ id })); },
    async routingQueue(model: string) {
      calls.queues.push(model);
      return { ordered: [{ id: "a1", provider: "p", state: "ok" }], blocked: [] };
    },
  };
  const engine = new RecommendationEngine(
    adapter as unknown as Agent2ApiAdapter,
    () => {},
    { maxModels: 2 },
  );
  const snap = await engine.snapshot(true);
  // 榜外两项被先剔除，截断只会在入榜集合里取前 2 个。
  assert.deepEqual(calls.queues, [FAST, MID]);
  assert.ok(snap.items.length > 0);
  assert.ok(snap.items.every((item) => modelCapabilityRank(item.model) !== null));
});

test("RecommendationEngine: tracked 命中排前但不饿死其余入榜模型", async () => {
  const calls = { queues: [] as string[] };
  const adapter = {
    async accountRecords() { return [{ id: "a1", provider: "p", name: "A1", enabled: true }]; },
    async usageResults() { return []; },
    async models() { return [{ id: FAST }, { id: MID }, { id: SLOW }]; },
    async routingQueue(model: string) {
      calls.queues.push(model);
      return { ordered: [{ id: "a1", provider: "p", state: "ok" }], blocked: [] };
    },
  };
  const engine = new RecommendationEngine(
    adapter as unknown as Agent2ApiAdapter,
    () => {},
    { trackedModels: () => [SLOW], maxModels: 10 },
  );
  await engine.snapshot(true);
  // tracked 命中（SLOW）排前，其余入榜模型（FAST、MID）紧随其后，不被饿死。
  assert.equal(calls.queues[0], SLOW);
  assert.ok(calls.queues.includes(FAST));
  assert.ok(calls.queues.includes(MID));
});

test("RecommendationEngine: targeted passive eligibility refresh is bounded, fresh, and independent of the UI snapshot", async (t) => {
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  const calls = { accounts: 0, queues: [] as string[] };
  const adapter = {
    async accountRecords() {
      calls.accounts += 1;
      return [{ id: "a1", enabled: true }, { id: "a2", enabled: false }];
    },
    async usageResults() { throw new Error("targeted refresh must not read quota usage"); },
    async models() { throw new Error("targeted refresh must not fetch the full catalog"); },
    async routingQueue(model: string) {
      calls.queues.push(model);
      if (model === MID) throw new Error("queue unavailable");
      return {
        ordered: [
          { id: "a1", provider: "p", state: "ok" },
          { id: "a2", provider: "p", state: "ok" },
          { id: "a3", provider: "p", state: "concurrency" },
        ],
        blocked: [{ id: "a4", provider: "p", state: "limiter" }],
      };
    },
  };
  const engine = new RecommendationEngine(adapter as unknown as Agent2ApiAdapter, () => {}, {});
  await engine.refreshEligibility([FAST, MID, SLOW, FAST, "zz-unranked"]);
  assert.deepEqual(calls.queues, [FAST, MID, SLOW]);
  assert.equal(calls.accounts, 1);
  assert.equal(engine.cachedSnapshot(), null, "eligibility refresh does not depend on a recommendations page snapshot");
  assert.deepEqual([...engine.eligibleAccountIds(FAST)!], ["a1"]);
  assert.equal(engine.eligibleAccountIds(MID), undefined, "failed queue scans stay unknown");
  assert.deepEqual([...engine.eligibleAccountIds(SLOW)!], ["a1"]);
  assert.equal(engine.eligibleAccountIds("zz-unranked"), undefined, "unranked models are never scanned");
  now += 59_999;
  assert.deepEqual([...engine.eligibleAccountIds(FAST)!], ["a1"]);
  now += 1;
  assert.equal(engine.eligibleAccountIds(FAST), undefined, "expired queue sidecars are unknown");
  await engine.refreshEligibility([FAST]);
  assert.equal(calls.accounts, 2, "expired scopes can be refreshed");
  assert.equal(calls.queues.filter((model) => model === FAST).length, 2);
});

test("RecommendationEngine: only a fresh complete queue publishes eligible account IDs", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const adapter = {
    async accountRecords() { return [
      { id: "a1", enabled: true },
      { id: "a2", enabled: false },
      { id: "a3", enabled: true },
    ]; },
    async usageResults() { return []; },
    async models() { return [{ id: FAST }, { id: MID }]; },
    async routingQueue(model: string) {
      if (model === MID) throw new Error("queue unavailable");
      return {
        ordered: [
          { id: "a1", provider: "p", state: "ok" },
          { id: "a2", provider: "p", state: "ok" },
          { id: "a3", provider: "p", state: "concurrency" },
        ],
        blocked: [{ id: "a4", provider: "p", state: "limiter" }],
      };
    },
  };
  const engine = new RecommendationEngine(adapter as unknown as Agent2ApiAdapter, () => {}, {});
  await engine.snapshot(true);
  assert.deepEqual([...engine.eligibleAccountIds(FAST)!], ["a1"]);
  assert.equal(engine.eligibleAccountIds(MID), undefined, "failed queue scans cannot claim complete scope");
  assert.equal(engine.eligibleAccountIds(SLOW), undefined, "unscanned models are unknown");
  assert.equal(engine.eligibleAccountIds(FAST, NOW + 60_000), undefined, "expired queue sidecars are unknown");
});


test("RecommendationEngine: 接入观测窗口且全程不发起任何模型探测", async (t) => {
  // 引擎用真实 Date.now() 计算窗口；这里对齐到 NOW，使观测行的 lastUsedAt 落在 24h 内。
  t.mock.method(Date, "now", () => NOW);
  const seen: number[] = [];
  const snapshot: RoutingObservationsSnapshot = {
    available: true,
    rows: [observation("a1", FAST, 42)],
    note: null,
  };
  const { proxy, touched } = recordingAdapter({
    async accountRecords() { return [{ id: "a1", provider: "p", name: "A1", enabled: true }]; },
    async usageResults() { return []; },
    async models() { return [{ id: FAST }]; },
    async routingQueue() { return { ordered: [{ id: "a1", provider: "p", state: "ok" }], blocked: [] }; },
    // 适配器若暴露这些能力，被调用即说明推荐路径在主动打模型。
    async chatCompletion() { throw new Error("must not probe"); },
    async generate() { throw new Error("must not probe"); },
  });
  const engine = new RecommendationEngine(
    proxy as unknown as Agent2ApiAdapter,
    () => {},
    {
      observations: (windowMs: number) => { seen.push(windowMs); return snapshot; },
    },
  );
  const snap = await engine.snapshot(true);
  // 观测窗口与路由策略默认一致（24h），且只读被动获取。
  assert.deepEqual(seen, [DAY]);
  assert.equal(snap.items[0]?.tokensPerSecond, 42);
  // 推荐路径只读账号/用量/目录/队列 + 观测，绝不主动打模型（无探测/推理调用）。
  const unexpected = touched.filter((name) => !READ_ONLY_ADAPTER_METHODS.has(name));
  assert.deepEqual(unexpected, []);
});

test("RecommendationEngine: 只有首响应样本也如实标为已测，不依赖 token 读数", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const adapter = {
    async accountRecords() { return [{ id: "a1", provider: "p", enabled: true }]; },
    async usageResults() { return []; },
    async models() { return [{ id: FAST }]; },
    async routingQueue() { return { ordered: [{ id: "a1", provider: "p", state: "ok" }], blocked: [] }; },
  };
  const engine = new RecommendationEngine(adapter as unknown as Agent2ApiAdapter, () => {}, {
    observations: () => ({
      available: true,
      note: null,
      rows: [observation("a1", FAST, 0, {
        tokensPerSecond: null,
        speedSamples: 0,
        firstResponseSamples: 5,
        avgFirstResponseMs: 125,
      })],
    }),
  });
  const snapshot = await engine.snapshot();
  assert.equal(snapshot.items[0]?.tokensPerSecond, null);
  assert.equal(snapshot.items[0]?.avgFirstResponseMs, 125);
  assert.match(snapshot.items[0]?.reason ?? "", /TPS 未测.*首响应 125/);
  assert.match(snapshot.note, /1\/1 个有速度样本/);
});

test("RecommendationEngine: 慢扫描完成后临期快照仍可回退，缓存与证据同时过期", async (t) => {
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  const adapter = {
    async accountRecords() { return [{ id: "a1", provider: "p", enabled: true }]; },
    async usageResults() { return [{ id: "a1", at: NOW, usage: { credits: [{ remain: 10, expireAt: NOW + DAY }] } }]; },
    async models() { return [{ id: FAST }]; },
    async routingQueue() {
      now = NOW + 90_000;
      return { ordered: [{ id: "a1", provider: "p", state: "ok" }], blocked: [] };
    },
  };
  const engine = new RecommendationEngine(adapter as unknown as Agent2ApiAdapter, () => {}, {});
  const snapshot = await engine.snapshot();
  assert.equal(snapshot.generatedAt, NOW + 90_000);
  assert.equal(snapshot.items[0]?.mode, "expiry");
  assert.strictEqual(engine.cachedSnapshot(), snapshot);
  const fallbacks = () => selectModelFallbacks({
    requestedModel: SLOW,
    endpoint: "/v1/chat/completions",
    body: { messages: [{ role: "user", content: "hello" }] },
    catalog: [{ engine: "agent2api", model: FAST }],
    recentSuccesses: [],
    recommendations: engine.cachedSnapshot(),
    now,
  });
  assert.equal(fallbacks()[0]?.model, FAST);
  now = snapshot.generatedAt - 1;
  assert.equal(engine.cachedSnapshot(), null);
  now = snapshot.generatedAt + 59_999;
  assert.strictEqual(engine.cachedSnapshot(), snapshot);
  assert.equal(fallbacks()[0]?.reason, "expiring-credits");
  now += 1;
  assert.equal(engine.cachedSnapshot(), null);
  assert.deepEqual(fallbacks(), []);
});

test("RecommendationEngine: 队列扫描后仅读一次观测，以完成时刻剔除老样本并接纳新样本", async (t) => {
  let now = NOW;
  let queuesRead = 0;
  const windows: number[] = [];
  t.mock.method(Date, "now", () => now);
  const adapter = {
    async accountRecords() { return [{ id: "a1", provider: "p", enabled: true }]; },
    async usageResults() { return []; },
    async models() { return [{ id: FAST }, { id: MID }]; },
    async routingQueue() {
      queuesRead += 1;
      now = NOW + 90_000;
      return { ordered: [{ id: "a1", provider: "p", state: "ok" }], blocked: [] };
    },
  };
  const engine = new RecommendationEngine(adapter as unknown as Agent2ApiAdapter, () => {}, {
    observations: (windowMs) => {
      windows.push(windowMs);
      assert.equal(queuesRead, 2);
      return {
        available: true,
        note: null,
        rows: [
          observation("a1", FAST, 999, { lastUsedAt: NOW - DAY + 30_000 }),
          observation("a1", MID, 42, { lastUsedAt: NOW + 45_000 }),
        ],
      };
    },
  });
  const snapshot = await engine.snapshot();
  assert.deepEqual(windows, [DAY]);
  assert.deepEqual(snapshot.items.map((item) => [item.model, item.tokensPerSecond]), [[MID, 42], [FAST, null]]);
  assert.equal(snapshot.generatedAt, now);
});

test("RecommendationEngine: 扫描期间到期的积分不再作为临期证据发布", async (t) => {
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  const adapter = {
    async accountRecords() { return [{ id: "a1", provider: "p", enabled: true }]; },
    async usageResults() { return [{ id: "a1", at: NOW, usage: { credits: [{ remain: 10, expireAt: NOW + 30_000 }] } }]; },
    async models() { return [{ id: FAST }]; },
    async routingQueue() {
      now = NOW + 90_000;
      return { ordered: [{ id: "a1", provider: "p", state: "ok" }], blocked: [] };
    },
  };
  const engine = new RecommendationEngine(adapter as unknown as Agent2ApiAdapter, () => {}, {});
  const snapshot = await engine.snapshot();
  assert.equal(snapshot.mode, "spread");
  assert.equal(snapshot.expiringAccounts, 0);
  assert.equal(snapshot.items[0]?.soonestExpiry, null);
  assert.deepEqual(snapshot.items[0]?.expiringAccounts, []);
});
