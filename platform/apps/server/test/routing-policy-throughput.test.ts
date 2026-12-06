/**
 * 路由策略吞吐基准（确定性、无真实上游）。
 *
 * 只断言结构性指标：
 * - 整池读取次数（accounts/usage/models 在 TTL 内只读一次）；
 * - 队列读取的受限并发（峰值 <=4、批次边界完整）；
 * - profile 写入保持串行；
 * - 500 模型整轮的墙钟只记录输出，不做脆弱断言（本机波动大）。
 *
 * 不发真实上游请求，不依赖计时精度，可与其他测试并行/重复运行。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Agent2ApiAdapter } from "@coding-hub/engines";
import { RoutingPolicy, type RoutingPolicyOptions } from "../src/routing-policy.js";

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
/** 模拟一次队列读取的确定性延迟（微任务级，不依赖墙钟）。 */
const READ_YIELD = () => new Promise<void>((resolve) => setImmediate(resolve));

interface BenchFleet {
  accountCount: number;
  modelCount: number;
  queueLatencyMs: number;
}

interface BenchStats {
  reads: { accounts: number; usage: number; models: number; queues: number };
  queueConcurrent: number;
  queuePeak: number;
  writes: number;
  writeConcurrent: number;
  writePeak: number;
  saved: Array<{ model: string; profile: Record<string, unknown> | null }>;
  wallMs: number;
}

function benchAdapter(fleet: BenchFleet, stats: BenchStats): Agent2ApiAdapter {
  const accounts = Array.from({ length: fleet.accountCount }, (_unused, index) => ({
    id: `acc-${index}`,
    provider: index % 2 === 0 ? "p1" : "p2",
    displayName: `ACC-${index}`,
    enabled: true,
  }));
  const usage = accounts.map((account, index) => ({
    id: account.id,
    at: NOW,
    usage: { credits: [{ remain: 100 - index, expireAt: NOW + DAY }] },
  }));
  const models = Array.from({ length: fleet.modelCount }, (_unused, index) => ({ id: `model-${index}` }));
  return {
    accountRecords: async () => {
      stats.reads.accounts += 1;
      await READ_YIELD();
      return accounts;
    },
    usageResults: async () => {
      stats.reads.usage += 1;
      await READ_YIELD();
      return usage;
    },
    models: async () => {
      stats.reads.models += 1;
      await READ_YIELD();
      return models;
    },
    routingQueue: async (model: string) => {
      stats.reads.queues += 1;
      stats.queueConcurrent += 1;
      stats.queuePeak = Math.max(stats.queuePeak, stats.queueConcurrent);
      try {
        if (fleet.queueLatencyMs > 0) await new Promise((resolve) => setTimeout(resolve, fleet.queueLatencyMs));
        else await READ_YIELD();
        const entries = accounts.slice(0, 8).map((account) => ({
          id: account.id,
          provider: account.provider,
          state: "usable",
        }));
        return { ordered: entries, blocked: [] };
      } finally {
        stats.queueConcurrent -= 1;
      }
    },
    saveRoutingProfile: async (model: string, profile: Record<string, unknown> | null) => {
      stats.writes += 1;
      stats.writeConcurrent += 1;
      stats.writePeak = Math.max(stats.writePeak, stats.writeConcurrent);
      try {
        await READ_YIELD();
        stats.saved.push({ model, profile });
      } finally {
        stats.writeConcurrent -= 1;
      }
    },
  } as unknown as Agent2ApiAdapter;
}

function benchSetup(fleet: BenchFleet, intervalMs = 30_000, queueConcurrency = 4) {
  const stats: BenchStats = {
    reads: { accounts: 0, usage: 0, models: 0, queues: 0 },
    queueConcurrent: 0,
    queuePeak: 0,
    writes: 0,
    writeConcurrent: 0,
    writePeak: 0,
    saved: [],
    wallMs: 0,
  };
  const adapter = benchAdapter(fleet, stats);
  const options: RoutingPolicyOptions = {
    enabled: true,
    expiryDays: 3,
    intervalMs,
    queueConcurrency,
    spreadStrategy: "rotate",
    spreadSticky: "session",
    trackedModels: () => Array.from({ length: fleet.modelCount }, (_unused, index) => `model-${index}`),
  };
  const policy = new RoutingPolicy(adapter, () => {}, options);
  return { policy, options, stats };
}

