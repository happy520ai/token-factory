import assert from "node:assert/strict";
import { test } from "node:test";
import { CCodeError, CCodeManager, ccodeStreamRedactor, parseCCodeInput, parseCCodeSession, parseCCodeSize } from "../src/ccode.js";
import type { CCodeEvent } from "../src/ccode.js";
import type { CCodeRuntime } from "../src/ccode-runtime.js";

const SIZE = { cols: 80, rows: 24 };
const SECRET = "sk-test-0123456789abcdef";

interface SpawnResult { process: FakeProcess; secrets: string[] }

/** Minimal node-pty-shaped process: write/resize/kill/onData/onExit with test-side emitters. */
class FakeProcess {
  writes: string[] = [];
  resizes: Array<{ cols: number; rows: number }> = [];
  killed = false;
  exitCode: number | null = null;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: { exitCode: number }) => void>();

  write(data: string): void { this.writes.push(data); }
  resize(cols: number, rows: number): void { this.resizes.push({ cols, rows }); }
  kill(): void { this.killed = true; }
  onData(listener: (data: string) => void): { dispose(): void } {
    this.dataListeners.add(listener);
    return { dispose: () => { this.dataListeners.delete(listener); } };
  }
  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void } {
    this.exitListeners.add(listener);
    return { dispose: () => { this.exitListeners.delete(listener); } };
  }
  emit(data: string): void { for (const listener of [...this.dataListeners]) listener(data); }
  exit(code: number): void {
    this.exitCode = code;
    for (const listener of [...this.exitListeners]) listener({ exitCode: code });
  }
}

function createManagerHarness(options: { now?: () => number; maxSessions?: number; idleMinutes?: number; secrets?: string[] } = {}) {
  const processes: FakeProcess[] = [];
  const state = {
    connectCalls: 0, closeCalls: 0, spawnCalls: 0,
    lastSpawnOptions: null as Record<string, unknown> | null,
    connectError: null as Error | null,
  };
  let spawnGate: { promise: Promise<SpawnResult>; resolve: (value: SpawnResult) => void; reject: (error: unknown) => void } | null = null;
  let connectGate: { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } | null = null;
  const secrets = options.secrets ?? [SECRET];
  const runtime = {
    status: async () => ({
      version: "1.2.3", model: "test-model", installed: true, terminalInstalled: true,
      configured: true, managedAccount: "acct-1", ready: true, issues: [] as string[],
      home: "/home/tester", workspace: "/workspace",
    }),
    connect: async () => {
      state.connectCalls += 1;
      if (state.connectError) { const error = state.connectError; state.connectError = null; throw error; }
      if (connectGate) await connectGate.promise;
    },
    spawn: async (spawnOptions: { cols: number; rows: number; title: string; mode: string }) => {
      state.spawnCalls += 1;
      state.lastSpawnOptions = { ...spawnOptions };
      if (spawnGate) return spawnGate.promise;
      const process = new FakeProcess();
      processes.push(process);
      return { process, secrets: [...secrets] };
    },
    close: () => { state.closeCalls += 1; },
  } as unknown as CCodeRuntime;
  const manager = new CCodeManager(runtime, { now: options.now, maxSessions: options.maxSessions, idleMinutes: options.idleMinutes });
  return {
    manager, processes, state,
    gateSpawn() {
      let resolve!: (value: SpawnResult) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<SpawnResult>((res, rej) => { resolve = res; reject = rej; });
      spawnGate = { promise, resolve, reject };
      return spawnGate;
    },
    gateConnect() {
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
      connectGate = { promise, resolve, reject };
      return connectGate;
    },
  };
}

function expectCCodeError(fn: () => unknown, statusCode: number, message?: RegExp): void {
  try { fn(); } catch (error) {
    assert.ok(error instanceof CCodeError, `expected CCodeError, got ${String(error)}`);
    assert.equal(error.statusCode, statusCode);
    if (message) assert.match(error.message, message);
    return;
  }
  assert.fail("expected CCodeError to be thrown");
}

async function expectCCodeRejection(fn: () => Promise<unknown>, statusCode: number, message?: RegExp): Promise<void> {
  await assert.rejects(fn(), (error: unknown) => {
    assert.ok(error instanceof CCodeError, `expected CCodeError, got ${String(error)}`);
    assert.equal(error.statusCode, statusCode);
    if (message) assert.match(error.message, message);
    return true;
  });
}

