import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";

import { registerQuworkRoutes } from "../src/quwork-routes.js";

// 只覆盖路由层的合同：字段白名单、手机号/验证码校验、60 秒重发、
// 未发码不许登录、5 次上限、账号开关的参数校验。上游 API 全部用内存替身，
// 不触网、不写库。

interface Calls {
  sendCode: Array<{ phone: string; captcha: string }>;
  login: Array<{ phone: string; code: string }>;
}

function harness(options: { now?: () => number; loginFails?: boolean; sendFails?: boolean } = {}) {
  const calls: Calls = { sendCode: [], login: [] };
  const enrolled: Array<{ alias?: string }> = [];
  const enabledCalls: Array<{ id: string; enabled: boolean }> = [];
  const app = Fastify({ logger: false });
  const now = options.now ?? (() => Date.now());

  registerQuworkRoutes(app, {
    now,
    captcha: async () => ({ provider: "aliyun", sceneId: "scene-1" }),
    api: {
      async sendCode(phone: string, captcha: string) {
        calls.sendCode.push({ phone, captcha });
        if (options.sendFails) throw new Error("upstream send failed");
      },
      async login(phone: string, code: string) {
        calls.login.push({ phone, code });
        if (options.loginFails) throw new Error("upstream login failed");
        return { accessToken: "a", llmToken: "l", user: { id: "123" }, expiresAt: null };
      },
    },
    manager: {
      list: () => [{ id: "a".repeat(64), alias: "账号" }],
      async enroll(_session: unknown, name?: string) {
        enrolled.push({ alias: name });
        return { id: "a".repeat(64), alias: name ?? "QuWork 账号" };
      },
      async setEnabled(id: string, enabled: boolean) {
        enabledCalls.push({ id, enabled });
        return { id, enabled };
      },
    },
  } as never);

  return { app, calls, enrolled, enabledCalls, now };
}

async function call(
  app: ReturnType<typeof Fastify>,
  method: string,
  url: string,
  payload?: unknown,
) {
  const response = await app.inject({
    method: method as never,
    url,
    headers: payload === undefined ? {} : { "content-type": "application/json" },
    payload: payload === undefined ? undefined : JSON.stringify(payload),
  });
  let body: any = response.body;
  try { body = JSON.parse(response.body); } catch { /* 保留原文 */ }
  return { status: response.statusCode, body };
}

const VALID_CAPTCHA = "captcha-token";

test("config: 返回验证码配置", async () => {
  const { app } = harness();
  const result = await call(app, "GET", "/api/onboard/quwork/config");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { provider: "aliyun", sceneId: "scene-1" });
  await app.close();
});

test("managed: 列表来自 manager，不夹带凭证", async () => {
  const { app } = harness();
  const result = await call(app, "GET", "/api/onboard/quwork/managed");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.accounts, [{ id: "a".repeat(64), alias: "账号" }]);
  await app.close();
});

test("sms/send: 缺验证码、号码非法、未知字段都 400", async () => {
  const { app, calls } = harness();
  for (const payload of [
    { phone: "13800138000" },
    { phone: "123", aliyunCaptcha: VALID_CAPTCHA },
    { phone: "13800138000", aliyunCaptcha: "" },
    { phone: "13800138000", aliyunCaptcha: VALID_CAPTCHA, extra: 1 },
    { phone: "13800138000", aliyunCaptcha: "x".repeat(8193) },
  ]) {
    const result = await call(app, "POST", "/api/onboard/quwork/sms/send", payload);
    assert.equal(result.status, 400, JSON.stringify(payload));
  }
  assert.equal(calls.sendCode.length, 0);
  await app.close();
});

test("sms/send: 合法请求真的发码并回报冷却时间", async () => {
  const { app, calls } = harness();
  const result = await call(app, "POST", "/api/onboard/quwork/sms/send", {
    phone: " 13800138000 ",
    aliyunCaptcha: VALID_CAPTCHA,
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, cooldownSeconds: 60 });
  assert.deepEqual(calls.sendCode, [{ phone: "13800138000", captcha: VALID_CAPTCHA }]);
  await app.close();
});

test("sms/send: 同一号码 60 秒内重发被 429 拦下", async () => {
  let now = 1_000_000;
  const { app, calls } = harness({ now: () => now });
  const payload = { phone: "13800138000", aliyunCaptcha: VALID_CAPTCHA };
  assert.equal((await call(app, "POST", "/api/onboard/quwork/sms/send", payload)).status, 200);

  now += 59_000;
  const tooSoon = await call(app, "POST", "/api/onboard/quwork/sms/send", payload);
  assert.equal(tooSoon.status, 429);
  assert.match(tooSoon.body.error, /60 秒/);

  now += 2_000; // 越过 60 秒
  assert.equal((await call(app, "POST", "/api/onboard/quwork/sms/send", payload)).status, 200);
  assert.equal(calls.sendCode.length, 2);
  await app.close();
});

test("sms/send: 上游发码失败映射为 502 且不泄漏上游原文", async () => {
  const { app } = harness({ sendFails: true });
  const result = await call(app, "POST", "/api/onboard/quwork/sms/send", {
    phone: "13800138000",
    aliyunCaptcha: VALID_CAPTCHA,
  });
  assert.equal(result.status, 502);
  assert.equal(result.body.error, "QuWork 托管操作未完成，请稍后重试");
  await app.close();
});

