import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@coding-hub/core";
import { handleArenaBrowserGateway } from "../src/arena-browser-gateway.js";

// 这些用例覆盖中继的 HTTP 契约（本机限制、方法、字段白名单、鉴权、错误码）。
// 中继本身的状态机由 arena-browser-relay.test.ts 覆盖；这里不重复。

const OWNER_TOKEN = "platform-token";

function makeService() {
  const dir = mkdtempSync(join(tmpdir(), "hub-arena-gw-"));
  const store = new Store(join(dir, "test.db"));
  const service = {
    store,
    sessionSecret: "test-session-secret",
    logger: { warn: () => undefined, info: () => undefined, error: () => undefined, debug: () => undefined },
  };
  return { service, store, dir };
}

interface CallResult {
  status: number;
  body: any;
}

async function withGateway(
  run: (call: (path: string, options?: { method?: string; headers?: Record<string, string>; body?: unknown }) => Promise<CallResult>, context: { store: Store; port: number }) => Promise<void>,
) {
  const { service, store, dir } = makeService();
  const app = Fastify({ logger: false });
  // 平台 token 必须存在，connect/status 才可能通过鉴权。
  const token = store.createToken("arena-platform", "admin");
  app.addHook("preHandler", async (request, reply) => {
    const handled = await handleArenaBrowserGateway(request as never, reply as never, service as never);
    if (handled) return reply;
    return undefined;
  });
  app.all("/gw/arena/browser/:action", async (request) => request.params);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  try {
    await run(async (path, options = {}) => {
      const method = options.method ?? (path.endsWith("/status") ? "GET" : "POST");
      const headers: Record<string, string> = { ...(options.headers ?? {}) };
      if (options.body !== undefined) headers["content-type"] = "application/json";
      const response = await fetch(`${origin}${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      const text = await response.text();
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* 保留原文 */ }
      return { status: response.status, body: parsed };
    }, { store, port: 0 });
  } finally {
    void token;
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function code(result: CallResult): string {
  return String(result.body?.error?.code ?? "");
}

test("未匹配的 action 交回后续路由（不劫持）", async () => {
  await withGateway(async (call) => {
    const result = await call("/gw/arena/browser/unknown");
    // 我们的 hook 返回 false，路由本身会把 params 当响应。
    assert.equal(result.status, 200);
    assert.equal(result.body.action, "unknown");
  });
});

test("connect: 缺少平台 token 时 401", async () => {
  await withGateway(async (call) => {
    const result = await call("/gw/arena/browser/connect", { body: {} });
    assert.equal(result.status, 401);
    assert.equal(code(result), "invalid_api_key");
  });
});

test("connect: 用管理员 token 可签发凭据，响应含 token 与 expiresAt", async () => {
  await withGateway(async (call, { store }) => {
    const admin = store.createToken("admin", "admin");
    const result = await call("/gw/arena/browser/connect", {
      headers: { authorization: `Bearer ${admin.token}` },
      body: {},
    });
    assert.equal(result.status, 200);
    assert.equal(typeof result.body.token, "string");
    assert.equal(typeof result.body.expiresAt, "number");
  });
});

test("connect: 未知字段被字段白名单拒绝", async () => {
  await withGateway(async (call, { store }) => {
    const admin = store.createToken("admin", "admin");
    const result = await call("/gw/arena/browser/connect", {
      headers: { authorization: `Bearer ${admin.token}` },
      body: { unexpected: true },
    });
    assert.equal(result.status, 400);
    assert.equal(code(result), "invalid_request");
  });
});

test("status: 用 GET，未连接时返回安全投影", async () => {
  await withGateway(async (call, { store }) => {
    const admin = store.createToken("admin", "admin");
    const result = await call("/gw/arena/browser/status", {
      method: "GET",
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { connected: false, pending: false, submitted: false, expiresAt: null });
  });
});

test("status: 用 POST 会 405", async () => {
  await withGateway(async (call, { store }) => {
    const admin = store.createToken("admin", "admin");
    const result = await call("/gw/arena/browser/status", {
      method: "POST",
      headers: { authorization: `Bearer ${admin.token}` },
      body: {},
    });
    assert.equal(result.status, 405);
    assert.equal(code(result), "method_not_allowed");
  });
});

test("claim: 无凭据 401", async () => {
  await withGateway(async (call) => {
    const result = await call("/gw/arena/browser/claim", { body: {} });
    assert.equal(result.status, 401);
    assert.equal(code(result), "invalid_api_key");
  });
});

test("claim: 非法凭据 401 unauthorized", async () => {
  await withGateway(async (call) => {
    const result = await call("/gw/arena/browser/claim", {
      headers: { authorization: "Bearer not-a-real-credential" },
      body: {},
    });
    assert.equal(result.status, 401);
    assert.equal(code(result), "unauthorized");
  });
});

test("confirm: 缺 jobId 是 400", async () => {
  await withGateway(async (call) => {
    const result = await call("/gw/arena/browser/confirm", {
      headers: { authorization: "Bearer some-credential" },
      body: {},
    });
    assert.equal(result.status, 400);
    assert.equal(code(result), "invalid_request");
  });
});

test("complete: 必须同时给出 id 与 frames 字符串", async () => {
  await withGateway(async (call) => {
    for (const body of [
      { jobId: "j" },
      { jobId: "j", id: "11111111-2222-3333-4444-555555555555" },
      { jobId: "j", id: "11111111-2222-3333-4444-555555555555", frames: [] },
    ]) {
      const result = await call("/gw/arena/browser/complete", {
        headers: { authorization: "Bearer some-credential" },
        body,
      });
      assert.equal(result.status, 400, JSON.stringify(body));
      assert.equal(code(result), "invalid_request");
    }
  });
});

test("fail: 缺 code 是 400", async () => {
  await withGateway(async (call) => {
    const result = await call("/gw/arena/browser/fail", {
      headers: { authorization: "Bearer some-credential" },
      body: { jobId: "j" },
    });
    assert.equal(result.status, 400);
    assert.equal(code(result), "invalid_request");
  });
});

test("disconnect: 非法凭据静默返回 ok", async () => {
  await withGateway(async (call) => {
    const result = await call("/gw/arena/browser/disconnect", {
      headers: { authorization: "Bearer never-issued" },
      body: {},
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true });
  });
});

test("跨站 Origin 被本机校验拦下（403 local_only）", async () => {
  await withGateway(async (call, { store }) => {
    const admin = store.createToken("admin", "admin");
    const result = await call("/gw/arena/browser/connect", {
      headers: { authorization: `Bearer ${admin.token}`, origin: "https://evil.example" },
      body: {},
    });
    assert.equal(result.status, 403);
    assert.equal(code(result), "browser_relay_local_only");
  });
});

test("chrome-extension 来源被放行（浏览器扩展是预期调用方）", async () => {
  await withGateway(async (call, { store }) => {
    const admin = store.createToken("admin", "admin");
    const result = await call("/gw/arena/browser/connect", {
      headers: {
        authorization: `Bearer ${admin.token}`,
        origin: `chrome-extension://${"a".repeat(32)}`,
      },
      body: {},
    });
    assert.equal(result.status, 200);
    assert.equal(typeof result.body.token, "string");
  });
});
