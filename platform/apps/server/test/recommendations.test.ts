import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAccountFacts, rankModels, type AccountFacts, type QueueFacts } from "../src/recommendations.js";

const NOW = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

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

function queue(...entries: Array<{ id: string; state?: string }>): QueueFacts {
  return {
    ordered: entries.map((entry) => ({
      id: entry.id,
      provider: "prov",
      state: entry.state ?? "ok",
    })),
    blocked: [],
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
        usage: {
          credits: [
            { remain: 10, expireAt: NOW + 2 * DAY },
            { remain: 0, expireAt: NOW + DAY },
            { remain: 5, expireAt: NOW + 5 * DAY },
          ],
        },
      },
      { id: "a2", usage: { available: 7 } },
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

test("rankModels: 临期模式只推荐有临期账号的模型，越临期越靠前", () => {
  const accounts = [
    account("a1", { soonestExpiry: NOW + DAY, remaining: 100 }),
    account("a2", { soonestExpiry: NOW + 2 * DAY, remaining: 50 }),
    account("a3", { soonestExpiry: NOW + 10 * DAY, remaining: 80 }),
  ];
  const queues = new Map<string, QueueFacts>([
    ["m1", queue({ id: "a1" }, { id: "a3" })],
    ["m2", queue({ id: "a2" }, { id: "a3" })],
    ["m3", queue({ id: "a3" })],
  ]);
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 2, accounts, queues });
  assert.equal(items.length, 2);
  assert.equal(items[0]?.model, "m1");
  assert.equal(items[0]?.mode, "expiry");
  assert.equal(items[0]?.expiringAccounts[0]?.id, "a1");
  assert.equal(items[0]?.availableAccounts, 2);
  assert.match(items[0]?.reason ?? "", /临期/);
  assert.equal(items[1]?.model, "m2");
});

test("rankModels: 被限流/禁用的账号不算可用头部", () => {
  const accounts = [account("a1", { soonestExpiry: NOW + DAY, remaining: 100 })];
  const queues = new Map<string, QueueFacts>([
    ["m1", queue({ id: "a1", state: "limiter" })],
    ["m2", queue({ id: "a1" })],
  ]);
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 5, accounts, queues });
  assert.equal(items.length, 1);
  assert.equal(items[0]?.model, "m2");
});

test("rankModels: 无临期时按可用账号数推荐（分摊优先）", () => {
  const accounts = [
    account("a1", { soonestExpiry: NOW + 10 * DAY, remaining: 80 }),
    account("a2"),
    account("a3"),
    account("a4"),
  ];
  const queues = new Map<string, QueueFacts>([
    ["m1", queue({ id: "a1" })],
    ["m2", queue({ id: "a1" }, { id: "a2" }, { id: "a3" }, { id: "a4" })],
    ["m3", queue({ id: "a1" }, { id: "a2" })],
  ]);
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 3, accounts, queues });
  assert.deepEqual(items.map((item) => item.model), ["m2", "m3", "m1"]);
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
    ["m1", queue({ id: "a1" })],
    ["m2", queue({ id: "a3" })],
    ["m3", queue({ id: "a3" }, { id: "a4" })],
  ]);
  const items = rankModels({ now: NOW, expiryDays: 3, limit: 3, accounts, queues });
  assert.equal(items.length, 3);
  assert.equal(items[0]?.model, "m1");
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
