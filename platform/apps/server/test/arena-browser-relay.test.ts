import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ArenaBrowserRelay,
  ArenaBrowserRelayError,
} from "../src/arena-browser-relay.js";

const OWNER = "owner-1";
const RESULT_ID = "11111111-2222-3333-4444-555555555555";
const FRAMES = 'data: {"type":"delta","text":"hi"}\n\n';

function relay(now?: () => number) {
  return new ArenaBrowserRelay({ timeoutMs: 60_000, sessionTtlMs: 60_000, now });
}

function expectCode(error: unknown, code: string, status?: number): boolean {
  assert.ok(error instanceof ArenaBrowserRelayError, `期望 Relay 错误，实际 ${String(error)}`);
  assert.equal(error.code, code, `错误码应为 ${code}，实际 ${error.code}`);
  if (status !== undefined) assert.equal(error.status, status);
  return true;
}

/** 起一个在途 job，返回 token / jobId / promise，交给用例收尾。 */
async function startJob(instance: ArenaBrowserRelay) {
  const { token } = instance.connect(OWNER);
  const pending = instance.request(OWNER, "解释一下这个报错", { allowSideEffects: true });
  const job = instance.claim(token);
  assert.ok(job, "claim 应返回 job");
  return { token, jobId: job.id, pending, prompt: job.prompt };
}

test("connect: 签发凭据，过期时间来自注入时钟", () => {
  const now = () => 1_000_000;
  const instance = relay(now);
  const issued = instance.connect(OWNER);
  assert.equal(typeof issued.token, "string");
  assert.ok(issued.token.length >= 32);
  assert.equal(issued.expiresAt, 1_000_000 + 60_000);
});

test("connect: 同一 owner 重连会作废旧凭据", () => {
  const instance = relay();
  const first = instance.connect(OWNER);
  const second = instance.connect(OWNER);
  assert.notEqual(first.token, second.token);
  assert.throws(() => instance.claim(first.token), (error) => expectCode(error, "unauthorized", 401));
  assert.doesNotThrow(() => instance.claim(second.token));
});

test("connect: 非法 owner 被拒绝", () => {
  const instance = relay();
  for (const owner of ["", "   ", null, 42]) {
    assert.throws(() => instance.connect(owner as never), (error) => expectCode(error, "invalid_owner", 400));
  }
});

test("构造参数：非法计时器选项一律拒绝", () => {
  for (const options of [
    { timeoutMs: 0 },
    { timeoutMs: 1.5 },
    { timeoutMs: 25 * 60 * 60_000 },
    { sessionTtlMs: -1 },
    { now: "not-a-function" },
    null,
    [],
  ]) {
    assert.throws(
      () => new ArenaBrowserRelay(options as never),
      (error) => expectCode(error, "invalid_options", 500),
      JSON.stringify(options),
    );
  }
});

test("status: 未连接四项全 false，不泄漏凭据；非法 owner 同样安全投影", () => {
  const instance = relay();
  const empty = { connected: false, pending: false, submitted: false, expiresAt: null };
  assert.deepEqual(instance.status(OWNER), empty);
  assert.deepEqual(instance.status(""), empty);
  assert.deepEqual(instance.status(null as never), empty);
  const { token } = instance.connect(OWNER);
  const status = instance.status(OWNER);
  assert.equal(status.connected, true);
  assert.equal(JSON.stringify(status).includes(token), false, "status 不得回显凭据");
});

test("request → claim → confirm → complete 全流程", async () => {
  const instance = relay();
  const { token, jobId, pending, prompt } = await startJob(instance);
  assert.equal(prompt, "解释一下这个报错");
  assert.equal(instance.status(OWNER).pending, true);
  assert.equal(instance.status(OWNER).submitted, false);

  // 同一个 job 只能领取一次。
  assert.equal(instance.claim(token), null);

  instance.confirm(token, jobId);
  assert.equal(instance.status(OWNER).submitted, true);

  instance.complete(token, jobId, { id: RESULT_ID, frames: FRAMES });
  assert.deepEqual(await pending, { id: RESULT_ID, frames: FRAMES });
  assert.equal(instance.status(OWNER).pending, false);
});

test("request: 未声明副作用 / 空提示词 / 非法 owner 在创建任务前就拒绝", async () => {
  const instance = relay();
  instance.connect(OWNER);
  await assert.rejects(
    () => instance.request(OWNER, "x", {} as never),
    (error) => expectCode(error, "side_effects_not_allowed", 400),
  );
  await assert.rejects(
    () => instance.request(OWNER, "   ", { allowSideEffects: true }),
    (error) => expectCode(error, "invalid_prompt", 400),
  );
  await assert.rejects(
    () => instance.request("", "x", { allowSideEffects: true }),
    (error) => expectCode(error, "invalid_owner", 400),
  );
  assert.equal(instance.status(OWNER).pending, false, "被拒的请求不得留下 job");
});

test("request: 未连接时 503", async () => {
  const instance = relay();
  await assert.rejects(
    () => instance.request(OWNER, "x", { allowSideEffects: true }),
    (error) => expectCode(error, "disconnected", 503),
  );
});

test("request: 同时只允许一个任务，重复提交冲突", async () => {
  const instance = relay();
  const { token, jobId, pending } = await startJob(instance);
  await assert.rejects(
    () => instance.request(OWNER, "second", { allowSideEffects: true }),
    (error) => expectCode(error, "job_conflict", 409),
  );
  instance.confirm(token, jobId);
  instance.complete(token, jobId, { id: RESULT_ID, frames: FRAMES });
  await pending;
});

