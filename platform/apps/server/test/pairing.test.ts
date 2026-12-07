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