test("基准：整轮 500 模型 × 129 账号 —— 整池读 1 次、队列并发 <=4、写串行", async () => {
  const fleet: BenchFleet = { accountCount: 129, modelCount: 500, queueLatencyMs: 0 };
  const { policy, stats } = benchSetup(fleet);
  const startedAt = performance.now();
  const snapshot = await policy.runNow();
  stats.wallMs = performance.now() - startedAt;

  assert.equal(snapshot.scopeSize, 500);
  assert.equal(snapshot.mode, "expiry");
  assert.equal(stats.reads.accounts, 1, "整轮扫描只读取一次账号池");
  assert.equal(stats.reads.usage, 1, "整轮扫描只读取一次额度快照");
  assert.equal(stats.reads.models, 1, "整轮扫描只读取一次模型目录");
  assert.equal(stats.reads.queues, 500);
  assert.equal(stats.saved.length, 500);
  assert.ok(stats.queuePeak <= 4, `队列并发峰值必须 <=4，实测 ${stats.queuePeak}`);
  assert.ok(stats.queuePeak >= 2, `受限并发应实际生效（>=2），实测 ${stats.queuePeak}`);
  assert.ok(stats.writePeak <= 1, `profile 写入必须串行，实测峰值 ${stats.writePeak}`);
  console.log(
    `[bench] 500 模型整轮：池读取 ${stats.reads.accounts}/${stats.reads.usage}/${stats.reads.models} 次，` +
    `队列 ${stats.reads.queues} 次（峰值并发 ${stats.queuePeak}），写 ${stats.saved.length} 次（峰值 ${stats.writePeak}），` +
    `墙钟 ${stats.wallMs.toFixed(1)}ms（仅记录，不作为断言）`,
  );
});

test("基准：串行读对照 —— 队列读取逐个 await 时并发峰值恒为 1（对照实现正确性）", async () => {
  const fleet: BenchFleet = { accountCount: 4, modelCount: 2, queueLatencyMs: 0 };
  const { stats } = benchSetup(fleet);
  // 直接用同一适配器逐个串行读取，验证并发计数器只在真正并行时增长。
  const adapter = benchAdapter(fleet, stats);
  await adapter.routingQueue("model-0");
  await adapter.routingQueue("model-1");
  assert.equal(stats.queuePeak, 1, "串行读取不产生并发");
  assert.equal(stats.reads.queues, 2);
});

test("基准：并行 prepare 多个新模型共享一次整池读取", async () => {
  const fleet: BenchFleet = { accountCount: 8, modelCount: 6, queueLatencyMs: 0 };
  const { policy, stats } = benchSetup(fleet);
  // 先跑一轮让目录进入 tracked scope 之外也无妨：prepare 走单模型路径。
  const results = await Promise.all(
    Array.from({ length: 6 }, (_unused, index) => policy.prepareModel(`model-${index}`)),
  );
  assert.deepEqual(results, Array(6).fill(true));
  assert.equal(stats.reads.accounts, 1, "并行 prepare 只触发一次整池读取");
  assert.equal(stats.reads.usage, 1);
  assert.equal(stats.reads.models, 1);
  assert.equal(stats.reads.queues, 6);
  assert.equal(stats.saved.length, 6);
  assert.ok(stats.queuePeak <= 4, `单模型 prepare 不引入超过 4 的队列并发，实测 ${stats.queuePeak}`);
});

test("基准：同一 40 模型池串行/4路对照 —— 配置结果一致、仅记录墙钟", async () => {
  const fleet: BenchFleet = { accountCount: 8, modelCount: 40, queueLatencyMs: 20 };
  const serial = benchSetup(fleet, 30_000, 1);
  const parallel = benchSetup(fleet, 30_000, 4);
  for (const run of [serial, parallel]) {
    const startedAt = performance.now();
    const snapshot = await run.policy.runNow();
    run.stats.wallMs = performance.now() - startedAt;
    assert.equal(snapshot.scopeSize, 40);
    assert.deepEqual(run.stats.reads, { accounts: 1, usage: 1, models: 1, queues: 40 });
    assert.equal(run.stats.saved.length, 40);
    assert.equal(run.stats.writePeak, 1, "两种配置都保持写入串行");
  }

  assert.equal(serial.stats.queuePeak, 1, "关闭受限并行时严格串行读队列");
  assert.equal(parallel.stats.queuePeak, 4, "4路读上限确实生效");
  assert.deepEqual(parallel.stats.saved, serial.stats.saved, "受限并行不改变 profile 内容或写入次序");
  console.log(
    `[bench] 40 模型 × 20ms 队列延迟：串行 ${serial.stats.wallMs.toFixed(1)}ms，` +
    `4路 ${parallel.stats.wallMs.toFixed(1)}ms，` +
    `加速 ${(serial.stats.wallMs / parallel.stats.wallMs).toFixed(2)}x（仅本地模拟，不作为墙钟断言）`,
  );
});
