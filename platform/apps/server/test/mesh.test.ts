import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildActions,
  decideAccountStatus,
  parseCredits,
  type MeshAccountRow,
} from "../src/mesh.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

test("parseCredits: 累加剩余、取最早到期、跳过耗尽包", () => {
  const map = parseCredits([
    {
      id: "a",
      usage: {
        credits: [
          { remain: 10, expireAt: NOW + 5 * DAY },
          { remain: 20, expireAt: NOW + 2 * DAY },
          { remain: 0, expireAt: NOW + 1 * DAY },
        ],
      },
    },
    { id: "b", usage: { available: 7 } },
    { id: "c" },
  ]);
  assert.equal(map.get("a")?.remaining, 30);
  assert.equal(map.get("a")?.soonestExpiry, NOW + 2 * DAY);
  assert.equal(map.get("b")?.remaining, 7);
  assert.equal(map.get("c")?.remaining, null);
});

function decide(over: Partial<Parameters<typeof decideAccountStatus>[0]>) {
  return decideAccountStatus({
    enabled: true,
    remaining: 100,
    soonestExpiry: null,
    lastUsedAt: NOW,
    requests: 10,
    errors: 0,
    credentialErrors: 0,
    capacityErrors: 0,
    now: NOW,
    expiryWarnDays: 7,
    idleDays: 14,
    ...over,
  });
}

test("decideAccountStatus: 禁用优先于其他判断", () => {
  assert.equal(decide({ enabled: false, soonestExpiry: NOW + DAY }).status, "disabled");
});

test("decideAccountStatus: 额度耗尽", () => {
  assert.equal(decide({ remaining: 0 }).status, "empty");
});

test("decideAccountStatus: 凭证类错误（401/402/403）过半判为 degraded", () => {
  const result = decide({ requests: 10, errors: 7, credentialErrors: 7 });
  assert.equal(result.status, "degraded");
  assert.equal(result.flags[0], "凭证类错误 70%");
});

test("decideAccountStatus: 容量类错误（429/502/503）过半判为 throttled，不是 degraded", () => {
  const result = decide({ requests: 10, errors: 7, capacityErrors: 7 });
  assert.equal(result.status, "throttled");
  assert.equal(result.flags[0], "容量受限 70%");
});

test("decideAccountStatus: 408 客户端断开不计入账号故障", () => {
  // 43 次 408 曾把健康账号误判为 degraded —— 客户端自己断开不是账号坏。
  const result = decide({ requests: 60, errors: 43, credentialErrors: 0, capacityErrors: 0 });
  assert.equal(result.status, "ok");
});

test("decideAccountStatus: 样本不足不判 degraded", () => {
  const result = decide({ requests: 2, errors: 2, credentialErrors: 2 });
  assert.equal(result.status, "ok");
});

test("decideAccountStatus: 临期窗口内到期", () => {
  const result = decide({ soonestExpiry: NOW + 3 * DAY });
  assert.equal(result.status, "expiring");
  assert.equal(result.flags[0], "3 天后到期");
});

test("decideAccountStatus: 从未请求但有余量判为闲置", () => {
  const result = decide({ remaining: 50, lastUsedAt: null, requests: 0 });
  assert.equal(result.status, "idle");
});

test("decideAccountStatus: 从未请求且额度未知判为 unknown", () => {
  const result = decide({ remaining: null, lastUsedAt: null, requests: 0 });
  assert.equal(result.status, "unknown");
});

test("decideAccountStatus: 最后一次使用早于闲置阈值", () => {
  const result = decide({ lastUsedAt: NOW - 20 * DAY, requests: 5 });
  assert.equal(result.status, "idle");
});

function row(over: Partial<MeshAccountRow>): MeshAccountRow {
  return {
    id: "acct-1",
    engine: "agent2api",
    provider: "p",
    name: "账号",
    enabled: true,
    priority: null,
    remaining: 10,
    soonestExpiry: null,
    lastUsedAt: NOW,
    requests: 10,
    errors: 0,
    credentialErrors: 0,
    capacityErrors: 0,
    successRate: 1,
    modelCount: 1,
    status: "ok",
    flags: [],
    ...over,
  };
}

test("buildActions: 禁用但仍有余额 → 建议启用", () => {
  const actions = buildActions([row({ enabled: false, status: "disabled", remaining: 5 })], NOW);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.kind, "enable");
  assert.equal(actions[0]?.id, "enable:acct-1");
});

test("buildActions: 禁用且额度耗尽 → 不产生动作", () => {
  assert.equal(buildActions([row({ enabled: false, status: "disabled", remaining: 0 })], NOW).length, 0);
});

test("buildActions: 额度耗尽 → 建议禁用", () => {
  const actions = buildActions([row({ status: "empty", remaining: 0 })], NOW);
  assert.equal(actions[0]?.kind, "disable");
  assert.equal(actions[0]?.severity, "warn");
});

test("buildActions: 凭证类 degraded → 建议禁用且 severity=critical", () => {
  const actions = buildActions(
    [row({ status: "degraded", credentialErrors: 8, requests: 10 })],
    NOW,
  );
  assert.equal(actions[0]?.kind, "disable");
  assert.equal(actions[0]?.severity, "critical");
});

test("buildActions: throttled 不产生禁用动作", () => {
  assert.equal(buildActions([row({ status: "throttled", capacityErrors: 8, requests: 10 })], NOW).length, 0);
});

test("buildActions: 闲置 → 建议签到", () => {
  const actions = buildActions([row({ status: "idle", requests: 0, flags: ["14 天无请求"] })], NOW);
  assert.equal(actions[0]?.kind, "checkin");
});

test("buildActions: 无流量且未上报额度 → 建议刷新", () => {
  const actions = buildActions(
    [row({ status: "unknown", remaining: null, requests: 0, flags: [] })],
    NOW,
  );
  assert.equal(actions[0]?.kind, "refresh");
});

test("buildActions: 在用但未上报额度 → 不产生刷新噪音", () => {
  assert.equal(buildActions([row({ remaining: null, requests: 30 })], NOW).length, 0);
});

test("buildActions: magpie provider 级不产生账号动作", () => {
  assert.equal(buildActions([row({ engine: "magpie", status: "unknown", remaining: null })], NOW).length, 0);
});

test("buildActions: 正常账号不产生动作", () => {
  assert.equal(buildActions([row({})], NOW).length, 0);
});
