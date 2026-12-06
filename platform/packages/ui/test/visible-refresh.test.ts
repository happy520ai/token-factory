import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MIN_REFRESH_GAP_MS, subscribeVisibleRefresh } from "../src/visible-refresh.ts";

type Listener = () => void;

/** 临时替换全局成员并在用例结束后还原（document/window 在 Node 里原本不存在）。 */
function stubGlobal(t: TestContext, name: string, value: unknown): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete (globalThis as Record<string, unknown>)[name];
  });
}

/** 最小化的 document/window 假环境：只提供 hook 用到的几个成员。 */
function fakePage(t: TestContext, visible = true) {
  const listeners = new Map<string, Array<Listener>>();
  const on = (target: Map<string, Array<Listener>>, type: string, listener: Listener) => {
    const list = target.get(type) ?? [];
    list.push(listener);
    target.set(type, list);
  };
  const off = (target: Map<string, Array<Listener>>, type: string, listener: Listener) => {
    const list = (target.get(type) ?? []).filter((item) => item !== listener);
    target.set(type, list);
  };
  const documentStub = {
    visibilityState: visible ? "visible" : "hidden",
    addEventListener: (type: string, listener: Listener) => on(listeners, `document:${type}`, listener),
    removeEventListener: (type: string, listener: Listener) => off(listeners, `document:${type}`, listener),
  };
  let intervalId = 0;
  const intervals = new Map<number, Listener>();
  const cleared: number[] = [];
  const windowStub = {
    addEventListener: (type: string, listener: Listener) => on(listeners, `window:${type}`, listener),
    removeEventListener: (type: string, listener: Listener) => off(listeners, `window:${type}`, listener),
    setInterval: (listener: Listener) => {
      intervalId += 1;
      intervals.set(intervalId, listener);
      return intervalId;
    },
    clearInterval: (id: number) => {
      cleared.push(id);
      intervals.delete(id);
    },
  };
  stubGlobal(t, "document", documentStub);
  stubGlobal(t, "window", windowStub);
  const emit = (key: string) => {
    for (const listener of [...(listeners.get(key) ?? [])]) listener();
  };
  return {
    emit,
    intervals,
    cleared,
    listenerCount: (key: string) => listeners.get(key)?.length ?? 0,
    setVisible: (next: boolean) => {
      documentStub.visibilityState = next ? "visible" : "hidden";
    },
  };
}

test("可见期间按间隔补读；回到页面（visibilitychange/focus）立即补读，间隔内不重复", (t) => {
  const page = fakePage(t);
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  let calls = 0;
  const stop = subscribeVisibleRefresh(() => { calls += 1; }, { intervalMs: 60_000 });

  assert.equal(page.intervals.size, 1, "可见时启动一个定时器");
  // 定时器触发一次
  clock += 60_000;
  for (const tick of page.intervals.values()) tick();
  assert.equal(calls, 1);

  // 切走再切回：visibilitychange 与 focus 先后触发，只补读一次
  page.setVisible(false);
  page.emit("document:visibilitychange");
  clock += 60_000;
  page.setVisible(true);
  page.emit("document:visibilitychange");
  page.emit("window:focus");
  assert.equal(calls, 2, "focus 紧跟 visibilitychange 时不重复补读");

  clock += MIN_REFRESH_GAP_MS;
  page.emit("window:focus");
  assert.equal(calls, 3, "过了最小间隔后 focus 再补读一次");

  stop();
  assert.equal(page.intervals.size, 0, "停止后不再有定时器");
  assert.equal(page.listenerCount("document:visibilitychange"), 0);
  assert.equal(page.listenerCount("window:focus"), 0);
});

test("页面隐藏时不补读；隐藏期间停表，重新可见时恢复", (t) => {
  const page = fakePage(t);
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  let calls = 0;
  const stop = subscribeVisibleRefresh(() => { calls += 1; }, { intervalMs: 30_000 });

  page.setVisible(false);
  page.emit("document:visibilitychange");
  assert.equal(page.cleared.length, 1, "隐藏即停表");
  clock += 30_000;
  page.emit("window:focus");
  assert.equal(calls, 0, "隐藏状态下 focus 也不补读");

  page.setVisible(true);
  page.emit("document:visibilitychange");
  assert.equal(calls, 1, "重新可见立即补读");
  assert.equal(page.intervals.size, 1, "定时器恢复");
  stop();
});

test("intervalMs<=0 只在回到页面时补读；isEnabled 返回 false 时跳过", (t) => {
  const page = fakePage(t);
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  let calls = 0;
  let enabled = true;
  const stop = subscribeVisibleRefresh(() => { calls += 1; }, { intervalMs: 0, isEnabled: () => enabled });

  assert.equal(page.intervals.size, 0, "不启动定时器");
  enabled = false;
  page.emit("window:focus");
  assert.equal(calls, 0, "被 isEnabled 拦下");
  enabled = true;
  clock += MIN_REFRESH_GAP_MS;
  page.emit("window:focus");
  assert.equal(calls, 1);
  stop();
});

test("refresh 抛错或返回拒绝的 Promise 都被吞掉，不打断后续补读", async (t) => {
  const page = fakePage(t);
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  let calls = 0;
  const stop = subscribeVisibleRefresh(() => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error("network down")) : (() => { throw new Error("boom"); })();
  }, { intervalMs: 0 });

  page.emit("window:focus");
  clock += MIN_REFRESH_GAP_MS;
  page.emit("window:focus");
  assert.equal(calls, 2, "第一次失败不影响第二次");
  await Promise.resolve();
  stop();
});
