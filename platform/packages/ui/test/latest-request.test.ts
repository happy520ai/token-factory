import { test } from "node:test";
import assert from "node:assert/strict";
import { LatestRequestGate } from "../src/latest-request.js";

interface Calls {
  success: Array<{ value: unknown; key: string; generation: number }>;
  error: Array<{ error: unknown; key: string; generation: number }>;
  loading: Array<{ loading: boolean; key: string; generation: number }>;
  superseded: Array<{ key: string; generation: number }>;
}

function gate() {
  const calls: Calls = { success: [], error: [], loading: [], superseded: [] };
  const instance = new LatestRequestGate<unknown>({
    onSuccess: (value, key, generation) => calls.success.push({ value, key, generation }),
    onError: (error, key, generation) => calls.error.push({ error, key, generation }),
    onLoading: (loading, key, generation) => calls.loading.push({ loading, key, generation }),
    onSuperseded: (key, generation) => calls.superseded.push({ key, generation }),
  });
  return { instance, calls };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("最新请求成功：loading 成对且回调带 key/generation", async () => {
  const { instance, calls } = gate();
  await instance.run("a", async () => "value-a");
  assert.deepEqual(calls.success, [{ value: "value-a", key: "a", generation: 1 }]);
  assert.deepEqual(calls.loading, [
    { loading: true, key: "a", generation: 1 },
    { loading: false, key: "a", generation: 1 },
  ]);
  assert.equal(instance.pendingKey, null);
});

test("同 key 在途复用同一 promise，不重复发请求", async () => {
  const { instance, calls } = gate();
  let starts = 0;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const first = instance.run("a", async () => { starts += 1; await blocked; return "slow"; });
  const second = instance.run("a", async () => { starts += 1; return "second"; });
  assert.equal(first, second);
  assert.equal(starts, 1);
  assert.equal(instance.isPending("a"), true);
  release(undefined);
  assert.equal(await first, "slow");
  assert.equal(calls.success.length, 1);
});

test("切换 key：旧请求的 success 被丢弃，新请求胜出", async () => {
  const { instance, calls } = gate();
  let releaseOld;
  const oldGate = new Promise((resolve) => { releaseOld = resolve; });
  const oldRun = instance.run("a", async () => { await oldGate; return "old"; });
  const newRun = instance.run("b", async () => "new");
  assert.equal(await newRun, "new");
  releaseOld(undefined);
  assert.equal(await oldRun, undefined);
  assert.deepEqual(calls.success, [{ value: "new", key: "b", generation: 2 }]);
  assert.deepEqual(calls.superseded, [{ key: "a", generation: 1 }]);
  // 旧请求的 finally 不得把新请求的 loading 关掉。
  assert.deepEqual(calls.loading, [
    { loading: true, key: "a", generation: 1 },
    { loading: true, key: "b", generation: 2 },
    { loading: false, key: "b", generation: 2 },
  ]);
});

test("切换 key：旧请求的失败不会冒到 onError", async () => {
  const { instance, calls } = gate();
  let rejectOld;
  const oldGate = new Promise((_, reject) => { rejectOld = reject; });
  const oldRun = instance.run("a", async () => { await oldGate; return "old"; });
  await instance.run("b", async () => "new");
  rejectOld(new Error("old failure"));
  assert.equal(await oldRun, undefined);
  assert.deepEqual(calls.error, []);
});

test("最新请求失败：错误归到当前 key，loading 正常收尾", async () => {
  const { instance, calls } = gate();
  const failure = new Error("boom");
  assert.equal(await instance.run("a", async () => { throw failure; }), undefined);
  assert.deepEqual(calls.error, [{ error: failure, key: "a", generation: 1 }]);
  assert.deepEqual(calls.loading.map((entry) => entry.loading), [true, false]);
  assert.equal(instance.pendingKey, null);
});

test("dispose 后：在途请求静默、后续 run 直接返回 undefined", async () => {
  const { instance, calls } = gate();
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const inFlight = instance.run("a", async () => { await blocked; return "late"; });
  instance.dispose();
  assert.equal(instance.isDisposed, true);
  assert.equal(instance.pendingKey, null);
  release(undefined);
  assert.equal(await inFlight, undefined);
  const after = await instance.run("b", async () => "after-dispose");
  assert.equal(after, undefined);
  await flush();
  assert.deepEqual(calls.success, []);
  assert.deepEqual(calls.error, []);
  assert.deepEqual(calls.loading, [{ loading: true, key: "a", generation: 1 }]);
});

test("abort 信号传给 task：切换 key 时旧请求收到 reason: aborted", async () => {
  const { instance } = gate();
  let oldSignal: AbortSignal | undefined;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const oldRun = instance.run("a", async (signal) => { oldSignal = signal; await blocked; return "old"; });
  await instance.run("b", async () => "new");
  assert.equal(oldSignal?.aborted, true);
  release(undefined);
  await oldRun;
});

test("pendingKey / isPending 只反映当前 active 请求", async () => {
  const { instance } = gate();
  assert.equal(instance.pendingKey, null);
  assert.equal(instance.isPending("a"), false);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const run = instance.run("a", async () => { await blocked; return "done"; });
  assert.equal(instance.pendingKey, "a");
  assert.equal(instance.isPending("a"), true);
  assert.equal(instance.isPending("b"), false);
  release(undefined);
  await run;
  assert.equal(instance.isPending("a"), false);
});
