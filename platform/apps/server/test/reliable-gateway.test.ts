import { test } from "node:test";
import assert from "node:assert/strict";
import { startReliableGateway } from "../src/reliable-gateway.js";

// 覆盖前继电器（loopback 恢复入口）的守卫分支：参数校验、健康检查、
// 鉴权、未知路径、非本机上游。上游全部用本地 http 服务或根本不启动，
// 不触碰真实账号池。

const TOKEN = "platform-token-123456";

test("startReliableGateway: 缺 token 或 token 过短直接拒绝", async () => {
  for (const tokens of [[], ["short"]]) {
    await assert.rejects(
      () => startReliableGateway({ tokens, upstreamBase: "http://127.0.0.1:3065" } as never),
      /needs explicit platform tokens/,
    );
  }
});

test("startReliableGateway: 上游必须是 loopback HTTP", async () => {
  for (const upstreamBase of [
    "https://127.0.0.1:3065",
    "http://10.0.0.5:3065",
    "http://evil.example",
  ]) {
    await assert.rejects(
      () => startReliableGateway({ tokens: [TOKEN], upstreamBase, port: 0 } as never),
      /loopback HTTP service/,
      upstreamBase,
    );
  }
  // 完全不是 URL 时由 URL 构造函数抛出，同样必须拒绝启动。
  await assert.rejects(
    () => startReliableGateway({ tokens: [TOKEN], upstreamBase: "not-a-url", port: 0 } as never),
    /Invalid URL/,
  );
});

test("健康检查无需鉴权，且报告服务名与重试策略", async () => {
  const running = await startReliableGateway({
    tokens: [TOKEN],
    upstreamBase: "http://127.0.0.1:3065",
    port: 0,
  } as never);
  try {
    const response = await fetch(`${running.address}/healthz`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, "xingchi-reliable-gateway");
    assert.equal(body.retryLimit, null, "不再有尝试上限");
    assert.equal(body.textContinuation, true);
  } finally {
    await running.close?.();
  }
});

test("非 /gw 路径 404，/gw 下缺 token 401", async () => {
  const running = await startReliableGateway({
    tokens: [TOKEN],
    upstreamBase: "http://127.0.0.1:3065",
    port: 0,
  } as never);
  const base = running.address;
  try {
    const outside = await fetch(`${base}/api/status`);
    assert.equal(outside.status, 404);

    const unauthorized = await fetch(`${base}/gw/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "x" }),
    });
    assert.equal(unauthorized.status, 401);
    const payload = await unauthorized.json();
    assert.equal(payload.error.code, "invalid_api_key");
  } finally {
    await running.close?.();
  }
});

test("错误 token 同样 401", async () => {
  const running = await startReliableGateway({
    tokens: [TOKEN],
    upstreamBase: "http://127.0.0.1:3065",
    port: 0,
  } as never);
  const base = running.address;
  try {
    const response = await fetch(`${base}/gw/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong-token-value" },
      body: JSON.stringify({ model: "x" }),
    });
    assert.equal(response.status, 401);
  } finally {
    await running.close?.();
  }
});

test("正确 token 的请求会转给上游（上游不可达时报错而不是挂死）", async () => {
  // 上游故意指向一个没有监听的端口：继电器应快速失败，不能无限等待。
  const running = await startReliableGateway({
    tokens: [TOKEN],
    upstreamBase: "http://127.0.0.1:1",
    port: 0,
  } as never);
  const base = running.address;
  try {
    const started = Date.now();
    const response = await fetch(`${base}/gw/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "pool/xingchi-gpt-6.1-sol", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.ok([502, 500, 400].includes(response.status), `期望上游失败状态，实际 ${response.status}`);
    assert.ok(Date.now() - started < 15_000, "上游不可达时应快速失败");
  } finally {
    await running.close?.();
  }
});

test("close 之后端口不再接受连接", async () => {
  const running = await startReliableGateway({
    tokens: [TOKEN],
    upstreamBase: "http://127.0.0.1:3065",
    port: 0,
  } as never);
  const base = running.address;
  await running.close?.();
  await assert.rejects(() => fetch(`${base}/healthz`, { signal: AbortSignal.timeout(2000) }));
});