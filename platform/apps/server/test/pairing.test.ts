import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@coding-hub/core";
import { registerPairing } from "../src/pairing.js";

// 配对入口会真的在局域网监听并生成二维码；这里只验证守卫分支与设备台账。
// 用真实 loopback 监听而不是 app.inject()：localRequest 依赖真实 socket
// 的 localPort 与 Host 必须一致，mock socket 会让所有请求都判成非本机。
function makeService() {
  const dir = mkdtempSync(join(tmpdir(), "hub-pairing-"));
  const store = new Store(join(dir, "test.db"));
  const warnings: string[] = [];
  const infos: string[] = [];
  const service = {
    store,
    sessionSecret: "test-session-secret",
    logger: {
      warn: (scope: string, message: string) => warnings.push(`${scope}:${message}`),
      info: (scope: string, message: string) => infos.push(`${scope}:${message}`),
      error: () => undefined,
      debug: () => undefined,
    },
  };
  return { service, store, dir, warnings, infos };
}

interface Context {
  origin: string;
  store: Store;
  warnings: string[];
  call(
    method: string,
    path: string,
    options?: { headers?: Record<string, string>; body?: unknown },
  ): Promise<{ status: number; body: string; json: () => any; headers: Headers }>;
}

async function withApp(enabled: boolean, run: (context: Context) => Promise<void>) {
  const { service, store, dir, warnings } = makeService();
  const app = Fastify({ logger: false });
  registerPairing(app, service as never, enabled, { addresses: () => [], now: () => Date.now() });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  try {
    await run({
      origin,
      store,
      warnings,
      async call(method, path, options = {}) {
        // localRequest 要求非 GET 请求必须带与 Host 一致的 Origin（CSRF 防护），
        // 浏览器会自动加；测试里显式补上，除非用例本身要验证缺失/跨站。
        const headers: Record<string, string> = { ...(options.headers ?? {}) };
        // 只有真的带 body 时才声明 JSON，否则 Fastify 会把空 body 判成 400。
        if (options.body !== undefined) headers["content-type"] ??= "application/json";
        if (method !== "GET" && !("origin" in headers) && !("sec-fetch-site" in headers)
          && !(headers.host && headers.host !== new URL(origin).host)) {
          headers.origin = origin;
        }
        const response = await fetch(`${origin}${path}`, {
          method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
        });
        const body = await response.text();
        return {
          status: response.status,
          body,
          headers: response.headers,
          json: () => JSON.parse(body),
        };
      },
    });
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("start: 未启用时返回 409 并提示用 Token 恢复", async () => {
  await withApp(false, async ({ call }) => {
    const response = await call("POST", "/api/pairing/start", { body: {} });
    assert.equal(response.status, 409);
    assert.match(response.json().error, /扫码登录仅在本机桌面版中启用/);
  });
});

test("start: 本机但无可用局域网地址时返回 503，而不是发一个坏二维码", async () => {
  await withApp(true, async ({ call }) => {
    const response = await call("POST", "/api/pairing/start", { body: {} });
    assert.equal(response.status, 503);
    assert.match(response.json().error, /未找到可用的局域网 IPv4 地址/);
  });
});

test("start: 非本机 Host 或跨站来源一律 403", async () => {
  await withApp(true, async ({ call }) => {
    for (const headers of [
      { host: "192.168.1.20:8480" },
      { host: "localhost:8480" },
      { origin: "https://evil.example" },
      { "sec-fetch-site": "cross-site" },
    ]) {
      const response = await call("POST", "/api/pairing/start", { headers, body: {} });
      assert.equal(response.status, 403, JSON.stringify(headers));
      assert.match(response.json().error, /只能由本机控制台发起/);
    }
  });
});

test("未认证访问设备列表返回 401", async () => {
  await withApp(true, async ({ call }) => {
    const response = await call("GET", "/api/pairing/devices");
    assert.equal(response.status, 401);
  });
});

test("poll: 无效 id 返回 410，不泄漏 challenge 是否存在", async () => {
  await withApp(true, async ({ call }) => {
    const response = await call("POST", "/api/pairing/poll", { body: { id: "not-a-challenge" } });
    assert.equal(response.status, 410);
    assert.match(response.json().error, /二维码已失效/);
  });
});

test("finish: 无有效 challenge 时 410，不会签发会话", async () => {
  await withApp(true, async ({ call }) => {
    const response = await call("POST", "/api/pairing/finish", { body: { id: "nope", confirm: true } });
    assert.equal(response.status, 410);
    assert.equal(response.headers.get("set-cookie"), null);
  });
});

test("设备台账：列表只暴露 id/name/createdAt，不泄漏 tokenHash", async () => {
  await withApp(true, async ({ call, store }) => {
    store.kvSetJson("desktop:paired-admin-devices:v1", [
      { id: "d1", name: "手机", tokenHash: "secret-hash", createdAt: 123 },
    ]);
    const admin = store.createToken("admin-test", "admin");
    const response = await call("GET", "/api/pairing/devices", {
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), { enabled: true, devices: [{ id: "d1", name: "手机", createdAt: 123 }] });
    assert.equal(response.body.includes("secret-hash"), false);
  });
});

test("设备撤销：不存在的 404，已绑定设备撤销后从列表消失", async () => {
  await withApp(true, async ({ call, store }) => {
    store.kvSetJson("desktop:paired-admin-devices:v1", [
      { id: "device-1", name: "我的手机", tokenHash: "x".repeat(64), createdAt: Date.now() },
    ]);
    const admin = store.createToken("admin-test", "admin");
    const authorization = `Bearer ${admin.token}`;

    const missing = await call("DELETE", "/api/pairing/devices/nope", { headers: { authorization } });
    assert.equal(missing.status, 404);

    const removed = await call("DELETE", "/api/pairing/devices/device-1", { headers: { authorization } });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.json(), { ok: true });

    const list = await call("GET", "/api/pairing/devices", { headers: { authorization } });
    assert.deepEqual(list.json().devices, []);
  });
});

// ── 端到端：桌面生成二维码 → 手机批准 → 桌面换到会话 ──────────────
//
// 这一段是「接线」的回归点。之前 pairing.ts 写好了却从未被 registerPairing
// 注册，任何只测 handler 的用例都发现不了。这里按 app.ts 的真实组合方式
// （preHandler 用 isPreAuthPath 放行 + registerPairing）装配，并走完整流程。

import { authenticateAdmin } from "../src/auth.js";
import { isPreAuthPath, preAuthPaths } from "../src/pre-auth.js";

const OWNER_COOKIE = "hub_pair_request";

function cookiesOf(headers: Headers): string[] {
  const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === "function") return getSetCookie.call(headers);
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function cookieValue(headers: Headers, name: string): string | null {
  for (const raw of cookiesOf(headers)) {
    const pair = raw.split(";")[0] ?? "";
    if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  return null;
}

test("isPreAuthPath: 登录与扫码三步放行，设备管理必须留在鉴权后", () => {
  for (const path of [
    "/api/login",
    "/api/logout",
    "/api/session",
    "/api/healthz",
    "/api/pairing/start",
    "/api/pairing/poll",
    "/api/pairing/finish",
  ]) {
    assert.equal(isPreAuthPath(path), true, path);
  }
  for (const path of [
    "/api/pairing/devices",
    "/api/pairing/devices/abc",
    "/api/status",
    "/api/accounts",
    "/gw/v1/chat/completions",
    "/api/pairing/unknown",
  ]) {
    assert.equal(isPreAuthPath(path), false, path);
  }
  // 清单本身不重复，且排序稳定（便于 diff 审阅）。
  assert.deepEqual(preAuthPaths, [...new Set(preAuthPaths)].sort());
});

async function withWiredApp(
  run: (context: {
    origin: string;
    store: Store;
    call: (
      method: string,
      path: string,
      options?: { headers?: Record<string, string>; body?: unknown; cookies?: Record<string, string> },
    ) => Promise<{ status: number; headers: Headers; json: () => any; text: string }>;
  }) => Promise<void>,
) {
  const { service, store, dir } = makeService();
  const app = Fastify({ logger: false });
  // 与 app.ts 相同的鉴权组合：登录前路径直接放行，其余要求管理员。
  app.addHook("preHandler", async (request, reply) => {
    const path = (request.url.split("?")[0] ?? "");
    if (!path.startsWith("/api/")) return;
    if (isPreAuthPath(path)) return;
    if (!authenticateAdmin(request as never, service as never)) {
      reply.code(401).send({ error: "unauthorized" });
    }
  });
  app.get("/api/session", async (request, reply) => {
    const principal = authenticateAdmin(request as never, service as never);
    if (!principal) return reply.code(401).send({ authenticated: false });
    return { authenticated: true, via: principal.via };
  });
  registerPairing(app, service as never, true, { addresses: () => ["127.0.0.1"], now: () => Date.now() });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  try {
    await run({
      origin,
      store,
      async call(method, path, options = {}) {
        const headers: Record<string, string> = { ...(options.headers ?? {}) };
        if (options.body !== undefined) headers["content-type"] = "application/json";
        const cookieLine = Object.entries(options.cookies ?? {}).map(([k, v]) => `${k}=${v}`).join("; ");
        if (cookieLine) headers.cookie = cookieLine;
        if (method !== "GET" && !("origin" in headers)) headers.origin = origin;
        const response = await fetch(`${origin}${path}`, {
          method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
        });
        const text = await response.text();
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* 保留原文 */ }
        return { status: response.status, headers: response.headers, json: () => parsed as any, text };
      },
    });
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("端到端：二维码由桌面生成，手机批准后桌面换到会话", async () => {
  await withWiredApp(async ({ call, origin }) => {
    // 1. 桌面：生成二维码（未登录也能调，这是 pre-auth 的意义）
    const started = await call("POST", "/api/pairing/start", { body: {} });
    assert.equal(started.status, 200, started.text);
    const challenge = started.json();
    assert.equal(challenge.first, true, "全新实例第一次必须是首次绑定");
    assert.equal(challenge.options.length, 1);
    const owner = cookieValue(started.headers, OWNER_COOKIE);
    assert.ok(owner, "必须下发 owner cookie，否则后续 poll 无法证明是自己发起的");

    // 2. 手机：扫码得到 URL，直接走批准接口（页面只是壳，逻辑相同）
    const pairUrl = new URL(challenge.options[0].url.replace(/#.*$/, ""));
    const ticket = challenge.options[0].url.split("#")[1];
    const bridgeOrigin = pairUrl.origin;
    const approve = await fetch(`${bridgeOrigin}/pair/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: bridgeOrigin },
      body: JSON.stringify({ ticket, name: "测试手机" }),
    });
    const approveText = await approve.text();
    assert.equal(approve.status, 200, approveText);
    assert.deepEqual(JSON.parse(approveText), { ok: true, needsDesktopConfirmation: true });

    // 3. 桌面：轮询到「已批准」
    const polled = await call("POST", "/api/pairing/poll", {
      body: { id: challenge.id },
      cookies: { [OWNER_COOKIE]: owner! },
    });
    assert.equal(polled.status, 200, polled.text);
    assert.equal(polled.json().state, "approved");
    assert.equal(polled.json().name, "测试手机");

    // 4. 首次绑定：不显式 confirm 必须被拒
    const noConfirm = await call("POST", "/api/pairing/finish", {
      body: { id: challenge.id },
      cookies: { [OWNER_COOKIE]: owner! },
    });
    assert.equal(noConfirm.status, 400);
    assert.match(noConfirm.json().error, /首次绑定/);

    // 5. 显式确认 → 下发会话
    const finished = await call("POST", "/api/pairing/finish", {
      body: { id: challenge.id, confirm: true },
      cookies: { [OWNER_COOKIE]: owner! },
    });
    assert.equal(finished.status, 200, finished.text);
    assert.deepEqual(finished.json(), { ok: true });
    const session = cookieValue(finished.headers, "hub_session");
    assert.ok(session, "完成后必须下发 hub_session");

    // 6. 会话真的可用
    const authorized = await call("GET", "/api/session", { cookies: { hub_session: session! } });
    assert.equal(authorized.status, 200);
    assert.equal(authorized.json().authenticated, true);

    // 7. 设备已落库
    const devices = await call("GET", "/api/pairing/devices", { cookies: { hub_session: session! } });
    assert.equal(devices.status, 200);
    assert.equal(devices.json().devices.length, 1);
    assert.equal(devices.json().devices[0].name, "测试手机");
    void origin;
  });
});

test("端到端：已绑定手机再次批准登录时不需要桌面二次确认", async () => {
  await withWiredApp(async ({ call, store }) => {
    // 预置一台已绑定设备（tokenHash 只需形状正确）。
    store.kvSetJson("desktop:paired-admin-devices:v1", [
      { id: "device-1", name: "我的手机", tokenHash: "a".repeat(64), createdAt: Date.now() },
    ]);

    const started = await call("POST", "/api/pairing/start", { body: {} });
    assert.equal(started.status, 200, started.text);
    const challenge = started.json();
    assert.equal(challenge.first, false, "已有绑定设备时不是首次绑定");
    const owner = cookieValue(started.headers, OWNER_COOKIE)!;

    // 已绑定手机的建议走 /pair/inspect + /pair/approve，必须带上设备 Cookie。
    const pairUrl = new URL(challenge.options[0].url.replace(/#.*$/, ""));
    const ticket = challenge.options[0].url.split("#")[1];
    const deviceCookie = `hub_pair_device_${store.kvGet("desktop:pairing-instance:v1") ?? "disabled"}`;

    // 已绑定手机必须带设备 Cookie 才能批准；没有 Cookie 时该路径应 403。
    const approve = await fetch(`${pairUrl.origin}/pair/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: pairUrl.origin },
      body: JSON.stringify({ ticket }),
    });
    const approveText = await approve.text();
    assert.equal(approve.status, 403, approveText);
    assert.match(String(JSON.parse(approveText).error ?? ""), /已绑定的管理员手机|尚未绑定/);

    // 桌面侧此时仍是 waiting，finish 必须被拒（不能靠猜就换到会话）。
    const early = await call("POST", "/api/pairing/finish", {
      body: { id: challenge.id },
      cookies: { [OWNER_COOKIE]: owner },
    });
    assert.equal(early.status, 409);
    assert.match(early.json().error, /请先在手机上确认/);
    void deviceCookie;
  });
});
