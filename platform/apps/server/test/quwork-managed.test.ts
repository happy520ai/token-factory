import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretBox, Store } from "@coding-hub/core";
import {
  QuworkAuthError,
  QuworkManagedManager,
} from "../src/quwork-managed.js";

// 只覆盖不触网的部分：会话落库、公开投影、启用开关、串行化与损坏保护。
// refresh / sync / 签到 都依赖真实上游，属于集成测试范畴，这里不伪造。

const SECRET = "1".repeat(64);

function makeManager(options: { now?: () => number; dailyCheckin?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hub-quwork-"));
  const store = new Store(join(dir, "test.db"));
  const secrets = new SecretBox(SECRET);
  const logs: string[] = [];
  const manager = new QuworkManagedManager({
    store,
    secrets,
    now: options.now,
    dailyCheckin: options.dailyCheckin ?? false,
    log: (message: string) => logs.push(message),
    // 不提供 refresh/sync 实现：用例不会走到那里。
  } as never);
  return {
    manager,
    store,
    secrets,
    logs,
    cleanup() {
      manager.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function session(userId: string) {
  return {
    accessToken: `access-${userId}`,
    llmToken: `llm-${userId}`,
    expiresAt: "2030-01-01T00:00:00Z",
    user: { id: userId },
  };
}

test("enroll: 落库后 list 可见，且公开字段不含任何凭证", async () => {
  const context = makeManager();
  try {
    const record = await context.manager.enroll(session("1001") as never, "主账号");
    assert.equal(record.userId, "1001");
    assert.equal(record.alias, "主账号");
    assert.equal(record.hasSession, true);

    const publicJson = JSON.stringify(context.manager.list());
    for (const secret of ["access-1001", "llm-1001"]) {
      assert.equal(publicJson.includes(secret), false, `公开投影不得包含 ${secret}`);
    }
    for (const key of ["session", "phone", "accessToken", "llmToken"]) {
      assert.equal(publicJson.includes(`"${key}"`), false, `公开投影不得包含字段 ${key}`);
    }
  } finally {
    context.cleanup();
  }
});

test("enroll: 缺身份或缺凭证一律拒绝", async () => {
  const context = makeManager();
  try {
    await assert.rejects(
      () => context.manager.enroll({ accessToken: "a", llmToken: "l" } as never),
      (error) => error instanceof QuworkAuthError,
    );
    await assert.rejects(
      () => context.manager.enroll({ user: { id: "1" }, llmToken: "l" } as never),
      (error) => error instanceof QuworkAuthError,
    );
    await assert.rejects(
      () => context.manager.enroll({ user: { id: "1" }, accessToken: "a" } as never),
      (error) => error instanceof QuworkAuthError,
    );
    assert.deepEqual(context.manager.list(), []);
  } finally {
    context.cleanup();
  }
});

test("enroll: 同一 userId 重复登记是覆盖而不是新增", async () => {
  const context = makeManager();
  try {
    const first = await context.manager.enroll(session("2002") as never, "旧名");
    const second = await context.manager.enroll(session("2002") as never, "新名");
    assert.equal(context.manager.list().length, 1);
    assert.equal(first.id, second.id, "稳定身份不变");
    assert.equal(second.alias, "新名");
    assert.equal(second.refreshCount, 0, "重新登记应清掉上次状态");
  } finally {
    context.cleanup();
  }
});

test("enroll: 不同 userId 各自独立", async () => {
  const context = makeManager();
  try {
    await context.manager.enroll(session("3003") as never, "A");
    await context.manager.enroll(session("4004") as never, "B");
    const list = context.manager.list();
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((item) => item.userId).sort(), ["3003", "4004"]);
  } finally {
    context.cleanup();
  }
});

test("enroll: 未给名称时用默认别名", async () => {
  const context = makeManager();
  try {
    const record = await context.manager.enroll(session("5005") as never);
    assert.equal(record.alias, "QuWork 账号");
  } finally {
    context.cleanup();
  }
});

test("setEnabled: 切换后立刻反映在列表里，未知 id 报错", async () => {
  const context = makeManager();
  try {
    const record = await context.manager.enroll(session("6006") as never, "开关测试");
    assert.equal(record.enabled, true);
    const paused = await context.manager.setEnabled(record.id, false);
    assert.equal(paused.enabled, false);
    assert.equal(context.manager.list()[0]?.enabled, false);
    const resumed = await context.manager.setEnabled(record.id, true);
    assert.equal(resumed.enabled, true);
    await assert.rejects(() => context.manager.setEnabled("f".repeat(64), false), /账号不存在/);
  } finally {
    context.cleanup();
  }
});

test("load: 密文损坏时报错而不是当空列表（避免覆盖可恢复数据）", async () => {
  const context = makeManager();
  try {
    await context.manager.enroll(session("7007") as never, "损坏测试");
    // 托管记录的键是 secret:quwork-managed；写入垃圾密文模拟密钥错配。
    const keys = (context.store.db.prepare("SELECT key FROM kv").all() as Array<{ key: string }>)
      .map((row) => row.key)
      .filter((key) => key.includes("quwork"));
    assert.deepEqual(keys, ["secret:quwork-managed"], `实际键：${keys.join(",")}`);
    for (const key of keys) context.store.kvSet(key, "not-a-valid-envelope");
    assert.throws(() => context.manager.list(), /无法读取，请检查加密密钥与数据备份/);
  } finally {
    context.cleanup();
  }
});

test("enroll: 写盘内容是密文，明文凭证不落库", async () => {
  const context = makeManager();
  try {
    await context.manager.enroll(session("8008") as never, "加密测试");
    const dump = (context.store.db.prepare("SELECT key, value FROM kv").all() as Array<{ key: string; value: string }>)
      .map((row) => `${row.key}=${row.value}`)
      .join("\n");
    assert.equal(dump.includes("access-8008"), false, "明文 accessToken 不得落库");
    assert.equal(dump.includes("llm-8008"), false, "明文 llmToken 不得落库");
  } finally {
    context.cleanup();
  }
});

test("stop: 停止后 serialize 拒绝新任务", async () => {
  const context = makeManager();
  try {
    await context.manager.enroll(session("9009") as never, "停止测试");
    context.manager.stop();
    await assert.rejects(
      () => context.manager.setEnabled(context.manager.list()[0]!.id, false),
      /QuWork 托管服务已停止/,
    );
  } finally {
    context.cleanup();
  }
});

test("并发 enroll 串行执行，不产生重复记录（lost update 保护）", async () => {
  const context = makeManager();
  try {
    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        context.manager.enroll(session(String(10_000 + index)) as never, `并发${index}`)),
    );
    const list = context.manager.list();
    assert.equal(list.length, 5);
    assert.equal(new Set(list.map((item) => item.userId)).size, 5);
  } finally {
    context.cleanup();
  }
});
