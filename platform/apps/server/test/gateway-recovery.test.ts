import { test } from "node:test";
import assert from "node:assert/strict";
import { EngineRecoveryTracker } from "../src/gateway-recovery.js";

test("回捞先冷却，再以三次真实成功渐进解除惩罚", () => {
  const tracker = new EngineRecoveryTracker(100, 400, 3);
  const failedAt = 10_000;
  tracker.noteFailure("gpt-6.2-sol", "agent2api", failedAt);
  assert.equal(tracker.penalized("gpt-6.2-sol", "agent2api", failedAt + 99), true);
  assert.equal(tracker.penalty("gpt-6.2-sol", "agent2api", failedAt + 99), 1);
  assert.equal(tracker.penalized("gpt-6.2-sol", "agent2api", failedAt + 100), false);
  assert.equal(tracker.penalty("gpt-6.2-sol", "agent2api", failedAt + 100), 1);

  tracker.noteSuccess("gpt-6.2-sol", "agent2api", failedAt + 101);
  assert.equal(tracker.penalty("gpt-6.2-sol", "agent2api", failedAt + 101), 2 / 3);
  tracker.noteSuccess("gpt-6.2-sol", "agent2api", failedAt + 102);
  assert.equal(tracker.penalty("gpt-6.2-sol", "agent2api", failedAt + 102), 1 / 3);
  tracker.noteSuccess("gpt-6.2-sol", "agent2api", failedAt + 103);
  assert.equal(tracker.penalty("gpt-6.2-sol", "agent2api", failedAt + 103), 0);
});

test("冷却后只放行一个半开探测，探测超时后自动释放占位", () => {
  const tracker = new EngineRecoveryTracker(100, 400, 3, 2048, 500);
  tracker.noteFailure("gpt-6.2-sol", "agent2api", 10_000);
  assert.equal(tracker.beginProbe("gpt-6.2-sol", "agent2api", 10_100), true);
  assert.equal(tracker.beginProbe("gpt-6.2-sol", "agent2api", 10_101), false);
  assert.equal(tracker.penalized("gpt-6.2-sol", "agent2api", 10_101), true);
  assert.equal(tracker.beginProbe("gpt-6.2-sol", "agent2api", 10_601), true);
  tracker.releaseProbe("gpt-6.2-sol", "agent2api");
  assert.equal(tracker.penalized("gpt-6.2-sol", "agent2api", 10_602), false);
});

test("连续失败按上限递增冷却，其他模型与引擎互不污染", () => {
  const tracker = new EngineRecoveryTracker(100, 250, 3);
  tracker.noteFailure("gpt-6.2-sol", "agent2api", 1_000);
  tracker.noteFailure("gpt-6.2-sol", "agent2api", 1_050);
  assert.equal(tracker.penalized("gpt-6.2-sol", "agent2api", 1_249), true);
  assert.equal(tracker.penalized("gpt-6.2-sol", "agent2api", 1_300), false);
  assert.equal(tracker.penalized("gpt-6.2-sol", "magpie", 1_050), false);
  assert.equal(tracker.penalized("claude-fable-5.2", "agent2api", 1_050), false);
});