test("stream redactor strips secrets in-chunk, across chunks, longest first, and flushes a partial tail", () => {
  const secret = "sk-live-abcdef1234567890";
  const redact = ccodeStreamRedactor(["short", secret, "short", ""]);
  assert.equal(redact(`token=${secret}\n`), "token=[REDACTED]\n");
  // A chunk ending inside the secret holds only the possible secret prefix.
  assert.equal(redact("token=sk-live-abcdef"), "token=");
  assert.equal(redact("1234567890 and more"), "[REDACTED] and more");
  const flush = ccodeStreamRedactor([secret]);
  assert.equal(flush("tail sk-liv"), "tail ");
  assert.equal(flush("", true), "[REDACTED]");
  assert.equal(flush("clean"), "clean");
  // Longer secrets win over their prefixes, also when split across chunks.
  const longest = ccodeStreamRedactor(["KEY", "KEYLONGER"]);
  assert.equal(longest("value KEYLONGER! and more"), "value [REDACTED]! and more");
  // A tail shorter than a candidate key is held back as a possible secret prefix.
  const heldTail = ccodeStreamRedactor(["KEY", "KEYLONGER"]);
  assert.equal(heldTail("done tail KEYLONG"), "done tail ");
  assert.equal(heldTail("ER next"), "[REDACTED] next");
  const split = ccodeStreamRedactor(["KEY", "KEYLONGER"]);
  assert.equal(split("xKEY"), "x");
  assert.equal(split("LONGER y"), "[REDACTED] y");
  assert.equal(ccodeStreamRedactor([])("plain text"), "plain text");
});

test("size, session and input parsers enforce the terminal contract", () => {
  assert.deepEqual(parseCCodeSize({ cols: 20, rows: 5 }), { cols: 20, rows: 5 });
  assert.deepEqual(parseCCodeSize({ cols: 300, rows: 120 }), { cols: 300, rows: 120 });
  const badSizes = [null, "x", [], { cols: 19, rows: 24 }, { cols: 301, rows: 24 }, { cols: 80, rows: 4 }, { cols: 80, rows: 121 }, { cols: 80.5, rows: 24 }, { cols: "80", rows: 24 }, { rows: 24 }];
  for (const bad of badSizes) expectCCodeError(() => parseCCodeSize(bad), 400, /终端尺寸/);

  assert.deepEqual(parseCCodeSession({ cols: 80, rows: 24, mode: "connect", title: "  ops  " }), { cols: 80, rows: 24, mode: "connect", title: "ops" });
  assert.deepEqual(parseCCodeSession({ ...SIZE }), { cols: 80, rows: 24, mode: "open", title: "CCode 会话" });
  expectCCodeError(() => parseCCodeSession({ ...SIZE, cmd: "rm -rf /" }), 400, /不支持自定义命令/);
  expectCCodeError(() => parseCCodeSession({ ...SIZE, cwd: "/tmp" }), 400, /不支持自定义命令/);
  expectCCodeError(() => parseCCodeSession({ ...SIZE, mode: "shell" }), 400, /客户端模式/);
  expectCCodeError(() => parseCCodeSession({ ...SIZE, title: "x".repeat(61) }), 400, /会话名称/);
  expectCCodeError(() => parseCCodeSession({ ...SIZE, title: "bad\nname" }), 400, /会话名称/);
  expectCCodeError(() => parseCCodeSession({ ...SIZE, title: 42 }), 400, /会话名称/);

  assert.deepEqual(parseCCodeInput({ type: "input", data: "ls\n" }), { type: "input", data: "ls\n" });
  assert.deepEqual(parseCCodeInput({ type: "input", data: "x".repeat(16384) }), { type: "input", data: "x".repeat(16384) });
  assert.deepEqual(parseCCodeInput({ type: "resize", cols: 100, rows: 30 }), { type: "resize", cols: 100, rows: 30 });
  expectCCodeError(() => parseCCodeInput({ type: "input", data: "x".repeat(16385) }), 400, /无效或过大的终端消息/);
  // Multibyte payload counts bytes, not characters.
  expectCCodeError(() => parseCCodeInput({ type: "input", data: "字".repeat(5462) }), 400, /无效或过大的终端消息/);
  expectCCodeError(() => parseCCodeInput({ type: "input", data: "ok", extra: true }), 400);
  expectCCodeError(() => parseCCodeInput({ type: "resize", cols: 100, rows: 30, data: "x" }), 400);
  expectCCodeError(() => parseCCodeInput({ type: "paste", data: "x" }), 400);
  expectCCodeError(() => parseCCodeInput("ls"), 400);
});

