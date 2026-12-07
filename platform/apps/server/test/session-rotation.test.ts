import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bindWitnessStore,
  clearRotationState,
  clearStreamUnstable,
  clearTurnCapWitness,
  markStreamUnstable,
  retryBudgetExceeded,
  streamUnstableNow,
  turnCapWitnessed,
  witnessTurnCap,
} from "../src/gateway.js";

// 这组用例覆盖 20 轮会话上限的见证原语：内存缓存 + 持久化双读、
// TTL 过期、以及重启后仍要记得「这家会拒轮次」的证据。
// 都是纯函数/内存状态，不触网、不起服务。

const HOUR = 60 * 60 * 1000;
const NOW = 1_760_000_000_000;

/** 内存 kv 替身：只实现 kvGet/kvSet，够 witnessStore 判定使用。 */
function memoryStore() {
  const data = new Map<string, string>();
  return {
    data,
    kvGet: (key: string) => data.get(key) ?? null,
    kvSet: (key: string, value: string) => { data.set(key, value); },
  };
}

function reset() {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  bindWitnessStore(null);
}

test("witnessTurnCap / turnCapWitnessed: 六小时内有效，过期失效", () => {
  reset();
  try {
    witnessTurnCap("k1", NOW);
    assert.equal(turnCapWitnessed("k1", NOW + 1), true);
    assert.equal(turnCapWitnessed("k1", NOW + 6 * HOUR - 1), true);
    assert.equal(turnCapWitnessed("k1", NOW + 6 * HOUR + 1), false);
  } finally {
    reset();
  }
});

test("turnCapWitnessed: 没见证过的键一律 false", () => {
  reset();
  try {
    assert.equal(turnCapWitnessed("never-seen", NOW), false);
  } finally {
    reset();
  }
});

test("见证写进持久化存储：重启（清内存）后仍然有效", () => {
  reset();
  try {
    const store = memoryStore();
    bindWitnessStore(store);
    witnessTurnCap("k2", NOW);
    const persistedKey = [...store.data.keys()].find((key) => key.includes("turn-cap-witness"));
    assert.ok(persistedKey, "应写入 turn-cap-witness 键");

    // 模拟重启：只清内存缓存，保留 store。
    clearTurnCapWitness();
    assert.equal(turnCapWitnessed("k2", NOW + HOUR), true);
  } finally {
    reset();
  }
});

test("turnCapWitnessed: 持久化值过期后不再采信，并清掉内存缓存", () => {
  reset();
  try {
    const store = memoryStore();
    bindWitnessStore(store);
    witnessTurnCap("k3", NOW);
    clearTurnCapWitness();
    assert.equal(turnCapWitnessed("k3", NOW + 7 * HOUR), false);
  } finally {
    reset();
  }
});

test("turnCapWitnessed: 持久化内容损坏时按未见证处理，不抛错", () => {
  reset();
  try {
    const store = memoryStore();
    bindWitnessStore(store);
    const key = "gateway:turn-cap-witness:k4";
    store.kvSet(key, "not-a-number");
    assert.equal(turnCapWitnessed("k4", NOW), false);
  } finally {
    reset();
  }
});

test("bindWitnessStore: 结构不完整的对象被忽略，不影响内存路径", () => {
  reset();
  try {
    bindWitnessStore({ kvGet: () => null } as never);
    witnessTurnCap("k5", NOW);
    assert.equal(turnCapWitnessed("k5", NOW + HOUR), true);
  } finally {
    reset();
  }
});

test("markStreamUnstable / streamUnstableNow: 五分钟内有效", () => {
  reset();
  try {
    markStreamUnstable("s1", NOW);
    assert.equal(streamUnstableNow("s1", NOW + 1), true);
    assert.equal(streamUnstableNow("s1", NOW + 5 * 60_000 - 1), true);
    assert.equal(streamUnstableNow("s1", NOW + 5 * 60_000 + 1), false);
  } finally {
    reset();
  }
});

test("streamUnstableNow: 持久化后重启仍有效，过期则失效", () => {
  reset();
  try {
    const store = memoryStore();
    bindWitnessStore(store);
    markStreamUnstable("s2", NOW);
    clearStreamUnstable();
    assert.equal(streamUnstableNow("s2", NOW + 60_000), true);
    clearStreamUnstable();
    assert.equal(streamUnstableNow("s2", NOW + 6 * 60_000), false);
  } finally {
    reset();
  }
});

test("不同键互不干扰", () => {
  reset();
  try {
    witnessTurnCap("a", NOW);
    markStreamUnstable("b", NOW);
    assert.equal(turnCapWitnessed("b", NOW + 1), false);
    assert.equal(streamUnstableNow("a", NOW + 1), false);
    assert.equal(turnCapWitnessed("a", NOW + 1), true);
    assert.equal(streamUnstableNow("b", NOW + 1), true);
  } finally {
    reset();
  }
});

test("retryBudgetExceeded: 超过 150 秒才判超预算", () => {
  assert.equal(retryBudgetExceeded(NOW, NOW), false);
  assert.equal(retryBudgetExceeded(NOW, NOW + 150_000), false);
  assert.equal(retryBudgetExceeded(NOW, NOW + 150_001), true);
});

test("retryBudgetExceeded: 时钟回拨不误判超预算", () => {
  assert.equal(retryBudgetExceeded(NOW, NOW - 60_000), false);
});

test("clearTurnCapWitness / clearStreamUnstable: 只清内存，不删持久化证据", () => {
  reset();
  try {
    const store = memoryStore();
    bindWitnessStore(store);
    witnessTurnCap("k6", NOW);
    clearTurnCapWitness();
    // 内存被清但持久化仍在：下一次查询会重新加载。
    assert.equal(turnCapWitnessed("k6", NOW + 1), true);
  } finally {
    reset();
  }
});