test("login: 没先发码就登录被 400 拦下", async () => {
  const { app, calls } = harness();
  const result = await call(app, "POST", "/api/onboard/quwork/login", {
    phone: "13800138000",
    code: "123456",
  });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /请先完成滑块并发送短信验证码/);
  assert.equal(calls.login.length, 0);
  await app.close();
});

test("login: 发码后可以登录并登记账号", async () => {
  const { app, calls, enrolled } = harness();
  await call(app, "POST", "/api/onboard/quwork/sms/send", {
    phone: "13800138000",
    aliyunCaptcha: VALID_CAPTCHA,
  });
  const result = await call(app, "POST", "/api/onboard/quwork/login", {
    phone: "13800138000",
    code: "123456",
    name: "  主账号  ",
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.account.alias, "主账号");
  assert.deepEqual(calls.login, [{ phone: "13800138000", code: "123456" }]);
  assert.deepEqual(enrolled, [{ alias: "主账号" }]);
  await app.close();
});

test("login: 验证码格式非法 400，超 80 字符别名 400", async () => {
  const { app } = harness();
  await call(app, "POST", "/api/onboard/quwork/sms/send", {
    phone: "13800138000",
    aliyunCaptcha: VALID_CAPTCHA,
  });
  const badCode = await call(app, "POST", "/api/onboard/quwork/login", {
    phone: "13800138000",
    code: "12",
  });
  assert.equal(badCode.status, 400);

  const badName = await call(app, "POST", "/api/onboard/quwork/login", {
    phone: "13800138000",
    code: "123456",
    name: "x".repeat(81),
  });
  assert.equal(badName.status, 400);
  await app.close();
});

test("login: 登录成功后一次性验证码立即作废，重放需要重新发码", async () => {
  const { app, calls } = harness();
  await call(app, "POST", "/api/onboard/quwork/sms/send", {
    phone: "13800138000",
    aliyunCaptcha: VALID_CAPTCHA,
  });
  const first = await call(app, "POST", "/api/onboard/quwork/login", {
    phone: "13800138000",
    code: "123456",
  });
  assert.equal(first.status, 200);
  assert.equal(calls.login.length, 1);

  // 同一验证码再提交一次：不是重放攻击面，而是必须重新走发码流程。
  const replay = await call(app, "POST", "/api/onboard/quwork/login", {
    phone: "13800138000",
    code: "123456",
  });
  assert.equal(replay.status, 400);
  assert.match(replay.body.error, /请先完成滑块并发送短信验证码/);
  assert.equal(calls.login.length, 1, "作废后不得再打上游");
  await app.close();
});

test("login: 连续失败最多 5 次，之后 429 且不再打上游", async () => {
  const { app, calls } = harness({ loginFails: true });
  await call(app, "POST", "/api/onboard/quwork/sms/send", {
    phone: "13800138000",
    aliyunCaptcha: VALID_CAPTCHA,
  });
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const result = await call(app, "POST", "/api/onboard/quwork/login", {
      phone: "13800138000",
      code: "123456",
    });
    // 失败路径统一 502；关键是不越权、不绕过次数限制。
    assert.equal(result.status, 502, `第 ${attempt} 次`);
  }
  const blocked = await call(app, "POST", "/api/onboard/quwork/login", {
    phone: "13800138000",
    code: "123456",
  });
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /验证次数过多/);
  assert.equal(calls.login.length, 5, "被拦下的尝试不应打到上游");
  await app.close();
});

test("login: 发码后超过 10 分钟失效", async () => {
  let now = 1_000_000;
  const { app } = harness({ now: () => now });
  await call(app, "POST", "/api/onboard/quwork/sms/send", {
    phone: "13800138000",
    aliyunCaptcha: VALID_CAPTCHA,
  });
  now += 10 * 60_000 + 1;
  const result = await call(app, "POST", "/api/onboard/quwork/login", {
    phone: "13800138000",
    code: "123456",
  });
  assert.equal(result.status, 400);
  await app.close();
});

test("login: 上游登录失败映射 502，不泄漏上游原文", async () => {
  const { app } = harness({ loginFails: true });
  await call(app, "POST", "/api/onboard/quwork/sms/send", {
    phone: "13800138000",
    aliyunCaptcha: VALID_CAPTCHA,
  });
  const result = await call(app, "POST", "/api/onboard/quwork/login", {
    phone: "13800138000",
    code: "123456",
  });
  assert.equal(result.status, 502);
  assert.equal(result.body.error, "QuWork 托管操作未完成，请稍后重试");
  await app.close();
});

test("PATCH managed: 只接受 64 位十六进制 id 与布尔 enabled", async () => {
  const { app, enabledCalls } = harness();
  const id = "b".repeat(64);
  for (const [path, payload] of [
    ["/api/onboard/quwork/managed/not-a-hash", { enabled: false }],
    [`/api/onboard/quwork/managed/${"B".repeat(64)}`, { enabled: false }],
    [`/api/onboard/quwork/managed/${id}`, { enabled: "false" }],
    [`/api/onboard/quwork/managed/${id}`, {}],
    [`/api/onboard/quwork/managed/${id}`, { enabled: false, extra: 1 }],
  ] as Array<[string, unknown]>) {
    const result = await call(app, "PATCH", path, payload);
    assert.equal(result.status, 400, `${path} ${JSON.stringify(payload)}`);
  }
  assert.equal(enabledCalls.length, 0);

  const ok = await call(app, "PATCH", `/api/onboard/quwork/managed/${id}`, { enabled: false });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true, account: { id, enabled: false } });
  assert.deepEqual(enabledCalls, [{ id, enabled: false }]);
  await app.close();
});