test("manager exposes runtime status with per-owner sessions and limits only", async () => {
  const harness = createManagerHarness();
  const session = await harness.manager.create("owner-a", { ...SIZE });
  const status = await harness.manager.status("owner-a");
  assert.equal(status.version, "1.2.3");
  assert.equal(status.model, "test-model");
  assert.equal(status.ready, true);
  assert.deepEqual(status.limits, { maxSessions: 3, idleMinutes: 30 });
  assert.equal(status.sessions.length, 1);
  assert.equal(status.sessions[0].id, session.id);
  assert.deepEqual(await harness.manager.status("owner-b"), { ...status, sessions: [] });
  assert.deepEqual(Object.keys(session).sort(), ["cols", "createdAt", "exitCode", "id", "lastActivityAt", "rows", "status", "title"]);
  const custom = createManagerHarness({ maxSessions: 5, idleMinutes: 7 });
  assert.deepEqual((await custom.manager.status("owner-a")).limits, { maxSessions: 5, idleMinutes: 7 });
});

test("sessions are isolated per owner: get, list, ticket, attach, input and stop all 404 cross-owner", async () => {
  const harness = createManagerHarness();
  const a = await harness.manager.create("owner-a", { ...SIZE });
  await harness.manager.create("owner-b", { ...SIZE });
  assert.equal(harness.manager.list("owner-a").length, 1);
  assert.equal(harness.manager.list("owner-b").length, 1);
  expectCCodeError(() => harness.manager.get(a.id, "owner-b"), 404, /会话不存在/);
  expectCCodeError(() => harness.manager.ticket(a.id, "owner-b"), 404);
  expectCCodeError(() => harness.manager.attach(a.id, "owner-b", () => {}), 404);
  expectCCodeError(() => harness.manager.input(a.id, "owner-b", { type: "input", data: "x" }), 404);
  expectCCodeError(() => harness.manager.stop(a.id, "owner-b"), 404);
  assert.equal(harness.processes[0].killed, false, "another owner must not be able to stop a session");
});

test("connect configures the managed account and is gated by running sessions and in-flight configuration", async () => {
  const harness = createManagerHarness();
  await harness.manager.create("owner-a", { ...SIZE });
  await expectCCodeRejection(() => harness.manager.connect("owner-a"), 409, /请先结束运行中的会话/);
  harness.processes[0].exit(0);
  const gate = harness.gateConnect();
  const first = harness.manager.connect("owner-a");
  await expectCCodeRejection(() => harness.manager.connect("owner-a"), 409);
  await expectCCodeRejection(() => harness.manager.create("owner-a", { ...SIZE }), 409, /配置进行中/);
  gate.resolve();
  await first;
  assert.equal(harness.state.connectCalls, 1);
  await harness.manager.create("owner-a", { ...SIZE });
  // manager.connect refuses while any session is still running, so stop it first:
  // only then does the call reach the runtime and surface runtime connect failures.
  harness.processes.at(-1)!.exit(0);
  // Runtime connect failures reset the in-flight flag and surface to the caller (routes mask them).
  harness.state.connectError = new Error("connect ECONNREFUSED sk-test-0123456789abcdef");
  await assert.rejects(() => harness.manager.connect("owner-a"), /ECONNREFUSED/);
  await harness.manager.connect("owner-a");
  assert.equal(harness.state.connectCalls, 3);
});

test("session concurrency counts running plus pending spawns and rejects beyond maxSessions", async () => {
  const harness = createManagerHarness({ maxSessions: 2 });
  await harness.manager.create("owner-a", { ...SIZE });
  const gate = harness.gateSpawn();
  const pending = harness.manager.create("owner-a", { ...SIZE });
  await expectCCodeRejection(() => harness.manager.create("owner-a", { ...SIZE }), 429, /并发会话上限/);
  gate.resolve({ process: new FakeProcess(), secrets: [] });
  const created = await pending;
  assert.equal(created.status, "running");
  assert.deepEqual(harness.state.lastSpawnOptions, { cols: 80, rows: 24, mode: "open", title: "CCode 会话" });
  await expectCCodeRejection(() => harness.manager.create("owner-a", { ...SIZE }), 429);
  harness.processes.forEach((process) => process.exit(0));
  await harness.manager.create("owner-a", { ...SIZE });
});