test("complete: 未确认就完成是 job_conflict", async () => {
  const instance = relay();
  const { token, jobId, pending } = await startJob(instance);
  assert.throws(
    () => instance.complete(token, jobId, { id: RESULT_ID, frames: FRAMES }),
    (error) => expectCode(error, "job_conflict", 409),
  );
  instance.confirm(token, jobId);
  instance.complete(token, jobId, { id: RESULT_ID, frames: FRAMES });
  await pending;
});

test("confirm: 重复确认视为冲突", async () => {
  const instance = relay();
  const { token, jobId, pending } = await startJob(instance);
  instance.confirm(token, jobId);
  assert.throws(() => instance.confirm(token, jobId), (error) => expectCode(error, "job_conflict", 409));
  instance.complete(token, jobId, { id: RESULT_ID, frames: FRAMES });
  await pending;
});

test("complete: 结果形状不合法时 invalid_result", async () => {
  for (const payload of [
    null,
    {},
    { id: RESULT_ID },
    { id: "not-a-uuid", frames: FRAMES },
    { id: RESULT_ID, frames: "" },
    { id: RESULT_ID, frames: [] },
    { id: RESULT_ID, frames: 42 },
  ]) {
    const instance = relay();
    const { token, jobId, pending } = await startJob(instance);
    instance.confirm(token, jobId);
    assert.throws(
      () => instance.complete(token, jobId, payload),
      (error) => expectCode(error, "invalid_result", 400),
      JSON.stringify(payload),
    );
    instance.fail(token, jobId, "upstream_error");
    await pending.catch(() => undefined);
  }
});

test("complete: 超过 2 MiB 的 frames 报 payload_too_large", async () => {
  const instance = relay();
  const { token, jobId, pending } = await startJob(instance);
  instance.confirm(token, jobId);
  const huge = "x".repeat(2 * 1024 * 1024 + 1);
  assert.throws(
    () => instance.complete(token, jobId, { id: RESULT_ID, frames: huge }),
    (error) => expectCode(error, "payload_too_large", 413),
  );
  instance.fail(token, jobId, "upstream_error");
  await pending.catch(() => undefined);
});

test("complete: 孤立代理项（非法 UTF-16）被拒，避免下游编码出错", async () => {
  const instance = relay();
  const { token, jobId, pending } = await startJob(instance);
  instance.confirm(token, jobId);
  assert.throws(
    () => instance.complete(token, jobId, { id: RESULT_ID, frames: "\uD800" }),
    (error) => expectCode(error, "invalid_result", 400),
  );
  instance.fail(token, jobId, "upstream_error");
  await pending.catch(() => undefined);
});

test("fail: 已知枚举映射到固定状态码，未知枚举收敛成通用 502", async () => {
  const cases: Array<[string, number]> = [
    ["verification_required", 403],
    ["upstream_error", 502],
    ["invalid_stream", 502],
    ["disconnected", 503],
  ];
  for (const [code, status] of cases) {
    const instance = relay();
    const { token, jobId, pending } = await startJob(instance);
    instance.fail(token, jobId, code);
    await assert.rejects(
      () => pending,
      (error) => expectCode(error, code, status),
      code,
    );
  }

  const instance = relay();
  const { token, jobId, pending } = await startJob(instance);
  instance.fail(token, jobId, "attacker-controlled text");
  await assert.rejects(
    () => pending,
    (error) => expectCode(error, "browser_relay_failed", 502),
  );
});

test("abort: 调用方取消以 aborted(499) 收尾", async () => {
  const instance = relay();
  const controller = new AbortController();
  instance.connect(OWNER);
  const pending = instance.request(OWNER, "x", { allowSideEffects: true, signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (error) => expectCode(error, "aborted", 499));
});

test("abort: 已中止的信号立即拒绝且不创建任务", async () => {
  const instance = relay();
  instance.connect(OWNER);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => instance.request(OWNER, "x", { allowSideEffects: true, signal: controller.signal }),
    (error) => expectCode(error, "aborted", 499),
  );
  assert.equal(instance.status(OWNER).pending, false);
});

test("abort: 非法 signal 形状按 invalid_request 拒绝", async () => {
  const instance = relay();
  instance.connect(OWNER);
  await assert.rejects(
    () => instance.request(OWNER, "x", { allowSideEffects: true, signal: {} as never }),
    (error) => expectCode(error, "invalid_request", 400),
  );
});

test("disconnect: 清掉凭据与在途任务", async () => {
  const instance = relay();
  const { token, pending } = await startJob(instance);
  instance.disconnect(token);
  await pending.catch(() => undefined);
  assert.deepEqual(instance.status(OWNER), {
    connected: false, pending: false, submitted: false, expiresAt: null,
  });
  assert.throws(() => instance.claim(token), (error) => expectCode(error, "unauthorized", 401));
});

test("disconnect: 无效凭据是静默 no-op，不影响其它连接", () => {
  const instance = relay();
  instance.connect(OWNER);
  assert.doesNotThrow(() => instance.disconnect(""));
  assert.doesNotThrow(() => instance.disconnect("not-a-real-token"));
  assert.equal(instance.status(OWNER).connected, true);
});

test("多 owner 互不干扰，凭据不能跨 owner 使用", () => {
  const instance = relay();
  const a = instance.connect("owner-a");
  const b = instance.connect("owner-b");
  assert.notEqual(a.token, b.token);
  instance.disconnect(a.token);
  assert.equal(instance.status("owner-a").connected, false);
  assert.equal(instance.status("owner-b").connected, true);
  assert.throws(() => instance.claim(`${a.token}x`), (error) => expectCode(error, "unauthorized", 401));
});
