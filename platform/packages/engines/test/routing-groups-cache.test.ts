import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Agent2ApiAdapter, Agent2ApiError, type Agent2ApiRoutingGroup } from "@coding-hub/engines";

/**
 * 路由组工作区的缓存语义。引擎每次 `/api/routing/groups` 都要重建整份
 * 提供商×模型目录（427 个账号实测 56 秒），所以读走缓存、过期后台刷新，
 * 只有没有缓存的读者才等引擎；写入后以引擎返回的工作区为准。
 */

const GROUP: Agent2ApiRoutingGroup = {
  id: "wb-one",
  name: "WorkBoard one",
  model: "account-one",
  description: "",
  strategy: "order",
  sticky: "off",
  members: [{ id: "m-one", provider: "workbuddy", model: "glm-5", included: true, accounts: ["acc-1"] }],
};

interface Call {
  method: string;
  body: Record<string, unknown> | null;
}

function stubEngine(t: TestContext) {
  const calls: Call[] = [];
  const state = { groups: [] as Array<{ group: Agent2ApiRoutingGroup; revision: string }>, revision: "rev-1" };
  // While paused, GETs are answered only when `open()` runs — with the payload
  // captured at call time, like a read that was in flight across a write.
  const gate = { paused: false, release: [] as Array<() => void> };
  t.mock.method(globalThis, "fetch", async (input: unknown, init: RequestInit = {}) => {
    assert.equal(String(input), "http://127.0.0.1:1/api/routing/groups");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const method = init.method ?? "GET";
    calls.push({ method, body });
    if (method === "PUT") {
      const id = String(body?.id);
      const group = body?.group as Agent2ApiRoutingGroup | null;
      if (String(body?.revision) !== state.revision) {
        return new Response(JSON.stringify({ success: false, error: "revision mismatch" }), { status: 409 });
      }
      state.groups = group ? [...state.groups.filter((row) => row.group.id !== id), { group, revision: "rev-2" }] : state.groups.filter((row) => row.group.id !== id);
      state.revision = "rev-2";
    }
    const wire = JSON.stringify({
      success: true,
      data: { groups: state.groups, newRevision: state.revision, catalog: [{ provider: "workbuddy", model: "glm-5" }] },
    });
    const payload = new Response(wire, { status: 200 });
    if (method === "GET" && gate.paused) {
      return new Promise<Response>((resolve) => gate.release.push(() => resolve(payload)));
    }
    return payload;
  });
  const open = async (): Promise<void> => {
    gate.paused = false;
    for (const release of gate.release.splice(0)) release();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { calls, state, gate, open };
}

test("routingGroups: the second read answers from cache without another engine call", async (t) => {
  const engine = stubEngine(t);
  const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
  const first = await adapter.routingGroups();
  const second = await adapter.routingGroups();
  assert.equal(engine.calls.length, 1);
  assert.deepEqual(second, first);
  assert.deepEqual(
    first.catalog.map(({ provider, model }) => ({ provider, model })),
    [{ provider: "workbuddy", model: "glm-5" }],
  );
});

test("routingGroups: waitMs 0 with no cache rejects at once and leaves the engine read running", async (t) => {
  const engine = stubEngine(t);
  engine.gate.paused = true;
  const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
  await assert.rejects(adapter.routingGroups({ waitMs: 0 }), (error: unknown) => error instanceof Agent2ApiError && error.status === 504);
  assert.equal(engine.calls.length, 1, "the read was still started for the next reader");
  await engine.open();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await adapter.routingGroups({ waitMs: 0 })).newRevision, "rev-1");
  assert.equal(engine.calls.length, 1, "the finished read filled the cache");
});

test("routingGroups: a cold reader waits for the in-flight read instead of starting a second one", async (t) => {
  const engine = stubEngine(t);
  engine.gate.paused = true;
  const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
  const cold = adapter.routingGroups();
  const joined = adapter.routingGroups();
  await engine.open();
  assert.deepEqual(await joined, await cold);
  assert.equal(engine.calls.length, 1);
});

test("routingGroups: fresh re-reads the engine even when a snapshot is cached", async (t) => {
  const engine = stubEngine(t);
  const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
  await adapter.routingGroups();
  engine.state.revision = "rev-elsewhere";
  const fresh = await adapter.routingGroups({ fresh: true });
  assert.equal(fresh.newRevision, "rev-elsewhere");
  assert.equal(engine.calls.length, 2);
  assert.equal((await adapter.routingGroups()).newRevision, "rev-elsewhere", "the fresh read replaced the cache");
});

test("routingGroups: an expired snapshot answers at once while the engine refreshes in the background", async (t) => {
  const engine = stubEngine(t);
  t.mock.timers.enable({ apis: ["Date"] });
  const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
  await adapter.routingGroups();
  t.mock.timers.tick(6 * 60_000);
  engine.gate.paused = true;
  const before = engine.calls.length;
  const stale = adapter.routingGroups();
  assert.equal(engine.calls.length, before + 1, "the refresh was started");
  assert.equal((await stale).newRevision, "rev-1", "the stale snapshot did not wait for it");
  await engine.open();
});

test("saveRoutingGroup: the engine's answer becomes the cache, so the next read needs no engine call", async (t) => {
  const engine = stubEngine(t);
  const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
  await adapter.routingGroups();
  const saved = await adapter.saveRoutingGroup(GROUP.id, GROUP, "rev-1");
  assert.deepEqual(saved.groups.map((row) => row.group.id), ["wb-one"]);
  const reads = engine.calls.length;
  assert.deepEqual((await adapter.routingGroups()).groups.map((row) => row.group.id), ["wb-one"]);
  assert.equal(engine.calls.length, reads);
});

test("saveRoutingGroup: a refused write (409) surfaces the status and leaves the cache alone", async (t) => {
  const engine = stubEngine(t);
  const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
  await adapter.routingGroups();
  await assert.rejects(
    adapter.saveRoutingGroup(GROUP.id, GROUP, "rev-outdated"),
    (error: unknown) => error instanceof Agent2ApiError && error.status === 409,
  );
  assert.deepEqual((await adapter.routingGroups()).groups, []);
});

test("a read that was in flight across a write cannot replace the post-write snapshot", async (t) => {
  const engine = stubEngine(t);
  engine.gate.paused = true;
  const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
  const inflight = adapter.routingGroups({ waitMs: 60_000 });
  await adapter.saveRoutingGroup(GROUP.id, GROUP, "rev-1");
  await engine.open();
  assert.deepEqual((await inflight).groups, [], "the old reader still gets what it asked for");
  assert.deepEqual((await adapter.routingGroups()).groups.map((row) => row.group.id), ["wb-one"]);
  assert.equal((await adapter.routingGroups()).newRevision, "rev-2");
});

test("warmRoutingGroups: idempotent while a read is running, silent on failure", async (t) => {
  const engine = stubEngine(t);
  engine.gate.paused = true;
  const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
  adapter.warmRoutingGroups();
  adapter.warmRoutingGroups();
  assert.equal(engine.calls.length, 1);
  await engine.open();
  adapter.warmRoutingGroups();
  assert.equal(engine.calls.length, 1, "a cached workspace is not warmed again");
});

test("warmRoutingGroups: an unreachable engine does not throw", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("connection refused");
  }) as typeof fetch;
  try {
    const adapter = new Agent2ApiAdapter("http://127.0.0.1:1", "k");
    adapter.warmRoutingGroups();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    globalThis.fetch = previous;
  }
});