test("logout epoch cancels a pending spawn: the late process is killed and create fails with 410", async () => {
  const harness = createManagerHarness({ maxSessions: 2 });
  await harness.manager.create("owner-a", { ...SIZE });
  const gate = harness.gateSpawn();
  const pending = harness.manager.create("owner-a", { ...SIZE });
  harness.manager.stopOwner("owner-a");
  const late = new FakeProcess();
  gate.resolve({ process: late, secrets: ["sk-late-cred"] });
  await expectCCodeRejection(() => pending, 410, /会话启动已取消/);
  assert.equal(late.killed, true, "cancelled spawn must be killed, not leaked");
  // The pending slot was released, so a fresh session can start immediately.
  const next = await harness.manager.create("owner-a", { ...SIZE });
  assert.equal(next.status, "running");
});

test("manager.close kills everything, calls the runtime once, and rejects later work with 503", async () => {
  const harness = createManagerHarness();
  await harness.manager.create("owner-a", { ...SIZE });
  const gate = harness.gateSpawn();
  const pending = harness.manager.create("owner-a", { ...SIZE });
  harness.manager.close();
  const late = new FakeProcess();
  gate.resolve({ process: late, secrets: [] });
  await expectCCodeRejection(() => pending, 410, /会话启动已取消/);
  assert.equal(late.killed, true);
  assert.equal(harness.processes[0].killed, true);
  assert.equal(harness.state.closeCalls, 1);
  harness.manager.close();
  assert.equal(harness.state.closeCalls, 1, "close must be idempotent");
  await expectCCodeRejection(() => harness.manager.create("owner-a", { ...SIZE }), 503, /终端服务已关闭/);
  await expectCCodeRejection(() => harness.manager.connect("owner-a"), 503, /终端服务已关闭/);
});

test("tickets are single-use, expire after 30 seconds, and cannot be burned by the wrong principal", async () => {
  let now = 1_700_000_000_000;
  const harness = createManagerHarness({ now: () => now });
  const session = await harness.manager.create("owner-a", { ...SIZE });
  const first = harness.manager.ticket(session.id, "owner-a");
  assert.match(first.ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.expiresAt, now + 30_000);
  harness.manager.consumeTicket(session.id, "owner-a", first.ticket);
  expectCCodeError(() => harness.manager.consumeTicket(session.id, "owner-a", first.ticket), 401, /票据无效或已过期/);
  // A fresh ticket invalidates the previous one for the same session.
  const second = harness.manager.ticket(session.id, "owner-a");
  expectCCodeError(() => harness.manager.consumeTicket(session.id, "owner-a", first.ticket), 401);
  // Expiry consumes the ticket.
  now += 31_000;
  expectCCodeError(() => harness.manager.consumeTicket(session.id, "owner-a", second.ticket), 401);
  // A failed request from another principal cannot burn the legitimate ticket.
  const third = harness.manager.ticket(session.id, "owner-a");
  expectCCodeError(() => harness.manager.consumeTicket(session.id, "owner-b", third.ticket), 401);
  harness.manager.consumeTicket(session.id, "owner-a", third.ticket);
  expectCCodeError(() => harness.manager.consumeTicket(session.id, "owner-a", "short"), 401, /票据无效或已过期/);
  expectCCodeError(() => harness.manager.ticket("x".repeat(32), "owner-a"), 404);
  // Stopping the session revokes outstanding tickets.
  const fourth = harness.manager.ticket(session.id, "owner-a");
  harness.manager.stop(session.id, "owner-a");
  expectCCodeError(() => harness.manager.consumeTicket(session.id, "owner-a", fourth.ticket), 401);
  // stopOwner revokes that owner's tickets only.
  const ownerA = await harness.manager.create("owner-a", { ...SIZE });
  const ticketA = harness.manager.ticket(ownerA.id, "owner-a");
  const ownerB = await harness.manager.create("owner-b", { ...SIZE });
  const ticketB = harness.manager.ticket(ownerB.id, "owner-b");
  harness.manager.stopOwner("owner-a");
  // stopOwner revokes the ticket itself; the exited session stays in history.
  expectCCodeError(() => harness.manager.consumeTicket(ownerA.id, "owner-a", ticketA.ticket), 401, /票据无效或已过期/);
  harness.manager.consumeTicket(ownerB.id, "owner-b", ticketB.ticket);
});

