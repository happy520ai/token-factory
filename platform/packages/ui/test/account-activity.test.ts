import { test } from "node:test";
import assert from "node:assert/strict";
import type { MeshAccountRow } from "../src/api.js";
import {
  accountActivity,
  accountChanges,
  accountHealth,
  accountManagementId,
  IDLE_DAYS,
} from "../src/account-activity.js";

const NOW = 1_760_000_000_000;
const DAY = 86_400_000;

function row(overrides: Partial<MeshAccountRow> = {}): MeshAccountRow {
  return {
    id: "acc-1",
    engine: "agent2api",
    provider: "p",
    name: "账号一",
    enabled: true,
    priority: 5,
    remaining: null,
    soonestExpiry: null,
    lastUsedAt: NOW - 1000,
    requests: 0,
    errors: 0,
    credentialErrors: 0,
    capacityErrors: 0,
    successRate: null,
    modelCount: 0,
    status: "ok",
    flags: [],
    ...overrides,
  };
}

test("accountActivity: 24 小时内算活跃", () => {
  const result = accountActivity(NOW - 1000, NOW);
  assert.equal(result.kind, "active");
  assert.equal(result.cls, "running");
  assert.equal(result.days, 0);
});

test("accountActivity: 1 到 6 天算近期，标签是天数", () => {
  const result = accountActivity(NOW - 3 * DAY, NOW);
  assert.equal(result.kind, "recent");
  assert.equal(result.label, "3 天未使用");
  assert.equal(result.cls, "stopped");
});

test("accountActivity: 达到闲置阈值才算闲置", () => {
  assert.equal(accountActivity(NOW - (IDLE_DAYS - 1) * DAY, NOW).kind, "recent");
  const idle = accountActivity(NOW - IDLE_DAYS * DAY, NOW);
  assert.equal(idle.kind, "idle");
  assert.equal(idle.cls, "starting");
  assert.equal(idle.days, IDLE_DAYS);
});

test("accountActivity: 无记录/非法/未来时间都算未知", () => {
  for (const value of [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, NOW + 1000]) {
    const result = accountActivity(value as number | null, NOW);
    assert.equal(result.kind, "unknown", `lastUsedAt=${String(value)}`);
    assert.equal(result.label, "暂无使用记录");
    assert.equal(result.days, null);
  }
});

test("accountHealth: 停用优先于任何 status", () => {
  assert.deepEqual(accountHealth(row({ enabled: false, status: "ok" })), { label: "已停用", cls: "stopped" });
});

test("accountHealth: 各 status 有独立文案与配色", () => {
  assert.deepEqual(accountHealth(row({ status: "ok" })), { label: "正常", cls: "running" });
  assert.deepEqual(accountHealth(row({ status: "expiring" })), { label: "临期", cls: "starting" });
  assert.deepEqual(accountHealth(row({ status: "empty" })), { label: "无额度", cls: "failed" });
  assert.deepEqual(accountHealth(row({ status: "degraded" })), { label: "凭证异常", cls: "failed" });
  assert.deepEqual(accountHealth(row({ status: "throttled" })), { label: "容量受限", cls: "starting" });
});

test("accountManagementId: 只剥 magpie: 前缀", () => {
  assert.equal(accountManagementId({ id: "magpie:abc", engine: "magpie" }), "abc");
  assert.equal(accountManagementId({ id: "abc", engine: "magpie" }), "abc");
  assert.equal(accountManagementId({ id: "magpie:abc", engine: "agent2api" }), "magpie:abc");
});

test("accountChanges: 空名称拒绝，未变化不产生字段", () => {
  assert.throws(() => accountChanges(row(), "   ", true, ""), /账号名称不能为空/);
  assert.deepEqual(accountChanges(row({ name: "账号一", enabled: true, priority: 5 }), "账号一", true, "5"), {});
});

test("accountChanges: 名称去空白后比较", () => {
  const changes = accountChanges(row({ name: "账号一" }), "  账号二  ", true, "");
  assert.deepEqual(changes, { name: "账号二" });
});

test("accountChanges: 只有 agent2api 能改 enabled 与 priority", () => {
  const agent2api = accountChanges(row({ engine: "agent2api", enabled: true, priority: 5 }), "账号一", false, "9");
  assert.deepEqual(agent2api, { enabled: false, priority: 9 });

  const magpie = accountChanges(
    row({ engine: "magpie", enabled: true, priority: 5 }),
    "账号一",
    false,
    "9",
  );
  assert.deepEqual(magpie, {});
});

test("accountChanges: 优先级必须是安全整数", () => {
  assert.throws(() => accountChanges(row(), "账号一", true, "1.5"), /优先级必须是安全整数/);
  assert.throws(() => accountChanges(row(), "账号一", true, "abc"), /优先级必须是安全整数/);
});
