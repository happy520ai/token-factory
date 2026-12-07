import { test } from "node:test";
import assert from "node:assert/strict";
import {
  abortableWait,
  isPermanentUpstreamError,
  RelayFailure,
  retryDelayMs,
} from "../src/reliable-responses.js";

test("isPermanentUpstreamError: 策略/凭据/请求本身的错误不重试", () => {
  for (const text of [
    "usage policy violation",
    "response flagged by the model",
    "content_filter triggered",
    "safety system rejected",
    "invalid prompt",
    "invalid api key",
    "Incorrect API key provided",
    "Unauthorized",
    "Forbidden",
    "insufficient_quota",
    "insufficient balance",
    "payment required",
    "context length exceeded",
    "maximum context length is 128000 tokens",
    "invalid_request_error",
    "invalid parameter",
    "not supported",
    "request loop detected",
  ]) {
    assert.equal(isPermanentUpstreamError(text), true, text);
  }
});

test("isPermanentUpstreamError: 瞬时故障不判永久", () => {
  for (const text of [
    "temporarily unavailable",
    "server overloaded",
    "rate limit exceeded",
    "too many requests",
    "request timed out",
    "network error",
    "connection reset",
    "ECONNRESET",
    "stream closed unexpectedly",
    "upstream error",
  ]) {
    assert.equal(isPermanentUpstreamError(text), false, text);
  }
});

test("retryDelayMs: 指数退避封顶 30 秒", () => {
  for (const attempt of [1, 2, 3, 4, 5, 6, 10, 50]) {
    const value = retryDelayMs(attempt, null);
    assert.ok(value >= 1000, `attempt=${attempt} 应至少 1s`);
    assert.ok(value <= 30_000 + 250, `attempt=${attempt} 不应超过 30s（+抖动）`);
  }
});

test("retryDelayMs: 越靠后等待越久，且在 Retry-After 更长时取 Retry-After", () => {
  // 抖动最多 250ms，取多次最小值比较仍能反映指数趋势。
  const early = Math.min(...Array.from({ length: 8 }, () => retryDelayMs(1, null)));
  const late = Math.min(...Array.from({ length: 8 }, () => retryDelayMs(5, null)));
  assert.ok(late > early, `${late} 应大于 ${early}`);
  assert.equal(retryDelayMs(1, 60_000), 60_000);
});

test("retryDelayMs: attempt 非法值也不产生负数或 NaN", () => {
  for (const attempt of [0, -5]) {
    const value = retryDelayMs(attempt, null);
    assert.ok(Number.isFinite(value) && value > 0, `attempt=${attempt}`);
  }
});

test("abortableWait: 正常等待后 resolve", async () => {
  await abortableWait(5, new AbortController().signal);
});

test("abortableWait: 已中止的 signal 立刻抛错，不进入等待", () => {
  const controller = new AbortController();
  controller.abort(new Error("stop"));
  // throwIfAborted 是同步抛出，调用方拿到的是异常而不是 rejected promise。
  assert.throws(() => abortableWait(10_000, controller.signal), /stop/);
});

test("abortableWait: 等待中中止会打断计时器", async () => {
  const controller = new AbortController();
  const waiting = abortableWait(10_000, controller.signal);
  setTimeout(() => controller.abort(new Error("interrupted")), 5);
  const started = Date.now();
  await assert.rejects(() => waiting, /interrupted/);
  assert.ok(Date.now() - started < 1000, "不应等满 10 秒");
});

test("RelayFailure: 携带 code/status/retryable/retryAfterMs", () => {
  const error = new RelayFailure("boom", "upstream_error", 502, true, 1500);
  assert.equal(error.name, "RelayFailure");
  assert.equal(error.message, "boom");
  assert.equal(error.code, "upstream_error");
  assert.equal(error.status, 502);
  assert.equal(error.retryable, true);
  assert.equal(error.retryAfterMs, 1500);
  assert.ok(error instanceof Error);
});

test("RelayFailure: retryAfterMs 默认 null", () => {
  assert.equal(new RelayFailure("x", "c", 400, false).retryAfterMs, null);
});