test("terminal input is written through, resize is forwarded, and byte-based rate limits apply", async () => {
  let now = 1_700_000_000_000;
  const harness = createManagerHarness({ now: () => now });
  const session = await harness.manager.create("owner-a", { ...SIZE });
  harness.manager.input(session.id, "owner-a", { type: "input", data: "ls\n" });
  assert.deepEqual(harness.processes[0].writes, ["ls\n"]);
  assert.equal(harness.manager.get(session.id, "owner-a").lastActivityAt, now);
  harness.manager.input(session.id, "owner-a", { type: "resize", cols: 100, rows: 30 });
  assert.deepEqual(harness.processes[0].resizes, [{ cols: 100, rows: 30 }]);
  assert.equal(harness.manager.get(session.id, "owner-a").cols, 100);
  harness.manager.input(session.id, "owner-a", { type: "resize", cols: 100, rows: 30 });
  assert.equal(harness.processes[0].resizes.length, 1, "same-size resize is a no-op");
  expectCCodeError(() => harness.manager.input(session.id, "owner-a", { type: "input", data: 17 }), 400);
  // "ls\n" above counted 3 bytes; advance past the 1-second window before the bulk run.
  now += 1001;
  // 8 x 16 KiB messages pass; the ninth pushes the 1-second window over 128 KiB.
  for (let i = 0; i < 8; i++) harness.manager.input(session.id, "owner-a", { type: "input", data: "x".repeat(16384) });
  expectCCodeError(() => harness.manager.input(session.id, "owner-a", { type: "input", data: "y" }), 429, /终端输入过于频繁/);
  now += 1001;
  harness.manager.input(session.id, "owner-a", { type: "input", data: "after window\n" });
  assert.deepEqual(harness.processes[0].writes.at(-1), "after window\n");
  // Inputs to exited sessions fail closed.
  harness.processes[0].exit(7);
  expectCCodeError(() => harness.manager.input(session.id, "owner-a", { type: "input", data: "x" }), 410, /会话已结束/);
});

test("output streams to listeners with secret redaction, bounded replay, and drop-on-throw listeners", async () => {
  const harness = createManagerHarness({ secrets: ["sk-live-abcdef1234567890"] });
  const session = await harness.manager.create("owner-a", { ...SIZE });
  const events: CCodeEvent[] = [];
  const bad: CCodeEvent[] = [];
  const attachment = harness.manager.attach(session.id, "owner-a", (event) => events.push(event));
  const badAttachment = harness.manager.attach(session.id, "owner-a", (event) => { bad.push(event); throw new Error("listener exploded"); });
  assert.equal(attachment.replay, "");
  harness.processes[0].emit("token=sk-live-abcdef");
  harness.processes[0].emit("1234567890 done\n");
  assert.deepEqual(events, [
    { type: "output", data: "token=" },
    { type: "output", data: "[REDACTED] done\n" },
  ]);
  const replay = harness.manager.attach(session.id, "owner-a", () => {});
  assert.equal(replay.replay, "token=[REDACTED] done\n");
  replay.dispose();
  badAttachment.dispose();
  // The throwing listener was dropped and did not affect the healthy one.
  const afterThrow = harness.manager.attach(session.id, "owner-a", () => {});
  assert.equal(afterThrow.session.status, "running");
  afterThrow.dispose();
  // Bounded replay: the buffer keeps roughly the last OUTPUT_LIMIT/4 after exceeding 256 KiB.
  for (let i = 0; i < 6; i++) harness.processes[0].emit("x".repeat(65536));
  const bounded = harness.manager.attach(session.id, "owner-a", () => {});
  assert.ok(bounded.replay.length >= 65536, "bounded replay keeps a meaningful tail");
  assert.ok(Buffer.byteLength(bounded.replay) <= 256 * 1024, "replay never exceeds the 256 KiB cap");
  bounded.dispose();
  // Exit flushes a pending secret prefix as redacted output, then emits the exit event.
  harness.processes[0].emit("token=sk-liv");
  harness.processes[0].exit(3);
  assert.deepEqual(events.slice(-3), [
    { type: "output", data: "token=" },
    { type: "output", data: "[REDACTED]" },
    { type: "exit", exitCode: 3 },
  ]);
  const exited = harness.manager.attach(session.id, "owner-a", () => {});
  assert.equal(exited.session.status, "exited");
  assert.equal(exited.session.exitCode, 3);
  expectCCodeError(() => harness.manager.input(session.id, "owner-a", { type: "input", data: "x" }), 410);
});

