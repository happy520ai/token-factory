import assert from "node:assert/strict";
import test from "node:test";
import {
  inferLeakQueryType,
  leakCheckQuery,
  leakCheckStatus,
  type LeakCheckQueryResult,
  type LeakCheckStatus,
// 用 .ts 扩展名导入：node:test 原生（type stripping）与 tsx 两条路都能跑。
} from "../src/leak-check-api.ts";

interface RecordedCall {
  path: string | URL;
  init: RequestInit;
}

interface StubResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

/** 临时替换 globalThis.fetch，记录每次调用的 path/init，结束后恢复。 */
function stubFetch(handler: (path: string | URL, init: RequestInit) => StubResponse | Promise<StubResponse>) {
  const calls: RecordedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string | URL, init: RequestInit = {}) => {
    calls.push({ path, init });
    return await handler(path, init);
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

const STATUS_PAYLOAD: LeakCheckStatus = {
  state: "ready",
  configured: true,
  ready: true,
  message: "ok",
  version: "3.0.0",
  upstream: "https://github.com/garinasset/leak-check",
  supportedTypes: ["phone", "email", "id", "qq"],
  gatewayEnabled: false,
  limits: { maxDepth: 2, maxRecords: 64, queriesPerMinute: 30 },
  privacy: { localOnly: true, maskedOnly: true, queryHistory: false },
};

const QUERY_PAYLOAD: LeakCheckQueryResult = {
  type: "phone",
  queryMasked: "138****8000",
  matched: true,
  recordCount: 3,
  truncated: false,
  depthReached: 1,
  fields: {
    id: [],
    name: ["张*"],
    receiver: [],
    nickname: [],
    phone: ["138****8000"],
    address: [],
    car: [],
    email: [],
    qq: [],
    weibo: [],
    contact: [],
    company: [],
    source: ["本地库 leak-check.db"],
  },
};

test("inferLeakQueryType：手机号（含 +86 前缀与分隔符）", () => {
  assert.equal(inferLeakQueryType("13800138000"), "phone");
  assert.equal(inferLeakQueryType("+86 138-0013-8000"), "phone");
  assert.equal(inferLeakQueryType("+44 (20) 7946-0958"), "phone");
  assert.equal(inferLeakQueryType("8613800138000"), null);
});

test("inferLeakQueryType：邮箱 / 证件号 / QQ", () => {
  assert.equal(inferLeakQueryType("someone@example.cn"), "email");
  assert.equal(inferLeakQueryType("  a.b@test.org  "), "email");
  assert.equal(inferLeakQueryType("11010119900307861X"), "id");
  assert.equal(inferLeakQueryType("a123456789"), "id");
  assert.equal(inferLeakQueryType("110101199003078"), null);
  assert.equal(inferLeakQueryType("12345678"), "qq");
});

test("inferLeakQueryType：识别不出返回 null", () => {
  assert.equal(inferLeakQueryType(""), null);
  assert.equal(inferLeakQueryType("   "), null);
  assert.equal(inferLeakQueryType("abc"), null);
  assert.equal(inferLeakQueryType("a@b"), null);
  assert.equal(inferLeakQueryType("12345678901234"), null);
});

test("leakCheckStatus：GET /api/leak-check/status，same-origin + no-store", async () => {
  const stub = stubFetch(() => ({ ok: true, status: 200, json: async () => STATUS_PAYLOAD }));
  try {
    const status = await leakCheckStatus();
    assert.equal(status.version, "3.0.0");
    assert.equal(status.ready, true);
    assert.equal(stub.calls.length, 1);
    const call = stub.calls[0];
    assert.ok(call);
    assert.equal(call.path, "/api/leak-check/status");
    assert.equal(call.init.method, undefined);
    assert.equal(call.init.credentials, "same-origin");
    assert.equal(call.init.cache, "no-store");
    assert.equal((call.init.headers as Record<string, string>)["content-type"], "application/json");
  } finally {
    stub.restore();
  }
});

test("leakCheckQuery：POST body 恰为 { q, authorized: true }，signal 原样透传", async () => {
  const stub = stubFetch(() => ({ ok: true, status: 200, json: async () => QUERY_PAYLOAD }));
  try {
    const controller = new AbortController();
    const result = await leakCheckQuery({ q: "13800138000", authorized: true }, controller.signal);
    assert.equal(result.matched, true);
    assert.equal(result.recordCount, 3);
    const call = stub.calls[0];
    assert.ok(call);
    assert.equal(call.path, "/api/leak-check/query");
    assert.equal(call.init.method, "POST");
    assert.deepEqual(JSON.parse(String(call.init.body)), { q: "13800138000", authorized: true });
    assert.equal(call.init.signal, controller.signal);
    assert.equal(call.init.cache, "no-store");
  } finally {
    stub.restore();
  }
});

test("leakCheckQuery：authorized 原样透传（true 必须由 UI 显式勾选产生）", async () => {
  const stub = stubFetch(() => ({ ok: true, status: 200, json: async () => QUERY_PAYLOAD }));
  try {
    await leakCheckQuery({ q: "x@example.com", authorized: true });
    const call = stub.calls[0];
    assert.ok(call);
    assert.equal((JSON.parse(String(call.init.body)) as { authorized: boolean }).authorized, true);
  } finally {
    stub.restore();
  }
});

test("非 2xx：优先用响应体 { error } 文本抛错", async () => {
  const stub = stubFetch(() => ({ ok: false, status: 429, json: async () => ({ error: "查询过于频繁" }) }));
  try {
    await assert.rejects(leakCheckQuery({ q: "13800138000", authorized: true }), /查询过于频繁/);
  } finally {
    stub.restore();
  }
});

test("非 2xx 且响应体非 JSON：回退为 HTTP 状态码消息", async () => {
  const stub = stubFetch(() => ({
    ok: false,
    status: 500,
    json: async () => {
      throw new Error("not json");
    },
  }));
  try {
    await assert.rejects(leakCheckStatus(), /HTTP 500/);
  } finally {
    stub.restore();
  }
});