test("attach is capped at two terminals per session", async () => {
  const harness = createManagerHarness();
  const session = await harness.manager.create("owner-a", { ...SIZE });
  harness.manager.attach(session.id, "owner-a", () => {});
  harness.manager.attach(session.id, "owner-a", () => {});
  expectCCodeError(() => harness.manager.attach(session.id, "owner-a", () => {}), 429, /两个终端窗口/);
});

test("stop kills the process, emits exit, and natural exits record the code exactly once", async () => {
  const harness = createManagerHarness();
  const events: CCodeEvent[] = [];
  const session = await harness.manager.create("owner-a", { ...SIZE });
  harness.manager.attach(session.id, "owner-a", (event) => events.push(event));
  harness.manager.stop(session.id, "owner-a");
  assert.equal(harness.processes[0].killed, true);
  const summary = harness.manager.get(session.id, "owner-a");
  assert.equal(summary.status, "exited");
  assert.equal(summary.exitCode, null);
  assert.deepEqual(events.at(-1), { type: "exit", exitCode: null });
  // Duplicate exits are ignored: the recorded code stays stable.
  harness.processes[0].exit(9);
  assert.equal(harness.manager.get(session.id, "owner-a").exitCode, null);
  // Stopping an already exited session is a safe no-op that still revokes tickets.
  const ticket = harness.manager.ticket(session.id, "owner-a");
  harness.manager.stop(session.id, "owner-a");
  expectCCodeError(() => harness.manager.consumeTicket(session.id, "owner-a", ticket.ticket), 401);
});

test("stopOwner stops every session of that owner and leaves other owners untouched", async () => {
  const harness = createManagerHarness();
  const a = await harness.manager.create("owner-a", { ...SIZE });
  const b = await harness.manager.create("owner-b", { ...SIZE });
  harness.manager.stopOwner("owner-a");
  assert.equal(harness.processes[0].killed, true);
  assert.equal(harness.manager.get(a.id, "owner-a").status, "exited");
  assert.equal(harness.manager.get(b.id, "owner-b").status, "running");
  assert.equal(harness.processes[1].killed, false);
});

test("sweep expires stale tickets and stops sessions after idle timeout or the 8 hour lifetime cap", async () => {
  let now = 1_700_000_000_000;
  const harness = createManagerHarness({ now: () => now, idleMinutes: 1 });
  const idle = await harness.manager.create("owner-a", { ...SIZE });
  const ticket = harness.manager.ticket(idle.id, "owner-a");
  now += 61_000;
  harness.manager.sweep();
  expectCCodeError(() => harness.manager.consumeTicket(idle.id, "owner-a", ticket.ticket), 401);
  assert.equal(harness.manager.get(idle.id, "owner-a").status, "exited");
  assert.equal(harness.processes[0].killed, true);
  // Activity inside the window keeps the session alive. Only input data (not
  // resize) refreshes lastActivityAt, so send a real keystroke here.
  const active = await harness.manager.create("owner-a", { ...SIZE });
  now += 30_000;
  harness.manager.input(active.id, "owner-a", { type: "input", data: "keep-alive" });
  now += 59_000;
  harness.manager.sweep();
  assert.equal(harness.manager.get(active.id, "owner-a").status, "running", "activity inside the idle window keeps the session alive");
  // The absolute lifetime cap stops even recently active sessions.
  now += 8 * 60 * 60_000;
  harness.manager.sweep();
  assert.equal(harness.manager.get(active.id, "owner-a").status, "exited");
});

test("exited session history is pruned to the newest 12 entries", async () => {
  const harness = createManagerHarness();
  const ids: string[] = [];
  for (let i = 0; i < 13; i++) {
    const session = await harness.manager.create("owner-a", { ...SIZE });
    ids.push(session.id);
    harness.processes.at(-1)!.exit(0);
  }
  const list = harness.manager.list("owner-a");
  assert.equal(list.length, 12);
  assert.equal(list.some((entry) => entry.id === ids[0]), false);
  assert.equal(list.some((entry) => entry.id === ids[12]), true);
  assert.deepEqual(list, [...list].sort((a, b) => b.createdAt - a.createdAt));
});
