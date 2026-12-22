import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { EventEmitter, once } from "node:events";
import Fastify from "fastify";
import {
  handleGatewayForward,
  witnessTurnCap,
  turnCapWitnessed,
  bindWitnessStore,
  clearTurnCapWitness,
  clearRotationState,
  waitForEngine,
  markStreamUnstable,
  streamUnstableNow,
  clearStreamUnstable,
  retryBudgetExceeded,
  TOOL_BUFFER_DEADLINE_MS,
  TOOL_BUFFER_RETRY_DEADLINE_MS,
  TOOL_BUFFER_NO_CONTENT_DEADLINE_MS,
  TOOL_BUFFER_NO_CONTENT_RETRY_DEADLINE_MS,
  TOOL_LIMIT_FALLBACK_BUDGET_MS,
} from "../src/gateway.js";
import { gatewayEngineLoad } from "../src/gateway-load.js";
import type { EngineCandidate } from "../src/engine-catalog.js";
import type { ModelFallbackCandidate } from "../src/model-fallback.js";
import type { PlatformService } from "../src/service.js";
import type { Agent2ApiAdapter } from "@coding-hub/engines";
import { RoutingPolicy } from "../src/routing-policy.js";

/**
 * These tests drive the real handler over real HTTP: a fake engine returns
 * `session_turn_limit_exceeded` for the plain session id and succeeds for the
 * rotated one, so the assertions are about what a client and the engine
 * actually observe, not about internals.
 */

interface FakeEngine {
  url: string;
  sessionIds: string[];
  payloads: Array<Record<string, unknown> | null>;
  cancelled: number;
  close(): Promise<void>;
}

/** `handler` decides the reply for each (sessionId, requestIndex). */
async function fakeEngine(
  handler: (
    sessionId: string,
    index: number,
    payload: Record<string, unknown> | null,
  ) => { status: number; body: unknown; contentType?: string },
): Promise<FakeEngine> {
  const sessionIds: string[] = [];
  const payloads: Array<Record<string, unknown> | null> = [];
  let cancelled = 0;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    response.once("close", () => { if (!response.writableFinished) cancelled++; });
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const sessionId = String(request.headers["x-session-id"] ?? "");
      const index = sessionIds.length;
      sessionIds.push(sessionId);
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
      payloads.push(parsed);
      const { status, body, contentType = "application/json" } = handler(sessionId, index, parsed);
      response.writeHead(status, { "content-type": contentType });
      // `{ __cut: "..." }` writes the prefix then kills the socket, which is how
      // an upstream mid-stream drop looks to the pump.
      if (body && typeof body === "object" && "__cut" in (body as Record<string, unknown>)) {
        response.write(String((body as Record<string, unknown>).__cut ?? ""));
        setTimeout(() => response.destroy(), 5);
        return;
      }
      if (body && typeof body === "object" && "__chunks" in body) {
        const { __chunks: parts, delayMs = 5, hang = false, onChunk } = body as {
          __chunks: string[]; delayMs?: number; hang?: boolean;
          onChunk?: (response: ServerResponse, index: number) => void;
        };
        parts.forEach((part, partIndex) => setTimeout(() => {
          if (response.destroyed) return;
          response.write(part);
          onChunk?.(response, partIndex);
          if (partIndex === parts.length - 1 && !hang) response.end();
        }, delayMs * (partIndex + 1)));
        return;
      }
      // A string body is written verbatim so SSE frames survive the fake.
      response.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake engine did not bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    sessionIds,
    payloads,
    get cancelled() { return cancelled; },
    close: async () => {
      server.closeAllConnections?.();
      server.close();
      await once(server, "close");
    },
  };
}

const TURN_LIMIT = { error: { message: "Turn execution failed", provider: "new-provider-8", provider_code: "session_turn_limit_exceeded", retryable: false } };
const OK = { id: "resp_1", choices: [{ message: { role: "assistant", content: "ok" } }] };

function makeService(options: {
  magpieBase: string;
  agent2apiBase?: string;
  candidates: EngineCandidate[];
  cascadeMode?: "failover" | "balance";
  route?: EngineCandidate & { ruleId: string | null };
  tokens?: Record<string, string>;
  /** Per-model expiry probe; defaults to "nothing is expiring". */
  prepareModel?: (model: string) => boolean | Promise<boolean>;
  modelFallbacks?: ModelFallbackCandidate[];
}): { service: PlatformService; calls: Array<{ engine: string; model: string; status: number }>; kv: Map<string, string> } {
  const calls: Array<{ engine: string; model: string; status: number }> = [];
  // A tiny kv stands in for the platform store so witness/rotation persistence
  // is exercised end to end without a real database.
  const kv = new Map<string, string>();
  const tokens = new Map(Object.entries(options.tokens ?? { "test-token": "client-1" }));
  const slots = new Map<string, number>();
  const service = {
    store: {
      authenticate: (token: string) => {
        const id = tokens.get(token);
        return id ? { id, kind: "client" } : null;
      },
      resolveRoute: (model: string) => options.route ?? { engine: "magpie" as const, model: model || "m1", ruleId: null },
      gatewayDebugSettings: () => ({ enabled: false, maxBytes: 0 }),
      recordGatewayRequest: (record: { engine: string; model: string; status: number }) => calls.push(record),
      recordGatewayDebug: () => {},
      kvGet: (key: string) => kv.get(key) ?? null,
      kvSet: (key: string, value: string) => void kv.set(key, value),
    },
    engineCandidates: async () => options.candidates,
    modelFallbackCandidates: async () => options.modelFallbacks ?? [],
    cascadeMode: options.cascadeMode ?? "failover",
    enginePenalized: () => false,
    nextCascadeSlot: (key: string) => {
      const slot = slots.get(key) ?? 0;
      slots.set(key, slot + 1);
      return slot;
    },
    noteFailover: () => {},
    noteEngineFailure: () => {},
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    adapters: {
      magpie: { gatewayBase: options.magpieBase },
      agent2api: { gatewayBase: options.agent2apiBase ?? options.magpieBase },
    },
    engineKeys: { agent2apiApiKey: "engine-key" },
    // The expiry sweep is a background service in production; here it answers
    // per candidate model so tests can steer selection without any cloud call.
    routingPolicy: {
      prepareModel: async (model: string) => (options.prepareModel ? options.prepareModel(model) : false),
    },
  } as unknown as PlatformService;
  return { service, calls, kv };
}

async function hub(service: PlatformService): Promise<{ url: string; close(): Promise<void> }> {
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.all("/gw/*", async (request, reply) => {
    const endpoint = request.url.split("?")[0]?.slice(3) ?? "";
    if (endpoint === "/v1/models" && request.method === "GET") return reply.send({ object: "list", data: [] });
    await handleGatewayForward(request, reply, service);
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("hub did not bind");
  return {
    url: `http://127.0.0.1:${address.port}/gw`,
    close: async () => {
      await app.close();
    },
  };
}

const CONVERSATION = {
  model: "m1",
  messages: [
    { role: "system", content: "you are a coding agent" },
    { role: "user", content: "实现会话轮次配额轮换" },
    { role: "assistant", content: "好的" },
    { role: "user", content: "继续" },
  ],
  stream: false,
};

async function post(
  base: string,
  body: unknown,
  endpoint = "/v1/chat/completions",
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; headers: Headers }> {
  const response = await fetch(`${base}${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test-token", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

test("跨模型流式：保留原始 SSE 与切换响应头，备用不提前提交缓冲流", async () => {
  const fallbackModel = "gpt-stream-backup";
  clearTurnCapWitness();
  clearStreamUnstable();
  witnessTurnCap(`magpie/${fallbackModel}`);
  markStreamUnstable(`magpie/${fallbackModel}`);
  const stream = 'data: {"choices":[{"delta":{"content":"complete answer"},"finish_reason":null}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((_session, _index, payload) => payload?.model === fallbackModel
    ? { status: 200, body: stream, contentType: "text/event-stream" }
    : { status: 503, body: { error: { message: "unavailable" } } });
  const { service, calls } = makeService({
    magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }],
    modelFallbacks: [{ engine: "magpie", model: fallbackModel, reason: "recent-success" }],
  });
  const server = await hub(service);
  try {
    const response = await post(server.url, { ...CONVERSATION, stream: true });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.text, stream);
    assert.equal(response.headers.get("x-platform-model-fallback"), "true");
    assert.equal(calls[0]?.model, fallbackModel);
    assert.equal(calls[0]?.stream, true);
  } finally {
    clearTurnCapWitness();
    clearStreamUnstable();
    await server.close();
    await engine.close();
  }
});

test("SSE 缓冲已提交：只发过 keepalive 时原模型失败仍可换模型，原模型内容不外泄", async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  witnessTurnCap("magpie/m1");
  markStreamUnstable("magpie/m1");
  const answer = 'data: {"choices":[{"delta":{"content":"backup answer"},"finish_reason":null}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((_session, _index, payload) => payload?.model === "gpt-stream-backup"
    ? { status: 200, contentType: "text/event-stream", body: answer }
    : { status: 200, contentType: "text/event-stream",
      body: 'data: {"choices":[{"delta":{"content":"m1 partial"},"finish_reason":null}]}\n\ndata: {"error":{"message":"upstream temporarily unavailable"}}\n\n' });
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  let lookups = 0;
  service.modelFallbackCandidates = async () => {
    lookups++;
    return [{ engine: "magpie", model: "gpt-stream-backup", reason: "recent-success" }];
  };
  const server = await hub(service);
  try {
    const response = await post(server.url, { ...CONVERSATION, stream: true });
    assert.equal(response.status, 200);
    assert.equal(lookups, 1);
    // Only keepalive comments precede the backup's complete answer.
    assert.equal(response.text.replace(/^(?:: keepalive\n\n)*/, ""), answer);
    assert.doesNotMatch(response.text, /m1 partial|upstream_stream_error/);
    assert.equal(engine.payloads.at(-1)?.model, "gpt-stream-backup");
  } finally {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    await server.close();
    await engine.close();
  }
});

test("跨模型总尝试预算：账号轮换与两个备用共用 12 次上限", async () => {
  clearRotationState();
  const engine = await fakeEngine(() => ({ status: 429, body: { error: { message: "too many requests" } } }));
  const { service, calls } = makeService({
    magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }],
    modelFallbacks: [
      { engine: "magpie", model: "gpt-budget-one", reason: "recent-success" },
      { engine: "magpie", model: "gpt-budget-two", reason: "recent-success" },
    ],
  });
  const server = await hub(service);
  try {
    const response = await post(server.url, CONVERSATION);
    assert.equal(response.status, 429, response.text);
    assert.equal(engine.payloads.length, 12);
    for (const model of ["m1", "gpt-budget-one", "gpt-budget-two"]) {
      assert.equal(engine.payloads.filter((payload) => payload?.model === model).length, 4);
    }
    assert.equal(calls[0]?.model, "gpt-budget-two");
  } finally {
    clearRotationState();
    await server.close();
    await engine.close();
  }
});

test("跨模型时间预算：420 秒耗尽后保留上游错误，不再查询备用", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const engine = await fakeEngine(() => {
    now += 420_001;
    return { status: 503, body: { error: { message: "original timeout failure" } } };
  });
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  let lookups = 0;
  service.modelFallbackCandidates = async () => { lookups++; return []; };
  const server = await hub(service);
  try {
    const response = await post(server.url, CONVERSATION);
    assert.equal(response.status, 503, response.text);
    assert.deepEqual(JSON.parse(response.text), { error: { message: "original timeout failure" } });
    assert.equal(engine.payloads.length, 1);
    assert.equal(lookups, 0);
  } finally {
    t.mock.restoreAll();
    await server.close();
    await engine.close();
  }
});

for (const limit of ["bytes", "deadline"] as const) {
  for (const complete of [true, false]) {
    test(`缓冲${limit}上限转直通：保留所有字节，完成=${complete}，不重试或惩罚`, { timeout: 10_000 }, async (t) => {
      clearTurnCapWitness();
      clearStreamUnstable();
      const prefix = 'data: {"choices":[{"delta":{"content":"prefix"}}]}\n\n';
      const suffix = complete ? 'data: [DONE]\n\n' : 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
      const padding = limit === "bytes" ? `: ${"x".repeat(8 * 1024 * 1024 + 1)}\n\n` : ": waiting\n\n";
      if (limit === "deadline") {
        const schedule = globalThis.setTimeout;
        t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
          schedule(callback, ms === 300_000 ? 25 : ms, ...args)) as typeof setTimeout);
      }
      const engine = await fakeEngine(() => ({
        status: 200, contentType: "text/event-stream",
        body: { __chunks: [prefix, padding, suffix], delayMs: limit === "deadline" ? 50 : 5 },
      }));
      const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
      let penalties = 0;
      let fallbacks = 0;
      service.noteEngineFailure = () => { penalties++; };
      service.modelFallbackCandidates = async () => { fallbacks++; return []; };
      const server = await hub(service);
      witnessTurnCap("magpie/m1");
      markStreamUnstable("magpie/m1");
      try {
        const response = await post(server.url, { ...CONVERSATION, stream: true }, "/v1/chat/completions", { "x-session-id": `buffer-limit-${limit}-${complete}` });
        assert.equal(response.status, 200);
        const original = prefix + padding + suffix;
        assert.equal(response.text.slice(0, original.length), original);
        if (complete) assert.equal(response.text, original);
        else {
          const failure = response.text.slice(original.length);
          assert.match(failure, /"code":"upstream_stream_incomplete"/);
          assert.doesNotMatch(failure, /\[DONE\]/);
        }
        assert.deepEqual(calls.map((call) => call.status), [complete ? 200 : 502]);
        assert.equal(engine.payloads.length, 1);
        assert.equal(penalties, 0);
        assert.equal(fallbacks, 0);
      } finally {
        t.mock.restoreAll();
        clearTurnCapWitness();
        clearStreamUnstable();
        await server.close();
        await engine.close();
      }
    });
  }
}

for (const large of [false, true]) {
  test(`流头等待期限 ${large ? "长" : "短"}：未完成的 read 不阻塞期限或丢字节`, { timeout: 5000 }, async (t) => {
    clearTurnCapWitness();
    clearStreamUnstable();
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
      schedule(callback, ms === (large ? 135_000 : 20_000) ? 25 : ms, ...args)) as typeof setTimeout);
    const prefix = ": waiting\n\n";
    const suffix = 'data: {"choices":[{"delta":{"content":"late"}}]}\n\ndata: [DONE]\n\n';
    const engine = await fakeEngine(() => ({
      status: 200, contentType: "text/event-stream",
      body: { __chunks: [prefix, suffix], delayMs: 50, hang: large },
    }));
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
    const server = await hub(service);
    witnessTurnCap("magpie/m1");
    try {
      const response = await post(server.url, { model: "m1", stream: true, messages: [{ role: "user", content: "x".repeat(large ? 110_000 : 1) }] });
      assert.equal(response.status, large ? 502 : 200, response.text);
      if (large) assert.match(response.text, /no content within 135s/);
      else assert.equal(response.text, prefix + suffix);
      assert.deepEqual(calls.map((call) => call.status), [large ? 502 : 200]);
      assert.equal(engine.payloads.length, 1);
    } finally {
      t.mock.restoreAll();
      clearTurnCapWitness();
      clearStreamUnstable();
      await server.close();
      await engine.close();
    }
  });
}

for (const mode of ["head", "buffered"] as const) {
  for (const name of ["error", "response.failed"]) {
    for (const message of ["已回复 100 轮，请开启新会话", "Insufficient account balance", "Upstream rate limit exceeded, please retry later"]) {
      test(`非 JSON 命名错误帧 ${mode} ${name} ${message}：保留分类并轮换账号`, async () => {
        clearTurnCapWitness();
        clearStreamUnstable();
        clearRotationState();
        const done = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
        const engine = await fakeEngine((_session, index) => ({
          status: 200, contentType: "text/event-stream",
          body: index === 0 ? `event: ${name}\ndata: ${message}\n\n` : done,
        }));
        const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
        let penalties = 0;
        service.noteEngineFailure = () => { penalties++; };
        const server = await hub(service);
        witnessTurnCap("magpie/m1");
        if (mode === "buffered") markStreamUnstable("magpie/m1");
        try {
          const response = await post(server.url, { ...CONVERSATION, stream: true }, "/v1/chat/completions", { "x-session-id": `plain-${mode}-${name}` });
          assert.equal(response.status, 200, response.text);
          assert.equal(response.text, done);
          assert.equal(engine.payloads.length, 2);
          assert.notEqual(engine.sessionIds[0], engine.sessionIds[1], "account-scoped refusals should rotate");
          assert.deepEqual(engine.payloads[0], engine.payloads[1], "account refusal must not shorten a small conversation");
          assert.equal(penalties, 0);
          assert.deepEqual(calls.map((call) => call.status), [200]);
        } finally {
          clearTurnCapWitness();
          clearStreamUnstable();
          clearRotationState();
          await server.close();
          await engine.close();
        }
      });
    }
  }
}

for (const mode of ["head", "buffered"] as const) {
test(`Doubao deterministic parse error (${mode}) skips account rotation and enters model fallback`, { timeout: 10_000 }, async () => {
  clearStreamUnstable();
  clearRotationState();
  const model = "doubaowork-person-deepseek-v4-1-flash-261017";
  const fallbackModel = "doubao-fallback";
  const refusal = mode === "head"
    ? `event: error\ndata: ${JSON.stringify({ message: "豆包工作：上游返回了无法解析的错误" })}\n\n`
    : `data: ${JSON.stringify({ error: { message: "豆包工作：上游返回了无法解析的错误" } })}\n\n`;
  const done = 'data: {"choices":[{"delta":{"content":"fallback answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((_session, _index, payload) => payload?.model === model
    ? { status: 200, contentType: "text/event-stream", body: refusal }
    : { status: 200, contentType: "text/event-stream", body: done });
  const { service, calls } = makeService({
    magpieBase: engine.url,
    agent2apiBase: engine.url,
    candidates: [{ engine: "agent2api", model }],
    route: { engine: "agent2api", model, ruleId: null },
    modelFallbacks: [{ engine: "magpie", model: fallbackModel, reason: "recent-success" }],
  });
  if (mode === "buffered") markStreamUnstable(`agent2api/${model}`);
  const server = await hub(service);
  try {
    const response = await post(
      server.url,
      { ...CONVERSATION, model: `pool/${model}`, stream: true },
      "/v1/chat/completions",
      { "x-session-id": "doubao-parse-error-fallback" },
    );
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /fallback answer/);
    assert.match(response.text, /\[DONE\]/);
    assert.doesNotMatch(response.text, /无法解析|upstream_stream_error/);
    assert.deepEqual(engine.payloads.map((payload) => payload?.model), [model, fallbackModel]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.model, fallbackModel);
  } finally {
    clearStreamUnstable();
    clearRotationState();
    await server.close();
    await engine.close();
  }
});
}

test("流头字节上限转直通：保留超限注释与后续首个内容帧", { timeout: 10_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  const padding = `: ${"x".repeat(512 * 1024 + 32)}\n\n`;
  const suffix = 'data: {"choices":[{"delta":{"content":"after-limit"}}]}\n\ndata: [DONE]\n\n';
  const body = { model: "m1", stream: true, messages: [{ role: "user", content: "x".repeat(600 * 1024) }] };
  const engine = await fakeEngine(() => ({
    status: 200, contentType: "text/event-stream",
    body: { __chunks: [padding, suffix], delayMs: 5 },
  }));
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  witnessTurnCap("magpie/m1");
  try {
    const response = await post(server.url, body);
    assert.equal(response.status, 200, response.text.slice(-200));
    assert.equal(response.text, padding + suffix);
    assert.deepEqual(calls.map((call) => call.status), [200]);
    assert.equal(engine.payloads.length, 1);
    assert.ok(JSON.stringify(engine.payloads[0]).length > 96 * 1024, "must exercise the long head window");
    assert.equal(streamUnstableNow("magpie/m1"), false);
  } finally {
    clearTurnCapWitness();
    clearStreamUnstable();
    await server.close();
    await engine.close();
  }
});

test("流头超限切换直通后断连：取消上游并记为 499", { timeout: 10_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  const engine = await fakeEngine(() => ({
    status: 200, contentType: "text/event-stream",
    body: { __chunks: [`: ${"x".repeat(512 * 1024 + 32)}\n\n`], hang: true },
  }));
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  const controller = new AbortController();
  witnessTurnCap("magpie/m1");
  try {
    const response = await fetch(`${server.url}/v1/chat/completions`, {
      method: "POST", signal: controller.signal,
      headers: { authorization: "Bearer test-token", "content-type": "application/json", "x-session-id": "cancel-head-upstream" },
      body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "x".repeat(600 * 1024) }] }),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    assert.ok(first.value?.byteLength);
    controller.abort();
    await reader.cancel().catch(() => {});
    for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(calls.map((call) => call.status), [499]);
    assert.equal(engine.payloads.length, 1);
    for (let i = 0; i < 100 && engine.cancelled === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(engine.cancelled, 1, "downstream disconnect must cancel the upstream response");
  } finally {
    controller.abort();
    clearTurnCapWitness();
    clearStreamUnstable();
    await server.close();
    await engine.close();
  }
});

/**
 * The replay-handoff race, locked at the exact instruction instead of racing a
 * socket.
 *
 * `collectStreamBody` / `inspectStreamHead` hand the handler a replay response
 * built on the still-open upstream reader. The handler re-checks
 * `finishDisconnected()` only after awaiting them, and the collector's `finally`
 * has already removed its abort listener — so a disconnect landing in that gap
 * used to leave the origin generating for nobody and skip the cleanup the live
 * pump would have done. The production fix cancels the freshly built replay
 * body at that check. This fixture pins the gap:
 *
 *  - buffered: the close is fired from `AbortSignal.prototype.removeEventListener`
 *    right after the collector removed its own abort listener, so the collector
 *    cannot cancel on our behalf;
 *  - stream head: that path never registers an abort listener, so the `Response`
 *    constructor wrapping the replay stream is the last instruction before the
 *    handler resumes — closing there is the same handoff.
 *
 * The fake upstream stays open and records `cancel()`; the assertions are what a
 * client/usage board can observe: one 499 row, a single dispatch, no penalty,
 * no unstable-window extension, and no replay byte written after the client left.
 */
class HandoffRaw extends EventEmitter {
  destroyed = false;
  writableFinished = false;
  readonly written: unknown[] = [];
  writeHead(): this {
    return this;
  }
  flushHeaders(): void {}
  write(chunk: unknown): boolean {
    this.written.push(chunk);
    return true;
  }
  end(): void {
    this.writableFinished = true;
  }
  /** Emit the same `close` a vanished client produces on a real ServerResponse. */
  vanish(): void {
    this.destroyed = true;
    this.emit("close");
  }
}

for (const mode of ["drain", "close", "error", "silent-close", "throw", "timeout"] as const) {
  test(`实时流背压 ${mode}：不挂起、不重复审计、释放 reader 与监听器`, { timeout: 3000 }, async (t) => {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    const prefix = 'data: {"choices":[{"delta":{"content":"kept"}}]}\n\n';
    const done = 'data: [DONE]\n\n';
    let reads = 0;
    let cancels = 0;
    let fetches = 0;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads++;
        if (reads === 1) {
          controller.enqueue(new TextEncoder().encode(prefix + (mode === "drain" ? done : "")));
          return;
        }
        if (mode === "drain") return controller.close();
        if (mode === "timeout") return new Promise<void>((_resolve, reject) => {
          setTimeout(() => reject(new DOMException("must-not-leak-upstream-secret", "TimeoutError")), 10);
        });
        return new Promise<void>(() => {});
      },
      cancel() { cancels++; },
    });
    class BackpressureRaw extends HandoffRaw {
      override write(chunk: unknown): boolean {
        this.written.push(chunk);
        if (mode === "timeout") return true;
        if (mode === "throw") throw new Error("must-not-leak-write-secret");
        setTimeout(() => {
          if (mode === "drain") this.emit("drain");
          else if (mode === "close") this.vanish();
          else if (mode === "silent-close") this.destroyed = true;
          else this.emit("error", new Error("must-not-leak-write-secret"));
        }, 5);
        return false;
      }
    }
    const raw = new BackpressureRaw();
    const { service, calls } = makeService({ magpieBase: "http://127.0.0.1:1", candidates: [{ engine: "magpie", model: "m1" }] });
    const logs: string[] = [];
    service.logger.warn = (_scope, message) => { logs.push(message); };
    let penalties = 0;
    let fallbacks = 0;
    service.noteEngineFailure = () => { penalties++; };
    service.modelFallbackCandidates = async () => { fallbacks++; return []; };
    t.mock.method(globalThis, "fetch", async () => {
      fetches++;
      return new Response(upstream, { headers: { "content-type": "text/event-stream" } });
    });
    const payload = { ...CONVERSATION, stream: true };
    try {
      await handleGatewayForward({
        id: `pressure-${mode}`, url: "/gw/v1/chat/completions", method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        rawBody: Buffer.from(JSON.stringify(payload)),
      } as unknown as Parameters<typeof handleGatewayForward>[0], {
        raw, hijack() {},
      } as unknown as Parameters<typeof handleGatewayForward>[1], service);
      for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      await new Promise<void>((resolve) => setImmediate(resolve));
      const failedByClient = mode !== "drain" && mode !== "timeout";
      assert.deepEqual(calls.map((call) => call.status), [failedByClient ? 499 : mode === "timeout" ? 502 : 200]);
      assert.equal(fetches, 1);
      assert.equal(penalties, 0);
      assert.equal(fallbacks, 0);
      assert.equal(upstream.locked, false);
      for (const event of ["drain", "close", "error"]) {
        const pumpListeners = raw.listeners(event).filter((listener) => ["finish", "onClose", "onWriteError"].includes(listener.name));
        assert.equal(pumpListeners.length, 0, `${event} 不应残留实时泵的监听器`);
      }
      const bytes = Buffer.concat(raw.written.map((chunk) => Buffer.from(chunk as Uint8Array))).toString("utf8");
      assert.doesNotMatch(bytes + logs.join("\n"), /must-not-leak/);
      if (mode === "drain") assert.equal(bytes, prefix + done);
      else if (mode === "timeout") {
        assert.ok(bytes.startsWith(prefix));
        assert.match(bytes, /"code":"upstream_stream_error"/);
        assert.ok(logs.some((line) => line.includes("cause=upstream_timeout")));
      } else {
        assert.equal(cancels, 1);
        assert.doesNotMatch(bytes, /"error":|\[DONE\]/);
        assert.equal(streamUnstableNow("magpie/m1"), false);
        if (mode === "error" || mode === "throw") assert.ok(logs.some((line) => line.includes("cause=client_write_error")));
      }
    } finally {
      raw.vanish();
      t.mock.restoreAll();
      clearTurnCapWitness();
      clearStreamUnstable();
      clearRotationState();
    }
  });
}

for (const scenario of [
  { name: "buffered 字节上限 8MiB", handoff: "buffered", chunk: `: ${"x".repeat(8 * 1024 * 1024 + 1)}\n\n`, minPulls: 1, timer: 0 },
  { name: "buffered 期限 300s", handoff: "buffered", chunk: ": waiting\n\n", minPulls: 2, timer: 300_000 },
  { name: "流头字节上限 512KiB", handoff: "head", chunk: `: ${"x".repeat(512 * 1024 + 32)}\n\n`, minPulls: 1, timer: 0 },
  { name: "流头短期限 20s", handoff: "head", chunk: ": waiting\n\n", minPulls: 2, timer: 20_000 },
] as const) {
  test(`回放移交断连（${scenario.name}）：取消回放上游、只记 499、不重试不惩罚`, { timeout: 10_000 }, async (t) => {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    const now = Date.now();
    // The in-memory witness is enough to select the buffered/head path; the
    // persistent kv is intentionally left empty so a failure-path re-mark of
    // the unstable window is visible after the run.
    witnessTurnCap("magpie/m1", now - 1_000);
    if (scenario.handoff === "buffered") markStreamUnstable("magpie/m1", now - 1_000);
    if (scenario.timer > 0) {
      const schedule = globalThis.setTimeout;
      t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
        schedule(callback, ms === scenario.timer ? 25 : ms, ...args)) as typeof setTimeout);
    }

    const encoder = new TextEncoder();
    let pulls = 0;
    let pullsAtHandoff = -1;
    let cancelCalls = 0;
    let handedOff = false;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(encoder.encode(scenario.chunk));
          return;
        }
        // The origin is still generating: never another byte, never a close.
        return new Promise<void>(() => {});
      },
      cancel() {
        cancelCalls += 1;
      },
    });
    const upstreamResponse = {
      status: 200,
      statusText: "OK",
      ok: true,
      headers: new Headers({ "content-type": "text/event-stream" }),
      body: upstream,
    } as unknown as Response;

    const raw = new HandoffRaw();
    const reply = { raw, hijack() {} };
    const payload = { ...CONVERSATION, stream: true };
    const request = {
      id: "handoff",
      url: "/gw/v1/chat/completions",
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
        "x-session-id": `handoff-${scenario.handoff}-${scenario.timer}`,
      },
      rawBody: Buffer.from(JSON.stringify(payload)),
    };

    const { service, calls, kv } = makeService({
      magpieBase: "http://127.0.0.1:1",
      candidates: [{ engine: "magpie", model: "m1" }],
    });
    let penalties = 0;
    let failovers = 0;
    service.noteEngineFailure = () => { penalties += 1; };
    service.noteFailover = () => { failovers += 1; };

    const realFetch = globalThis.fetch;
    const realResponse = globalThis.Response;
    let fetchCalls = 0;
    let armed = false;
    let trigger: (() => void) | null = null;
    let patchedSignalProto: Record<string, unknown> | null = null;
    let capturedSignal: AbortSignal | null = null;
    let capturedListener: unknown = null;

    const fireHandoff = (): void => {
      if (handedOff) return;
      handedOff = true;
      pullsAtHandoff = pulls;
      raw.vanish();
    };
    trigger = fireHandoff;

    if (scenario.handoff === "buffered") {
      const signalProto = AbortSignal.prototype as unknown as {
        addEventListener(this: AbortSignal, type: string, listener: unknown, options?: unknown): void;
        removeEventListener(this: AbortSignal, type: string, listener: unknown, options?: unknown): void;
      };
      const originalAdd = signalProto.addEventListener;
      const originalRemove = signalProto.removeEventListener;
      patchedSignalProto = signalProto as unknown as Record<string, unknown>;
      signalProto.addEventListener = function (this: AbortSignal, type: string, listener: unknown, options?: unknown) {
        if (armed && type === "abort" && typeof options === "object" && options !== null && (options as { once?: boolean }).once === true) {
          capturedSignal = this;
          capturedListener = listener;
        }
        originalAdd.call(this, type, listener, options);
      };
      signalProto.removeEventListener = function (this: AbortSignal, type: string, listener: unknown, options?: unknown) {
        originalRemove.call(this, type, listener, options);
        if (capturedSignal === this && capturedListener === listener) {
          capturedSignal = null;
          capturedListener = null;
          trigger?.();
        }
      };
    } else {
      // `inspectStreamHead` has no abort listener to remove: its replay Response
      // is the final construction before the handler's disconnect check.
      const patched = function (this: unknown, body?: BodyInit | null, init?: ResponseInit) {
        const response = new realResponse(body, init);
        if (armed) trigger?.();
        return response;
      } as unknown as typeof Response;
      globalThis.Response = patched;
    }

    try {
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        armed = true;
        return upstreamResponse;
      }) as unknown as typeof fetch;
      await handleGatewayForward(
        request as unknown as Parameters<typeof handleGatewayForward>[0],
        reply as unknown as Parameters<typeof handleGatewayForward>[1],
        service,
      );
    } finally {
      globalThis.fetch = realFetch;
      globalThis.Response = realResponse;
      if (patchedSignalProto) {
        delete patchedSignalProto.addEventListener;
        delete patchedSignalProto.removeEventListener;
      }
      t.mock.restoreAll();
      clearTurnCapWitness();
      clearStreamUnstable();
      clearRotationState();
    }

    assert.equal(handedOff, true, "the disconnect must land exactly at the replay handoff");
    assert.ok(pullsAtHandoff >= scenario.minPulls, `the scenario must reach its replay transfer point before the close (pulls=${pullsAtHandoff})`);
    assert.equal(pulls, pullsAtHandoff, "nobody may pull the replay after the client left");
    assert.equal(cancelCalls, 1, "the freshly built replay body must cancel the still-open upstream");
    assert.equal(fetchCalls, 1, "a client disconnect is not retried");
    assert.equal(penalties, 0, "a client disconnect must not penalize the engine");
    assert.equal(failovers, 0, "a client disconnect must not cascade");
    assert.deepEqual(calls.map((call) => call.status), [499], "exactly one 499 row and no success/error row");
    assert.equal(kv.get("gateway:stream-unstable:magpie/m1"), undefined, "a client disconnect must not extend the unstable window");
    assert.equal(raw.written.length, 0, "replay bytes must not reach a client that already left");
  });
}

for (const fixture of [
  { endpoint: "/v1/chat/completions", frame: 'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n' },
  { endpoint: "/v1/chat/completions", frame: 'data: {"choices":[{"delta":{"reasoning":"thinking"}}]}\n\n' },
  { endpoint: "/v1/responses", frame: 'data: {"type":"response.reasoning_summary_text.delta","delta":"thinking"}\n\n' },
  { endpoint: "/v1/responses", frame: 'data: {"type":"response.reasoning_text.delta","delta":"thinking"}\n\n' },
  { endpoint: "/v1/responses", frame: 'data: {"type":"response.reasoning.delta","delta":"thinking"}\n\n' },
]) {
  test(`仅推理增量解除流头等待 ${fixture.frame.slice(0, 70)}`, { timeout: 5000 }, async (t) => {
    clearTurnCapWitness();
    clearStreamUnstable();
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
      schedule(callback, ms === 135_000 ? 40 : ms, ...args)) as typeof setTimeout);
    const engine = await fakeEngine(() => ({ status: 200, contentType: "text/event-stream", body: { __chunks: [fixture.frame], hang: true } }));
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
    const server = await hub(service);
    witnessTurnCap("magpie/m1");
    const controller = new AbortController();
    try {
      const response = await fetch(`${server.url}${fixture.endpoint}`, {
        method: "POST", signal: controller.signal,
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "x".repeat(110_000) }] }),
      });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      assert.equal(new TextDecoder().decode(first.value), fixture.frame);
      controller.abort();
      await reader.cancel().catch(() => {});
      for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise((resolve) => schedule(resolve, 5));
      assert.deepEqual(calls.map((call) => call.status), [499]);
      assert.equal(streamUnstableNow("magpie/m1"), false);
      assert.equal(engine.payloads.length, 1);
    } finally {
      controller.abort();
      t.mock.restoreAll();
      clearTurnCapWitness();
      clearStreamUnstable();
      await engine.close();
      await server.close();
    }
  });
}

for (const mode of ["http", "head", "buffered"] as const) {
  for (const code of ["rate_limit_exceeded", "rate_limit_error", "resource_exhausted"]) {
    test(`结构化限流 ${mode} ${code}：只轮换账号，不缩历史或惩罚引擎`, async () => {
      clearTurnCapWitness();
      clearStreamUnstable();
      clearRotationState();
      const error = { code, message: "Please try later" };
      const done = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
      const engine = await fakeEngine((_session, index) => ({
        status: index === 0 && mode === "http" ? 503 : 200,
        contentType: mode === "http" ? "application/json" : "text/event-stream",
        body: index === 0 ? mode === "http" ? { error } : `data: ${JSON.stringify({ error })}\n\n` : mode === "http" ? OK : done,
      }));
      const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
      let penalties = 0;
      service.noteEngineFailure = () => { penalties++; };
      const server = await hub(service);
      if (mode !== "http") witnessTurnCap("magpie/m1");
      if (mode === "buffered") markStreamUnstable("magpie/m1");
      try {
        const response = await post(server.url, { ...CONVERSATION, stream: mode !== "http" }, "/v1/chat/completions", { "x-session-id": `structured-rate-${mode}-${code}` });
        assert.equal(response.status, 200, response.text);
        assert.match(response.text, /ok/);
        assert.equal(engine.payloads.length, 2);
        assert.notEqual(engine.sessionIds[0], engine.sessionIds[1]);
        assert.deepEqual(engine.payloads[0], engine.payloads[1]);
        assert.equal(penalties, 0);
        assert.deepEqual(calls.map((call) => call.status), [200]);
      } finally {
        clearTurnCapWitness();
        clearStreamUnstable();
        clearRotationState();
        await server.close();
        await engine.close();
      }
    });
  }
}

const COMPLETED_STREAMS = [
  { name: "chat DONE", endpoint: "/v1/chat/completions", frames: 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n' },
  { name: "chat tool_calls", endpoint: "/v1/chat/completions", frames: 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n' },
  { name: "Responses data-only", endpoint: "/v1/responses", frames: 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n' },
  { name: "Messages", endpoint: "/v1/messages", frames: 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"ok"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n' },
  { name: "Gemini", endpoint: "/v1beta/models/m1:streamGenerateContent?alt=sse", frames: 'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n' },
];

for (const mode of ["direct", "head", "buffered"] as const) {
  for (const fixture of COMPLETED_STREAMS) {
    test(`完成帧 ${mode} ${fixture.name}：保留原文，尾随长注释不丢失完成状态`, async () => {
      clearTurnCapWitness();
      clearStreamUnstable();
      if (mode !== "direct") witnessTurnCap("magpie/m1");
      if (mode === "buffered") markStreamUnstable("magpie/m1");
      const padding = `: ${"x".repeat(10_000)}\n\n`;
      const engine = await fakeEngine(() => ({
        status: 200, contentType: "text/event-stream",
        body: { __chunks: [fixture.frames.slice(0, 17), fixture.frames.slice(17), padding] },
      }));
      const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
      const server = await hub(service);
      try {
        const response = await post(server.url, { model: "m1", ...(fixture.name === "Gemini" ? {} : { stream: true }) }, fixture.endpoint);
        assert.equal(response.status, 200, response.text);
        assert.equal(response.text, fixture.frames + padding);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.status, 200);
        assert.equal(engine.payloads.length, 1);
        if (mode !== "buffered") assert.equal(streamUnstableNow("magpie/m1"), false);
      } finally {
        clearTurnCapWitness();
        clearStreamUnstable();
        await server.close();
        await engine.close();
      }
    });
  }

  test(`大于 512 KiB 的完成事件 ${mode}：完成状态与原始字节均保留`, async () => {
    clearTurnCapWitness();
    clearStreamUnstable();
    if (mode !== "direct") witnessTurnCap("magpie/m1");
    if (mode === "buffered") markStreamUnstable("magpie/m1");
    const frames = `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      sequence_number: 1,
      response: { status: "completed", output: [{ content: [{ text: "x".repeat(600 * 1024) }] }] },
    })}\n\n`;
    const engine = await fakeEngine(() => ({ status: 200, contentType: "text/event-stream", body: frames }));
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
    const server = await hub(service);
    try {
      const response = await post(server.url, { model: "m1", stream: true }, "/v1/responses");
      assert.equal(response.status, 200, response.text.slice(-300));
      assert.equal(response.text, frames);
      assert.deepEqual(calls.map((call) => call.status), [200]);
      assert.equal(streamUnstableNow("magpie/m1"), mode === "buffered");
      assert.equal(engine.payloads.length, 1);
    } finally {
      clearTurnCapWitness();
      clearStreamUnstable();
      await server.close();
      await engine.close();
    }
  });

  for (const frame of [
    'data: {"type":"error","error":{"message":"temporary failure"}}\n\n',
    'data: {"type":"response.failed","response":{"error":{"message":"temporary failure"}}}\n\n',
    'data: {"type":"error",\ndata: "error":{"message":"temporary failure"}}\n\n',
  ]) {
    test(`错误帧 ${mode} ${frame.slice(0, 42)}：DONE 不能覆盖失败`, async () => {
      clearTurnCapWitness();
      clearStreamUnstable();
      if (mode !== "direct") witnessTurnCap("magpie/m1");
      if (mode === "buffered") markStreamUnstable("magpie/m1");
      const engine = await fakeEngine(() => ({
        status: 200, contentType: "text/event-stream", body: frame + 'data: [DONE]\n\n',
      }));
      const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
      const server = await hub(service);
      try {
        const response = await post(server.url, { model: "m1", stream: true });
        assert.match(response.text, /temporary failure/);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.status, 502);
        assert.equal(engine.payloads.length, 1);
      } finally {
        clearTurnCapWitness();
        clearStreamUnstable();
        await server.close();
        await engine.close();
      }
    });
  }
}

for (const mode of ["direct", "head", "buffered"] as const) {
  for (const fixture of [
    { name: "Messages", endpoint: "/v1/messages", prefix: 'data: {"type":"content_block_delta","delta":{"text":"partial"}}\n\n' },
    { name: "Gemini", endpoint: "/v1beta/models/m1:streamGenerateContent?alt=sse", prefix: 'data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\n' },
  ]) {
    test(`缺少完成帧 ${mode} ${fixture.name}：正常 EOF 也必须记 502`, async () => {
      clearTurnCapWitness();
      clearStreamUnstable();
      if (mode !== "direct") witnessTurnCap("magpie/m1");
      if (mode === "buffered") markStreamUnstable("magpie/m1");
      const engine = await fakeEngine(() => ({ status: 200, contentType: "text/event-stream", body: fixture.prefix }));
      const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
      const server = await hub(service);
      try {
        const response = await post(server.url, { model: "m1", ...(fixture.name === "Gemini" ? {} : { stream: true }) }, fixture.endpoint);
        assert.equal(response.status, 200);
        assert.deepEqual(calls.map((call) => call.status), [502]);
        assert.equal(engine.payloads.length, 1);
        if (mode === "buffered") assert.doesNotMatch(response.text, /partial/);
      } finally {
        clearTurnCapWitness();
        clearStreamUnstable();
        await server.close();
        await engine.close();
      }
    });
  }

  test(`客户端断开 ${mode}：只记 499，不惩罚、不重试、不延长不稳定窗口`, { timeout: 5000 }, async () => {
    clearTurnCapWitness();
    clearStreamUnstable();
    if (mode !== "direct") witnessTurnCap("magpie/m1");
    if (mode === "buffered") markStreamUnstable("magpie/m1");
    const engine = await fakeEngine(() => ({
      status: 200, contentType: "text/event-stream", body: { __chunks: [": pending\n\n"], hang: true },
    }));
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
    let penalties = 0;
    let fallbacks = 0;
    service.noteEngineFailure = () => { penalties++; };
    service.modelFallbackCandidates = async () => { fallbacks++; return []; };
    const server = await hub(service);
    const controller = new AbortController();
    try {
      const pending = fetch(`${server.url}/v1/chat/completions`, {
        method: "POST", signal: controller.signal,
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        body: JSON.stringify({ model: "m1", stream: true }),
      }).then(async (response) => { await response.text(); }).catch(() => {});
      for (let i = 0; i < 100 && engine.payloads.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(engine.payloads.length, 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      clearStreamUnstable();
      controller.abort();
      await pending;
      for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(calls.map((call) => call.status), [499]);
      assert.equal(penalties, 0);
      assert.equal(fallbacks, 0);
      assert.equal(engine.payloads.length, 1);
      assert.equal(streamUnstableNow("magpie/m1"), false);
    } finally {
      controller.abort();
      clearTurnCapWitness();
      clearStreamUnstable();
      await engine.close();
      await server.close();
    }
  });
}

for (const body of [
  { error: { type: "invalid_request_error", message: "Upstream service temporarily unavailable" } },
  { error: { type: "server_error", message: "Upstream temporarily unavailable" }, request: { note: "invalid parameter: safety" } },
]) {
  test(`5xx 临时故障：通用错误类型或回显字段不阻止引擎级联 ${JSON.stringify(body)}`, async () => {
    const first = await fakeEngine(() => ({ status: 503, body }));
    const second = await fakeEngine(() => ({ status: 200, body: OK }));
    const { service } = makeService({
      magpieBase: first.url, agent2apiBase: second.url,
      candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
    });
    const server = await hub(service);
    try {
      const response = await post(server.url, CONVERSATION);
      assert.equal(response.status, 200, response.text);
      assert.deepEqual(JSON.parse(response.text), OK);
      assert.equal(first.payloads.length, 1);
      assert.equal(second.payloads.length, 1);
    } finally {
      await server.close();
      await first.close();
      await second.close();
    }
  });
}

for (const mode of ["http", "head", "buffered"] as const) {
  for (const error of [
    { code: "content_policy_violation", message: "Request rejected by content policy" },
    { code: "invalid_parameter", message: "Invalid parameter: tools" },
  ]) {
    test(`永久拒绝 ${mode} ${error.code}：保留原因，不换号、不级联、不换模型`, async () => {
      clearTurnCapWitness();
      clearStreamUnstable();
      clearRotationState();
      if (mode !== "http") witnessTurnCap("magpie/m1");
      if (mode === "buffered") markStreamUnstable("magpie/m1");
      const engine = await fakeEngine(() => ({
        status: mode === "http" ? 502 : 200,
        contentType: mode === "http" ? "application/json" : "text/event-stream",
        body: mode === "http" ? { error } : { __chunks: [
          ...(mode === "buffered" ? ['data: {"choices":[{"delta":{"content":"discard me"}}]}\n\n'] : []),
          'event: error\ndata: {"error":', `${JSON.stringify(error)}}\n\n`,
        ] },
      }));
      const { service, calls } = makeService({
        magpieBase: engine.url, agent2apiBase: engine.url,
        candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
      });
      let lookups = 0;
      service.modelFallbackCandidates = async () => {
        lookups++;
        return [{ engine: "magpie", model: "gpt-must-not-replay", reason: "recent-success" }];
      };
      const server = await hub(service);
      try {
        const response = await post(server.url, { ...CONVERSATION, stream: mode !== "http" });
        assert.equal(response.status, mode === "http" ? 502 : mode === "buffered" ? 200 : 400, response.text);
        const text = mode === "buffered" ? response.text.replace(/^:.*\n\n/gm, "").replace(/^data: /, "").trim() : response.text;
        assert.deepEqual(JSON.parse(text), { error });
        assert.equal(engine.payloads.length, 1);
        assert.equal(lookups, 0);
        assert.equal(calls.length, 1);
        assert.notEqual(calls[0]?.status, 200);
        assert.doesNotMatch(response.text, /discard me/);
      } finally {
        clearTurnCapWitness();
        clearStreamUnstable();
        clearRotationState();
        await server.close();
        await engine.close();
      }
    });
  }
}

test("当前成功请求可超过 150 秒：重试窗口不产生单次硬超时", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const deadlines: number[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    deadlines.push(ms);
    return timeout(ms === 150_000 ? 1 : ms);
  });
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
    deadlines.push(ms);
    return schedule(callback, ms === 150_000 ? 1 : ms, ...args);
  }) as typeof setTimeout);
  const engine = await fakeEngine(() => {
    now += 150_001;
    return { status: 200, body: { __chunks: [JSON.stringify(OK)], delayMs: 20 } };
  });
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, CONVERSATION);
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(JSON.parse(response.text), OK);
    assert.equal(engine.payloads.length, 1);
    assert.equal(calls[0]?.status, 200);
    assert.ok(deadlines.includes(15 * 60 * 1000), "保留原单次请求上限");
    assert.ok(!deadlines.includes(150_000), "150 秒只能是下一次派发的门槛");
  } finally {
    t.mock.restoreAll();
    await server.close();
    await engine.close();
  }
});

for (const termination of ["eof", "error-done", "timeout"] as const) {
  test(`SSE ${termination}：残缺答案不能记为成功或候选证据`, { timeout: 5000 }, async (t) => {
    clearTurnCapWitness();
    clearStreamUnstable();
    const prefix = 'data: {"choices":[{"delta":{"content":"partial answer"}}]}\n\n';
    let finishUpstream: (() => void) | undefined;
    if (termination === "timeout") {
      witnessTurnCap("magpie/m1");
      markStreamUnstable("magpie/m1");
      const schedule = globalThis.setTimeout;
      t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
        if (ms !== 300_000) return schedule(callback, ms, ...args);
        return schedule(() => {
          callback(...args);
          // EOF follows the actual deadline handoff, never a competing wall-clock timer.
          setImmediate(() => finishUpstream?.());
        }, 1);
      }) as typeof setTimeout);
    }
    const engine = await fakeEngine(() => ({
      status: 200, contentType: "text/event-stream",
      body: termination === "timeout" ? {
        __chunks: [prefix], delayMs: 1, hang: true,
        onChunk: (response: ServerResponse) => { finishUpstream = () => response.end(); },
      } : prefix + (termination === "error-done" ? 'data: {"error":{"message":"temporary failure"}}\n\ndata: [DONE]\n\n' : ""),
    }));
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
    const server = await hub(service);
    try {
      const response = await post(server.url, { model: "m1", stream: true });
      assert.equal(response.status, 200);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.status, 502);
      assert.equal(engine.payloads.length, 1, "无会话标识不做账号轮换");
      if (termination === "timeout") {
        assert.match(response.text, /partial answer/);
        assert.doesNotMatch(response.text, /stream exceeded 300s/);
        assert.equal(streamUnstableNow("magpie/m1"), true);
      }
    } finally {
      t.mock.restoreAll();
      clearTurnCapWitness();
      clearStreamUnstable();
      await server.close();
      await engine.close();
    }
  });
}

test("带命名空间模型：故障惩罚与后续候选筛选使用同一裸模型键", async () => {
  const primary = await fakeEngine(() => ({ status: 503, body: { error: { message: "unavailable" } } }));
  const backup = await fakeEngine(() => ({ status: 200, body: OK }));
  const { service } = makeService({
    magpieBase: primary.url, agent2apiBase: backup.url,
    candidates: [{ engine: "magpie", model: "zcode/GLM-5.3" }, { engine: "agent2api", model: "glm-5.3" }],
  });
  const penalties = new Set<string>();
  const checked: string[] = [];
  service.noteEngineFailure = (key, engine) => { penalties.add(`${key}|${engine}`); };
  service.enginePenalized = (key, engine) => {
    checked.push(key);
    return penalties.has(`${key}|${engine}`);
  };
  const server = await hub(service);
  try {
    for (let index = 0; index < 2; index++) {
      const response = await post(server.url, { model: "glm-5.3", messages: [{ role: "user", content: `request ${index}` }] });
      assert.equal(response.status, 200, response.text);
    }
    assert.deepEqual([...penalties], ["glm53|magpie"]);
    assert.ok(checked.every((key) => key === "glm53"));
    assert.equal(primary.payloads.length, 1, "后续新会话跳过刚失败的命名空间模型");
    assert.equal(backup.payloads.length, 2);
  } finally {
    await server.close();
    await primary.close();
    await backup.close();
  }
});

for (const stage of ["primary", "same-model", "alternative"] as const) {
  test(`跨模型回退：${stage} 成功时在正确阶段停止`, async () => {
    const visits: string[] = [];
    const primary = await fakeEngine((_session, _index, payload) => {
      visits.push(`magpie/${payload?.model}`);
      return { status: stage === "primary" ? 200 : 503, body: stage === "primary" ? OK : { error: { message: "unavailable" } } };
    });
    const backup = await fakeEngine((_session, _index, payload) => {
      visits.push(`agent2api/${payload?.model}`);
      return { status: stage === "same-model" || payload?.model === "gpt-backup" ? 200 : 503, body: OK };
    });
    const { service, calls } = makeService({
      magpieBase: primary.url, agent2apiBase: backup.url,
      candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
      tokens: { "test-token": `fallback-stage-${stage}` },
    });
    let lookups = 0;
    service.modelFallbackCandidates = async () => {
      lookups++;
      assert.deepEqual(visits, ["magpie/m1", "agent2api/m1"]);
      return [{ engine: "agent2api", model: "gpt-backup", reason: "recent-success" }];
    };
    const server = await hub(service);
    try {
      const response = await post(server.url, CONVERSATION);
      assert.equal(response.status, 200, response.text);
      assert.equal(lookups, stage === "alternative" ? 1 : 0);
      assert.deepEqual(visits, stage === "primary" ? ["magpie/m1"] : stage === "same-model"
        ? ["magpie/m1", "agent2api/m1"] : ["magpie/m1", "agent2api/m1", "agent2api/gpt-backup"]);
      assert.equal(response.headers.get("x-platform-model-fallback"), stage === "alternative" ? "true" : null);
      if (stage === "alternative") {
        assert.equal(response.headers.get("x-platform-requested-model"), "m1");
        assert.equal(decodeURIComponent(response.headers.get("x-platform-resolved-model") ?? ""), "agent2api/gpt-backup");
        assert.equal(response.headers.get("x-platform-fallback-reason"), "recent-success");
        assert.match(response.headers.get("access-control-expose-headers") ?? "", /x-platform-resolved-model/);
      }
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.model, stage === "alternative" ? "gpt-backup" : "m1");
    } finally {
      await server.close();
      await primary.close();
      await backup.close();
    }
  });
}

for (const endpoint of ["/v1/chat/completions", "/v1/responses"]) {
  test(`跨模型 ${endpoint}：完整重放历史、工具与原生参数，不继承备用模型裁剪见证`, async () => {
    clearTurnCapWitness();
    const fallbackModel = "gpt-context-backup";
    witnessTurnCap(`magpie/${fallbackModel}`);
    const engine = await fakeEngine((_session, _index, payload) => ({
      status: payload?.model === fallbackModel ? 200 : 503,
      body: payload?.model === fallbackModel ? OK : { error: { message: "unavailable" } },
    }));
    const { service, calls } = makeService({
      magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }],
      modelFallbacks: [{ engine: "magpie", model: fallbackModel, reason: "expiring-credits" }],
    });
    const messages: Array<Record<string, unknown>> = [{ role: "system", content: "preserve all requirements" }];
    for (let i = 0; i < 30; i++) messages.push({ role: "user", content: `requirement ${i}` }, { role: "assistant", content: `answer ${i}` });
    const isResponses = endpoint === "/v1/responses";
    const body = {
      model: "m1", stream: false,
      ...(isResponses ? { input: messages, instructions: "complete every step" } : { messages }),
      tools: [isResponses ? { type: "function", name: "read_file", parameters: { type: "object" } }
        : { type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
      tool_choice: "auto", parallel_tool_calls: false, metadata: { task: "preserve" },
    };
    const server = await hub(service);
    try {
      const response = await post(server.url, body, endpoint);
      assert.equal(response.status, 200, response.text);
      assert.equal(engine.payloads.length, 2);
      assert.deepEqual(engine.payloads[0], body);
      assert.deepEqual(engine.payloads[1], { ...body, model: fallbackModel });
      assert.equal(response.headers.get("x-platform-fallback-reason"), "expiring-credits");
      assert.equal(calls[0]?.model, fallbackModel);
    } finally {
      clearTurnCapWitness();
      await server.close();
      await engine.close();
    }
  });
}

for (const [status, message, allowed] of [
  [400, "invalid request", false], [401, "invalid api key", true], [403, "permission denied", false],
  [404, "route not found", false], [404, "model_not_found", true], [429, "too many requests", true],
  [404, 'magpie knows no model "m1"; did you mean auto/glm-5.3?', true],
  [400, 'magpie knows no model "m1"', false], [404, 'magpie knows no endpoint "/v1/chat/completions"', false],
  [403, "insufficient balance", true],
] as const) {
  test(`跨模型错误分类：HTTP ${status} ${message}`, async () => {
    const failure = { error: { message } };
    const engine = await fakeEngine((_session, _index, payload) => ({
      status: payload?.model === "gpt-classification-backup" ? 200 : status,
      body: payload?.model === "gpt-classification-backup" ? OK : failure,
    }));
    const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
    let lookups = 0;
    service.modelFallbackCandidates = async () => {
      lookups++;
      return [{ engine: "magpie", model: "gpt-classification-backup", reason: "recent-success" }];
    };
    const server = await hub(service);
    try {
      const response = await post(server.url, CONVERSATION);
      assert.equal(response.status, allowed ? 200 : status, response.text);
      assert.equal(lookups, allowed ? 1 : 0);
      if (!allowed) {
        assert.equal(engine.payloads.length, 1);
        assert.deepEqual(JSON.parse(response.text), failure);
      }
    } finally {
      clearRotationState();
      await server.close();
      await engine.close();
    }
  });
}

for (const backupStatus of [400, 503]) {
  test(`备用模型 HTTP ${backupStatus}：保留最后原始错误，非法请求不继续换模型`, async () => {
    const engine = await fakeEngine((_session, _index, payload) => ({
      status: payload?.model === "m1" ? 503 : backupStatus,
      body: { error: { message: `failure:${payload?.model}` } },
    }));
    const { service, calls } = makeService({
      magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }],
      modelFallbacks: [
        { engine: "magpie", model: "gpt-backup-one", reason: "recent-success" },
        { engine: "magpie", model: "gpt-backup-two", reason: "recent-success" },
      ],
    });
    const server = await hub(service);
    try {
      const response = await post(server.url, CONVERSATION);
      const lastModel = backupStatus === 400 ? "gpt-backup-one" : "gpt-backup-two";
      assert.equal(response.status, backupStatus, response.text);
      assert.deepEqual(JSON.parse(response.text), { error: { message: `failure:${lastModel}` } });
      assert.equal(engine.payloads.length, backupStatus === 400 ? 2 : 3);
      assert.equal(calls[0]?.model, lastModel);
      assert.equal(response.headers.get("x-platform-model-fallback"), null);
    } finally {
      await server.close();
      await engine.close();
    }
  });
}

for (const route of [
  { requested: "m1", engine: "agent2api" as const, model: "configured-target", ruleId: "rule-1" },
  { requested: "pool/m1", engine: "agent2api" as const, model: "m1", ruleId: null },
  { requested: "magpie/m1", engine: "magpie" as const, model: "m1", ruleId: null },
]) {
  for (const status of [200, 503]) {
    test(`显式路由 ${route.requested} HTTP ${status}：不查目录、不级联、保留目标模型`, async () => {
      const magpie = await fakeEngine(() => ({ status, body: OK }));
      const pool = await fakeEngine(() => ({ status, body: OK }));
      const { service } = makeService({
        magpieBase: magpie.url,
        agent2apiBase: pool.url,
        candidates: [{ engine: "magpie", model: "catalog-target" }, { engine: "agent2api", model: "catalog-target" }],
        route,
        cascadeMode: "balance",
      });
      service.engineCandidates = async () => { throw new Error("显式路由不应该查询跨引擎目录"); };
      const server = await hub(service);
      try {
        const response = await post(server.url, { model: route.requested, messages: [{ role: "user", content: "explicit routing" }] });
        assert.equal(response.status, status, response.text);
        const chosen = route.engine === "magpie" ? magpie : pool;
        const peer = route.engine === "magpie" ? pool : magpie;
        assert.equal(chosen.payloads.length, 1);
        assert.equal(chosen.payloads[0]?.model, route.model);
        assert.equal(peer.payloads.length, 0, "显式指定的引擎故障也不能偷偷改走另一个");
      } finally {
        await server.close();
        await magpie.close();
        await pool.close();
      }
    });
  }
}

test("pool/ 显式前缀：prepareModel 拿到去前缀后的真实模型，且先于引擎请求完成", async () => {
  const order: string[] = [];
  const prepared: string[] = [];
  let prepareDone = false;
  let engineSawPrepared = false;
  const magpie = await fakeEngine(() => ({ status: 200, body: OK }));
  const pool = await fakeEngine((_sid, _i, payload) => {
    engineSawPrepared = prepareDone;
    order.push(`engine:${String(payload?.model ?? "")}`);
    return { status: 200, body: OK };
  });
  const { service } = makeService({
    magpieBase: magpie.url,
    agent2apiBase: pool.url,
    candidates: [],
    route: { engine: "agent2api", model: "m1", ruleId: null },
    prepareModel: async (model) => {
      order.push(`prepare:start:${model}`);
      await new Promise((resolve) => setTimeout(resolve, 40));
      prepared.push(model);
      prepareDone = true;
      order.push(`prepare:done:${model}`);
      return false;
    },
  });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "pool/m1",
      messages: [{ role: "user", content: "pool prefix prepare ordering" }],
      stream: false,
    });
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(prepared, ["m1"], "prepareModel 只能看到去 pool/ 后的真实候选模型");
    assert.equal(pool.payloads.length, 1);
    assert.equal(pool.payloads[0]?.model, "m1");
    assert.equal(magpie.payloads.length, 0, "显式 pool/ 不能改走 magpie");
    assert.equal(engineSawPrepared, true, "引擎收到 HTTP 时 prepareModel 必须已经完成");
    assert.deepEqual(order, ["prepare:start:m1", "prepare:done:m1", "engine:m1"]);
  } finally {
    await server.close();
    await magpie.close();
    await pool.close();
  }
});

for (const status of [200, 429, 503] as const) {
  test(`手动优先真实策略 HTTP ${status}：覆盖会话与临期排序，失败保留引擎回退`, async () => {
    const order: string[] = [];
    const chosenAccounts: string[] = [];
    const profiles = new Map<string, Record<string, unknown> | null>();
    let expiring = false;
    const accounts = [
      { id: "expiry-account", provider: "p1", displayName: "expiry", enabled: true },
      { id: "manual-account", provider: "p2", displayName: "manual", enabled: true },
    ];
    const adapter = {
      accountRecords: async () => accounts,
      usageResults: async () => expiring ? [{
        id: "expiry-account", at: Date.now(),
        usage: { credits: [{ remain: 5, expireAt: Date.now() + 86_400_000 }] },
      }] : [],
      models: async () => [{ id: "m1" }],
      routingQueue: async () => ({
        ordered: accounts.map((account) => ({ ...account, state: "usable" })),
        blocked: [],
      }),
      saveRoutingProfile: async (model: string, profile: Record<string, unknown> | null) => {
        profiles.set(model, profile);
      },
    } as unknown as Agent2ApiAdapter;
    const policy = new RoutingPolicy(adapter, () => {}, {
      enabled: true, expiryDays: 3, intervalMs: 30_000,
      spreadStrategy: "rotate", spreadSticky: "session", trackedModels: () => ["m1"],
    });
    const magpie = await fakeEngine(() => {
      order.push("magpie");
      return { status: 200, body: OK };
    });
    const pool = await fakeEngine((_session, _index, payload) => {
      order.push("agent2api");
      const profile = profiles.get(String(payload?.model ?? ""));
      const providers = profile?.providers as string[] | undefined;
      const accountOrder = profile?.accountOrder as Record<string, string[]> | undefined;
      const firstProvider = providers?.[0];
      const accountId = firstProvider ? accountOrder?.[firstProvider]?.[0] ?? "" : "";
      chosenAccounts.push(accountId);
      return status === 200
        ? { status, body: { ...OK, accountId } }
        : { status, body: { error: { message: "upstream temporarily unavailable" } } };
    });
    const { service, calls } = makeService({
      magpieBase: magpie.url, agent2apiBase: pool.url,
      candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
      cascadeMode: "balance",
    });
    Object.assign(service, { routingPolicy: policy });
    const server = await hub(service);
    try {
      const body = { model: "m1", messages: [{ role: "user", content: `manual affinity ${status}` }], stream: false };
      assert.equal((await post(server.url, body)).status, 200);
      assert.deepEqual(order, ["magpie"], "自动策略先建立 Magpie 会话粘性");

      expiring = true;
      const snapshot = await policy.setPreferredAccount("manual-account");
      assert.equal(snapshot.mode, "manual");
      assert.equal(snapshot.models[0]?.preferredAccountId, "manual-account");
      assert.deepEqual(profiles.get("m1")?.providers, ["p2", "p1"]);
      assert.equal(profiles.get("m1")?.sticky, "off", "账号会话粘性也不得抢过手动优先");
      order.length = 0;
      const response = await post(server.url, body);
      assert.equal(response.status, 200, response.text);
      assert.equal(order[0], "agent2api", "实际请求必须越过已有 Magpie 会话粘性");
      assert.ok(chosenAccounts.length > 0);
      assert.ok(chosenAccounts.every((id) => id === "manual-account"), "引擎接到请求前已保存手动账号排序，临期账号不能抢先");
      assert.equal(calls.at(-1)?.engine, status === 200 ? "agent2api" : "magpie");
      if (status === 200) {
        assert.equal(JSON.parse(response.text).accountId, "manual-account");
        const cleared = await policy.setPreferredAccount(null);
        assert.equal(cleared.preferredAccountId, null);
        assert.equal(cleared.mode, "expiry");
        assert.deepEqual(profiles.get("m1")?.providers, ["p1", "p2"], "取消后恢复临期优先");
        assert.equal((await post(server.url, body)).status, 200);
        assert.equal(chosenAccounts.at(-1), "expiry-account", "取消优先影响下一次真实请求");
      } else {
        assert.equal(order.at(-1), "magpie", "优先通道失败仍可使用普通引擎");
        assert.equal(magpie.payloads.length, 2);
      }
    } finally {
      policy.stop();
      await server.close();
      await magpie.close();
      await pool.close();
    }
  });
}

test("临期 Agent2API 候选覆盖会话粘性与轮询", async () => {
  const primary = await fakeEngine(() => ({ status: 200, body: OK }));
  const backup = await fakeEngine(() => ({ status: 200, body: OK }));
  let expiring = false;
  const prepared: string[] = [];
  const { service } = makeService({
    magpieBase: primary.url,
    agent2apiBase: backup.url,
    candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
    cascadeMode: "balance",
    prepareModel: (model) => {
      prepared.push(model);
      return expiring;
    },
  });
  const server = await hub(service);
  try {
    const body = { model: "m1", messages: [{ role: "user", content: "expiring candidate affinity" }] };
    assert.equal((await post(server.url, body)).status, 200);
    assert.equal(primary.payloads.length, 1, "没有临期信号时按 balance 把新会话粘到主引擎");
    assert.equal(backup.payloads.length, 0);

    expiring = true;
    assert.equal((await post(server.url, body)).status, 200);
    assert.equal(backup.payloads.length, 1, "临期候选必须压过已有会话粘性");
    assert.equal(primary.payloads.length, 1, "粘着的引擎不该再收到这一轮");
    assert.ok(prepared.length >= 2);
    assert.ok(prepared.every((model) => model === "m1"), `prepareModel 应收到裸候选模型，实得 [${prepared.join(",")}]`);

    expiring = false;
    assert.equal((await post(server.url, body)).status, 200);
    assert.equal(backup.payloads.length, 2, "临期候选成功后接管会话，下一轮保持同一引擎");
    assert.equal(primary.payloads.length, 1);
  } finally {
    await server.close();
    await primary.close();
    await backup.close();
  }
});

for (const status of [429, 503] as const) {
  test(`临期候选 HTTP ${status}：普通 Magpie 回退仍然成功`, async () => {
    const order: string[] = [];
    const magpie = await fakeEngine(() => {
      order.push("magpie");
      return { status: 200, body: OK };
    });
    const pool = await fakeEngine(() => {
      order.push("agent2api");
      return { status, body: { error: { message: "upstream temporarily unavailable" } } };
    });
    const { service, calls } = makeService({
      magpieBase: magpie.url,
      agent2apiBase: pool.url,
      candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
      cascadeMode: "balance",
      prepareModel: () => true,
    });
    const server = await hub(service);
    try {
      const response = await post(server.url, {
        model: "m1",
        messages: [{ role: "user", content: `expiry fallback ${status}` }],
        stream: false,
      });
      assert.equal(response.status, 200, response.text);
      assert.ok(pool.payloads.length >= 1, "临期候选应先被尝试");
      assert.equal(magpie.payloads.length, 1, "回退的普通 Magpie 命中一次并成功");
      assert.equal(order[0], "agent2api", "临期候选排在最前");
      assert.equal(order.at(-1), "magpie");
      assert.equal(calls.at(-1)?.engine, "magpie");
      assert.equal(calls.at(-1)?.status, 200);
    } finally {
      await server.close();
      await magpie.close();
      await pool.close();
    }
  });
}

test("显式 magpie 前缀与媒体请求不进入 Agent2API 临期策略", async () => {
  const magpie = await fakeEngine(() => ({ status: 200, body: OK }));
  const pool = await fakeEngine(() => ({ status: 200, body: OK }));
  const prepared: string[] = [];
  const { service } = makeService({
    magpieBase: magpie.url,
    agent2apiBase: pool.url,
    candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
    cascadeMode: "balance",
    route: { engine: "magpie", model: "m1", ruleId: null },
    prepareModel: (model) => {
      prepared.push(model);
      return true;
    },
  });
  const server = await hub(service);
  try {
    const explicit = await post(server.url, {
      model: "magpie/m1",
      messages: [{ role: "user", content: "explicit magpie prefix" }],
    });
    assert.equal(explicit.status, 200, explicit.text);
    assert.equal(magpie.payloads.length, 1);
    assert.equal(magpie.payloads[0]?.model, "m1");
    assert.equal(pool.payloads.length, 0, "显式 magpie 前缀必须保持权威");

    const media = await post(server.url, { model: "m1", prompt: "draw a cat" }, "/v1/images/generations");
    assert.equal(media.status, 200, media.text);
    assert.equal(magpie.payloads.length, 2, "媒体请求仍优先 Magpie");
    assert.equal(pool.payloads.length, 0);
    assert.deepEqual(prepared, [], "显式 magpie 前缀和媒体请求都不能触发 Agent2API 策略");
  } finally {
    await server.close();
    await magpie.close();
    await pool.close();
  }
});

for (const [endpoint, field] of [["/v1/chat/completions", "messages"], ["/v1/responses", "input"]] as const) {
  for (const prefix of [
    [],
    [{ role: "system", content: "session affinity" }],
    [{ role: "system", content: "session affinity" }, { role: "developer", content: "follow project instructions" }],
  ]) {
    test(`balance ${field}、${prefix.length} 个前置指令：新会话分摊、后续轮次保持同一引擎`, async () => {
      const primary = await fakeEngine(() => ({ status: 200, body: OK }));
      const backup = await fakeEngine(() => ({ status: 200, body: OK }));
      const { service } = makeService({
        magpieBase: primary.url,
        agent2apiBase: backup.url,
        candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
        cascadeMode: "balance",
      });
      const server = await hub(service);
      try {
        const opening = [...prefix, { role: "user", content: "task A" }];
        const send = (messages: typeof opening) => post(server.url, { model: "m1", [field]: messages }, endpoint);
        assert.equal((await send(opening)).status, 200);
        assert.equal((await send([...opening, { role: "assistant", content: "working" }, { role: "user", content: "continue" }])).status, 200);
        assert.equal((await send([...prefix, { role: "user", content: "task B" }])).status, 200);
        assert.equal((await send(opening)).status, 200);
        assert.equal(primary.payloads.length, 3, "同一会话的三个请求保持在主引擎");
        assert.equal(backup.payloads.length, 1, "新会话轮到另一个引擎");
        assert.equal((await send([...prefix, { role: "user", content: "task C" }])).status, 200);
        assert.equal(primary.payloads.length, 4, "已有会话不能消耗新会话的轮询游标");
        assert.equal(primary.sessionIds[0], primary.sessionIds[1]);
        assert.notEqual(primary.sessionIds[0], "", "responses input 也应派生会话标识");
      } finally {
        await server.close();
        await primary.close();
        await backup.close();
      }
    });
  }
}

async function waitForLoads(service: PlatformService, magpie: number, agent2api: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while ((gatewayEngineLoad(service, "magpie") !== magpie || gatewayEngineLoad(service, "agent2api") !== agent2api) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(gatewayEngineLoad(service, "magpie"), magpie, "Magpie 在途计数");
  assert.equal(gatewayEngineLoad(service, "agent2api"), agent2api, "Agent2API 在途计数");
}

for (const enabled of [true, false]) {
  test(`新会话择闲 ${enabled ? "启用" : "关闭"}：长流保持占用，老会话不迁移，断开归零`, async () => {
    clearTurnCapWitness();
    const previous = process.env.GATEWAY_LOAD_AWARE;
    process.env.GATEWAY_LOAD_AWARE = enabled ? "1" : "0";
    const primary = await fakeEngine((_session, _index, payload) => payload?.stream
      ? { status: 200, contentType: "text/event-stream", body: { __chunks: ['data: {"choices":[{"delta":{"content":"pending"}}]}\n\n'], hang: true } }
      : { status: 200, body: OK });
    const backup = await fakeEngine(() => ({ status: 200, body: OK }));
    const { service } = makeService({
      magpieBase: primary.url, agent2apiBase: backup.url,
      candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }], cascadeMode: "balance",
    });
    const server = await hub(service);
    const controller = new AbortController();
    try {
      const response = await fetch(`${server.url}/v1/chat/completions`, {
        method: "POST", signal: controller.signal,
        headers: { authorization: "Bearer test-token", "content-type": "application/json", "x-session-id": "held-load" },
        body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "x".repeat(110_000) }] }),
      });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      assert.equal((await reader.read()).done, false);
      await waitForLoads(service, 1, 0);
      for (const session of ["new-load-1", "new-load-2"]) {
        assert.equal((await post(server.url, { model: "m1" }, undefined, { "x-session-id": session })).status, 200);
      }
      assert.equal(backup.payloads.length, enabled ? 2 : 1, "启用时新会话跳过忙引擎，关闭时严格轮询");
      assert.equal((await post(server.url, { model: "m1" }, undefined, { "x-session-id": "held-load" })).status, 200);
      assert.equal(primary.payloads.length, enabled ? 2 : 3, "同一会话继续走原引擎，不因负载迁移");
      await waitForLoads(service, 1, 0);
      controller.abort();
      await reader.cancel().catch(() => {});
      await waitForLoads(service, 0, 0);
    } finally {
      controller.abort();
      if (previous === undefined) delete process.env.GATEWAY_LOAD_AWARE;
      else process.env.GATEWAY_LOAD_AWARE = previous;
      await server.close();
      await primary.close();
      await backup.close();
    }
  });
}

test("精确负载：失败引擎不再占用，备用长流断开后归零", async () => {
  clearTurnCapWitness();
  const primary = await fakeEngine(() => ({ status: 400, body: TURN_LIMIT }));
  const backup = await fakeEngine(() => ({
    status: 200, contentType: "text/event-stream",
    body: { __chunks: ['data: {"choices":[{"delta":{"content":"fallback pending"}}]}\n\n'], hang: true },
  }));
  const { service } = makeService({
    magpieBase: primary.url, agent2apiBase: backup.url,
    candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
  });
  const server = await hub(service);
  const controller = new AbortController();
  try {
    const response = await fetch(`${server.url}/v1/chat/completions`, {
      method: "POST", signal: controller.signal,
      headers: { authorization: "Bearer test-token", "content-type": "application/json", "x-session-id": "held-fallback-load" },
      body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "x".repeat(110_000) }] }),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.equal((await reader.read()).done, false);
    assert.ok(primary.payloads.length > 0);
    assert.equal(backup.payloads.length, 1);
    await waitForLoads(service, 0, 1);
    controller.abort();
    await reader.cancel().catch(() => {});
    await waitForLoads(service, 0, 0);
  } finally {
    controller.abort();
    await server.close();
    await primary.close();
    await backup.close();
  }
});

test("精确负载：转发过程中抛异常仍归零", async () => {
  const { service } = makeService({
    magpieBase: "http://127.0.0.1:1", candidates: [{ engine: "agent2api", model: "m1" }],
  });
  let registered = false;
  Object.defineProperty(service.adapters.agent2api, "gatewayBase", { get() {
    registered = gatewayEngineLoad(service, "agent2api") === 1;
    throw new Error("local fixture forwarding failed");
  } });
  const server = await hub(service);
  try {
    assert.equal((await post(server.url, { model: "m1" })).status, 500);
    assert.equal(registered, true);
    await waitForLoads(service, 0, 0);
  } finally {
    await server.close();
  }
});

test("balance 并发：同一会话的首批请求只分配一次引擎", async () => {
  const primary = await fakeEngine(() => ({ status: 200, body: OK }));
  const backup = await fakeEngine(() => ({ status: 200, body: OK }));
  const { service } = makeService({
    magpieBase: primary.url,
    agent2apiBase: backup.url,
    candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
    cascadeMode: "balance",
  });
  const server = await hub(service);
  try {
    const body = { model: "m1", messages: [{ role: "user", content: "concurrent opening" }] };
    const responses = await Promise.all(Array.from({ length: 8 }, () => post(server.url, body)));
    assert.ok(responses.every((response) => response.status === 200));
    assert.equal(primary.payloads.length, 8);
    assert.equal(backup.payloads.length, 0);
    assert.equal((await post(server.url, { model: "m1", messages: [{ role: "user", content: "another opening" }] })).status, 200);
    assert.equal(backup.payloads.length, 1);
  } finally {
    await server.close();
    await primary.close();
    await backup.close();
  }
});

test("引擎粘性：同名客户端会话按平台令牌隔离，显式会话标识优先", async () => {
  const primary = await fakeEngine(() => ({ status: 200, body: OK }));
  const backup = await fakeEngine(() => ({ status: 200, body: OK }));
  const { service } = makeService({
    magpieBase: primary.url,
    agent2apiBase: backup.url,
    candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
    cascadeMode: "balance",
    tokens: { "test-token": "client-1", "other-token": "client-2" },
  });
  const server = await hub(service);
  try {
    for (const token of ["test-token", "other-token", "test-token", "other-token"]) {
      const response = await post(server.url, { model: "m1", messages: [{ role: "user", content: `changed ${token}` }] }, undefined, {
        authorization: `Bearer ${token}`, "x-session-id": "shared-client-session",
      });
      assert.equal(response.status, 200, response.text);
    }
    assert.equal(primary.payloads.length, 2);
    assert.equal(backup.payloads.length, 2);
    assert.ok(primary.sessionIds.every((id) => id === "shared-client-session"));
    assert.ok(backup.sessionIds.every((id) => id === "shared-client-session"));
  } finally {
    await server.close();
    await primary.close();
    await backup.close();
  }
});

test("引擎粘性：熔断或目录移除能迁移，恢复后不让会话来回跳", async () => {
  const primary = await fakeEngine(() => ({ status: 200, body: OK }));
  const backup = await fakeEngine(() => ({ status: 200, body: OK }));
  const candidates: EngineCandidate[] = [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }];
  const { service } = makeService({ magpieBase: primary.url, agent2apiBase: backup.url, candidates, cascadeMode: "balance" });
  let penalized = false;
  service.enginePenalized = (_key, engine) => engine === "magpie" && penalized;
  const server = await hub(service);
  try {
    const body = { model: "m1", messages: [{ role: "user", content: "health-aware session" }] };
    assert.equal((await post(server.url, body)).status, 200);
    penalized = true;
    assert.equal((await post(server.url, body)).status, 200);
    penalized = false;
    assert.equal((await post(server.url, body)).status, 200);
    assert.equal(primary.payloads.length, 1);
    assert.equal(backup.payloads.length, 2, "主引擎恢复不应打断已经迁移的会话");
    candidates.pop();
    assert.equal((await post(server.url, body)).status, 200);
    candidates.push({ engine: "agent2api", model: "m1" });
    assert.equal((await post(server.url, body)).status, 200);
    assert.equal(primary.payloads.length, 3, "目录只剩一个候选时，也应记住实际成功的引擎");
    assert.equal(backup.payloads.length, 2);
  } finally {
    await server.close();
    await primary.close();
    await backup.close();
  }
});

for (const stream of [false, true]) {
  test(`级联后保持备用引擎：${stream ? "缓冲流式" : "账号轮次上限"}成功会更新会话绑定`, async () => {
    clearTurnCapWitness();
    if (stream) witnessTurnCap("agent2api/m1");
    const primary = await fakeEngine(() => ({ status: stream ? 503 : 400, body: stream ? { error: { message: "unavailable" } } : TURN_LIMIT }));
    const backup = await fakeEngine(() => stream
      ? { status: 200, body: 'data: {"choices":[{"delta":{"content":"complete"}}]}\n\ndata: [DONE]\n\n', contentType: "text/event-stream" }
      : { status: 200, body: OK });
    const { service } = makeService({
      magpieBase: primary.url, agent2apiBase: backup.url,
      candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
    });
    const server = await hub(service);
    try {
      const body = { model: "m1", messages: [{ role: "user", content: `pin after failover ${stream}` }], stream };
      const first = await post(server.url, body);
      assert.equal(first.status, 200, first.text);
      const failedAttempts = primary.payloads.length;
      assert.ok(failedAttempts > 0);
      const second = await post(server.url, body);
      assert.equal(second.status, 200, second.text);
      assert.equal(primary.payloads.length, failedAttempts, "下一轮不应重新撞已经耗尽的引擎");
      assert.equal(backup.payloads.length, 2);
      if (stream) assert.match(second.text, /complete/);
    } finally {
      clearTurnCapWitness();
      await server.close();
      await primary.close();
      await backup.close();
    }
  });
}

for (const backupStatus of [200, 400, 503]) {
  test(`已提交SSE后级联：备用 HTTP ${backupStatus} ${backupStatus === 200 ? "完整发送并记住成功引擎" : "只发送规范错误帧"}`, async () => {
    clearTurnCapWitness();
    witnessTurnCap("magpie/m1");
    // 整段缓冲只在「最近出过故障」时启用；这些用例验证的正是故障后的可靠路径
    markStreamUnstable("magpie/m1");
    const primary = await fakeEngine(() => ({
      status: 200,
      body: 'data: {"choices":[{"delta":{"content":"discard partial answer"}}]}\n\ndata: {"error":{"message":"Upstream service temporarily unavailable"}}\n\n',
      contentType: "text/event-stream",
    }));
    const complete = 'data: {"choices":[{"delta":{"content":"backup complete answer"}}]}\n\ndata: [DONE]\n\n';
    const backup = await fakeEngine(() => ({
      status: backupStatus,
      body: backupStatus === 200 ? complete : { error: { message: "backup refused" } },
      contentType: backupStatus === 200 ? "text/event-stream" : "application/json",
    }));
    const { service, calls } = makeService({
      magpieBase: primary.url, agent2apiBase: backup.url,
      candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }],
    });
    const server = await hub(service);
    try {
      const messages = [{ role: "user", content: `postcommit cascade ${backupStatus}` }];
      const body = { model: "m1", messages, stream: true };
      const response = await post(server.url, body);
      assert.equal(response.status, 200, "心跳已提交的HTTP状态不能重写");
      assert.doesNotMatch(response.text, /discard partial answer/);
      assert.equal(primary.payloads.length, 1);
      assert.equal(backup.payloads.length, 1);
      assert.deepEqual(backup.payloads[0]?.messages, messages, "即使提交过心跳，备用也要收到完整历史");
      assert.equal(calls.length, 1, "请求只记录最终结果一次");
      if (backupStatus === 200) {
        assert.equal(response.text, complete);
        assert.equal(calls[0]?.status, 200);
        assert.equal(calls[0]?.engine, "agent2api");
        assert.equal((await post(server.url, body)).text, complete);
        assert.equal(primary.payloads.length, 1, "下一轮应保持成功的备用引擎");
        assert.equal(backup.payloads.length, 2);
      } else {
        assert.match(response.text, /^data: .*"code":"upstream_stream_error".*\n\n$/);
        assert.doesNotMatch(response.text, /\[DONE\]/);
        assert.equal(calls[0]?.status, 502, "不能把已提交的200误记为成功");
      }
    } finally {
      clearTurnCapWitness();
      await server.close();
      await primary.close();
      await backup.close();
    }
  });
}

test("引擎粘性空闲过期：旧会话可重新参与平衡", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const primary = await fakeEngine(() => ({ status: 200, body: OK }));
  const backup = await fakeEngine(() => ({ status: 200, body: OK }));
  const { service } = makeService({
    magpieBase: primary.url, agent2apiBase: backup.url,
    candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }], cascadeMode: "balance",
  });
  const server = await hub(service);
  try {
    const body = { model: "m1", messages: [{ role: "user", content: "idle session expiry" }] };
    assert.equal((await post(server.url, body)).status, 200);
    now += 60 * 60_000 + 1;
    assert.equal((await post(server.url, body)).status, 200);
    assert.equal(primary.payloads.length, 1);
    assert.equal(backup.payloads.length, 1);
  } finally {
    await server.close();
    await primary.close();
    await backup.close();
  }
});

test("无会话请求：仍逐请求轮询，不把无关流量绑定在一起", async () => {
  const primary = await fakeEngine(() => ({ status: 200, body: OK }));
  const backup = await fakeEngine(() => ({ status: 200, body: OK }));
  const { service } = makeService({
    magpieBase: primary.url, agent2apiBase: backup.url,
    candidates: [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }], cascadeMode: "balance",
  });
  const server = await hub(service);
  try {
    for (let i = 0; i < 4; i++) assert.equal((await post(server.url, { model: "m1" })).status, 200);
    assert.equal(primary.payloads.length, 2);
    assert.equal(backup.payloads.length, 2);
  } finally {
    await server.close();
    await primary.close();
    await backup.close();
  }
});

test("会话轮次上限：同一模型自动换账号，客户端拿到 200 而不是 400", async () => {
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r") ? { status: 200, body: OK } : { status: 400, body: TURN_LIMIT },
  );
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const first = await post(server.url, CONVERSATION);
    assert.equal(first.status, 200, first.text);
    assert.equal(engine.sessionIds.length, 2, `expected root + one rotation, got ${engine.sessionIds.join(",")}`);
    assert.ok(!engine.sessionIds[0]?.includes("#r"), "first attempt must use the plain session id");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
    assert.equal(calls.at(-1)?.status, 200);

    // 下一回合直接命中上一个可用账号，不再先撞一次上限
    const second = await post(server.url, CONVERSATION);
    assert.equal(second.status, 200);
    assert.equal(engine.sessionIds.length, 3);
    assert.match(engine.sessionIds[2] ?? "", /#r1$/);
  } finally {
    await server.close();
    await engine.close();
  }
});

test("普通 400 原样透传：不轮换、不级联、错误体不被改写", async () => {
  const errorBody = { error: { message: "bad request", code: "invalid_request" } };
  const engine = await fakeEngine(() => ({ status: 400, body: errorBody }));
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, CONVERSATION);
    assert.equal(response.status, 400);
    assert.deepEqual(JSON.parse(response.text), errorBody);
    assert.equal(engine.sessionIds.length, 1, "a plain 4xx must be attempted exactly once");
  } finally {
    await server.close();
    await engine.close();
  }
});

test("账号全跑满：轮换用尽后级联到另一个引擎，客户端仍拿到 200", async () => {
  const magpie = await fakeEngine(() => ({ status: 400, body: TURN_LIMIT }));
  const agent2api = await fakeEngine(() => ({ status: 200, body: OK }));
  const { service } = makeService({
    magpieBase: magpie.url,
    agent2apiBase: agent2api.url,
    candidates: [
      { engine: "magpie", model: "m1" },
      { engine: "agent2api", model: "m1" },
    ],
  });
  const server = await hub(service);
  try {
    const response = await post(server.url, CONVERSATION);
    assert.equal(response.status, 200, response.text);
    // 1 次原始 + 3 次轮换（SESSION_ROTATION_MAX）后用尽，转向对端引擎
    assert.equal(magpie.sessionIds.length, 4);
    assert.equal(agent2api.sessionIds.length, 1);
    assert.ok(!agent2api.sessionIds[0]?.includes("#r"), "对端引擎用原始会话号，粘性从零开始");
  } finally {
    await server.close();
    await magpie.close();
    await agent2api.close();
  }
});

/** 星驰实测规则：请求体里 user 轮数 ≥20 直接 400，与会话号/账号无关。 */
const refusesLongPayload = (_sid: string, _i: number, payload: Record<string, unknown> | null) => {
  const items = (payload?.messages ?? payload?.input ?? []) as Array<Record<string, unknown>>;
  const turns = Array.isArray(items) ? items.filter((item) => item.role === "user").length : 0;
  return turns >= 20 ? { status: 400, body: TURN_LIMIT } : { status: 200, body: OK };
};

function longChat(turns: number, tag: string) {
  const messages: Array<{ role: string; content: string }> = [{ role: "system", content: `you are a coding agent (${tag})` }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: `note ${i}` });
    messages.push({ role: "assistant", content: `ack ${i}` });
  }
  return { model: "m1", messages, stream: false };
}

test("轮次上限按证据预截断：首回合付一次快拒，之后直发 19 轮 + recap", async () => {
  clearTurnCapWitness();
  const engine = await fakeEngine(refusesLongPayload);
  const { service, calls } = makeService({
    magpieBase: engine.url,
    candidates: [{ engine: "magpie", model: "xingchi/gpt-6.1-sol" }],
  });
  const server = await hub(service);
  try {
    const response = await post(server.url, { ...longChat(24, "pretrim"), model: "xingchi/gpt-6.1-sol" });
    assert.equal(response.status, 200, response.text);
    const userTurns = (payload: Record<string, unknown> | null) =>
      ((payload?.messages ?? []) as Array<Record<string, unknown>>).filter((m) => m.role === "user").length;
    assert.equal(engine.payloads.length, 2, `没证据时先付一次必死整包再重放，实发 ${engine.payloads.length} 次`);
    assert.equal(userTurns(engine.payloads[0]), 24, "首发包不砍上下文");
    assert.equal(userTurns(engine.payloads[1]), 19, "重放只留最近 19 轮");
    assert.ok(turnCapWitnessed("magpie/xingchi/gpt-6.1-sol"), "拒绝必须留下证据");
    const kept = (engine.payloads[1]?.messages ?? []) as Array<Record<string, unknown>>;
    assert.equal(kept[0]?.role, "system", "system 前缀不能被裁掉");
    assert.match(String(kept[1]?.content), /Earlier turns, condensed by the gateway/, "被砍的要折叠回来");
    assert.match(String(kept[1]?.content), /note 0/, "开场定义不能凭空消失");
    assert.equal(kept.at(-1)?.content, "ack 23", "最新一轮必须保留");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/, "截断重放起新会话，粘性后缀直接前移");
    assert.equal(calls.at(-1)?.status, 200);

    // 证据生效后的第二回合：预截断直接生效，不再撞一次墙
    const second = await post(server.url, { ...longChat(24, "pretrim"), model: "xingchi/gpt-6.1-sol" });
    assert.equal(second.status, 200);
    assert.equal(engine.payloads.length, 3, "有证据后只发一次");
    assert.equal(userTurns(engine.payloads[2]), 19);
    assert.match(engine.sessionIds[2] ?? "", /#r2$/, "下一回合从 #r2 起步");
  } finally {
    await server.close();
    await engine.close();
  }
});

test("responses 协议无 x-session-id 也能预截断：recap 走 instructions，不靠换账号", async () => {
  clearTurnCapWitness();
  witnessTurnCap("magpie/xingchi/gpt-6.1-sol");
  const engine = await fakeEngine(refusesLongPayload);
  const { service } = makeService({
    magpieBase: engine.url,
    candidates: [{ engine: "magpie", model: "xingchi/gpt-6.1-sol" }],
  });
  const server = await hub(service);
  try {
    const input: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 22; i++) {
      input.push({ role: "user", content: [{ type: "input_text", text: `note ${i}` }] });
      input.push({ role: "assistant", content: [{ type: "output_text", text: `ack ${i}` }] });
    }
    const response = await post(server.url, { model: "xingchi/gpt-6.1-sol", input }, "/v1/responses");
    assert.equal(response.status, 200, response.text);
    assert.equal(engine.payloads.length, 1, "预截断只发一次");
    const kept = (engine.payloads[0]?.input ?? []) as Array<Record<string, unknown>>;
    assert.equal(kept.filter((item) => item.role === "user").length, 19);
    assert.equal(kept.at(-1)?.role, "assistant", "responses 的尾部回合要留住");
    // responses 的 recap 不占 input 条目：它进 instructions，user 计数纹丝不动
    assert.match(String(engine.payloads[0]?.instructions ?? ""), /Earlier turns, condensed by the gateway/);
    assert.match(String(engine.payloads[0]?.instructions ?? ""), /note 0/);
  } finally {
    await server.close();
    await engine.close();
  }
});

test("慢路径 400 只有 message 没有 code：靠文案识别并截断重放", async () => {
  // Magpie 的 chat 包装层会把 code 抹成 null，只留上游原文（2026-11-25 实测）
  const MESSAGE_ONLY = {
    error: {
      code: null,
      message:
        "星驰API: 当前会话已满 20 轮对话，请新开一个会话继续（Codex 输入 /new，其他客户端新建对话）。This conversation has reached 20 turns. Please start a new session to continue.",
      param: null,
      type: "invalid_request_error",
    },
  };
  const engine = await fakeEngine((sessionId, _i, payload) => {
    if (sessionId.includes("#r")) return { status: 200, body: OK };
    const turns = ((payload?.messages ?? []) as Array<Record<string, unknown>>).filter(
      (m) => m.role === "user",
    ).length;
    // 18 条 user 消息已到上游口径，但不到截断口径（19 轮以内没什么可砍）
    return turns >= 18 ? { status: 400, body: MESSAGE_ONLY } : { status: 200, body: OK };
  });
  const { service } = makeService({
    magpieBase: engine.url,
    candidates: [{ engine: "magpie", model: "xingchi/gpt-6.1-sol" }],
  });
  const server = await hub(service);
  try {
    const response = await post(server.url, { ...longChat(18, "slowpath"), model: "xingchi/gpt-6.1-sol" });
    assert.equal(response.status, 200, response.text);
    assert.equal(engine.payloads.length, 2, "原始 + 换账号重放");
    assert.ok(!engine.sessionIds[0]?.includes("#r"), "首次用原始会话号");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
    const kept = (engine.payloads[1]?.messages ?? []) as Array<Record<string, unknown>>;
    assert.equal(kept.filter((m) => m.role === "user").length, 18, "低于截断口径就不硬砍");
    assert.ok(turnCapWitnessed("magpie/xingchi/gpt-6.1-sol"), "只有 message 没 code 也要落证据");
  } finally {
    await server.close();
    await engine.close();
  }
});

test("无轮次上限的家不预截断：24 轮原样直发，上下文不被无故砍", async () => {
  clearTurnCapWitness();
  const engine = await fakeEngine(() => ({ status: 200, body: OK }));
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, longChat(24, "passthrough"));
    assert.equal(response.status, 200, response.text);
    assert.equal(engine.payloads.length, 1);
    const turns = ((engine.payloads[0]?.messages ?? []) as Array<Record<string, unknown>>).filter(
      (m) => m.role === "user",
    ).length;
    assert.equal(turns, 24, "longChat(24) 的 24 条 user 消息必须原样送出");
    assert.ok(!engine.sessionIds[0]?.includes("#r"), `不预截断就不动会话号: got [${engine.sessionIds.join(",")}]`);
  } finally {
    await server.close();
    await engine.close();
  }
});

test("单回合内 120 次工具调用：回合内截断后重放，客户端拿到 200", async () => {
  clearTurnCapWitness();
  // 星驰第二个口径：请求体 assistant 条目 ≥100 直接 400「模型已回复 100 轮」
  const ASSISTANT_CAP = {
    error: {
      code: null,
      message:
        "星驰API: 当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话；其他客户端请新建对话。This conversation has reached 100 model turns. Run /compact to continue with a summarized context, or /new to start a new session.",
    },
  };
  const engine = await fakeEngine((_sid, _i, payload) => {
    const messages = (payload?.messages ?? []) as Array<Record<string, unknown>>;
    const assistants = messages.filter((m) => m.role === "assistant").length;
    return assistants >= 100 ? { status: 400, body: ASSISTANT_CAP } : { status: 200, body: OK };
  });
  const { service } = makeService({
    magpieBase: engine.url,
    candidates: [{ engine: "magpie", model: "xingchi/gpt-6.1-sol" }],
  });
  const server = await hub(service);
  try {
    const messages: Array<{ role: string; content: string }> = [
      { role: "system", content: "you are a coding agent" },
      { role: "user", content: "把仓库重构一遍" },
    ];
    for (let i = 0; i < 120; i++) {
      messages.push({ role: "assistant", content: `调用工具 ${i}` });
      messages.push({ role: "tool", content: `结果 ${i}` });
    }
    const response = await post(server.url, { model: "xingchi/gpt-6.1-sol", messages, stream: false });
    assert.equal(response.status, 200, response.text);
    assert.equal(engine.payloads.length, 2, "原始 + 回合内截断重放");
    const replayed = (engine.payloads[1]?.messages ?? []) as Array<Record<string, unknown>>;
    assert.ok(
      replayed.filter((m) => m.role === "assistant").length <= 95,
      `重放包 assistant 必须 ≤95，实得 ${replayed.filter((m) => m.role === "assistant").length}`,
    );
    assert.ok(replayed.some((m) => m.role === "user"), "重放包必须带 user 消息");
    assert.equal(replayed.at(-1)?.content, "结果 119", "最新内容不能丢");
  } finally {
    await server.close();
    await engine.close();
  }
});

test("账号余额 403：换下一个账号重试，客户端拿到 200", async () => {
  const BALANCE = { error: { message: "星驰API: Insufficient account balance" } };
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r") ? { status: 200, body: OK } : { status: 403, body: BALANCE },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    // Own opening messages: the rotation index is keyed by derived session key,
    // so sharing CONVERSATION with earlier tests would start already rotated.
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (balance case)" },
        { role: "user", content: "继续写测试" },
      ],
      stream: false,
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(engine.sessionIds.length, 2, "余额 403 要换账号而不是直接死");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
  } finally {
    await server.close();
    await engine.close();
  }
});

test("普通 403 不换账号：没有余额文案就原样透传", async () => {
  const denied = { error: { message: "forbidden", code: "permission_denied" } };
  const engine = await fakeEngine(() => ({ status: 403, body: denied }));
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (plain 403 case)" },
        { role: "user", content: "继续写测试" },
      ],
      stream: false,
    });
    assert.equal(response.status, 403);
    assert.deepEqual(JSON.parse(response.text), denied);
    assert.equal(engine.sessionIds.length, 1, "非余额类 403 只试一次");
  } finally {
    await server.close();
    await engine.close();
  }
});

test("200 正文里的余额拒绝：识别后换账号，客户端拿到正常响应", async () => {
  const balance = { error: { message: "星驰API: Insufficient account balance" } };
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r") ? { status: 200, body: OK } : { status: 200, body: balance },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (200 balance case)" },
        { role: "user", content: "继续写测试" },
      ],
      stream: false,
    });
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(JSON.parse(response.text), OK);
    assert.equal(engine.sessionIds.length, 2, "200 正文余额拒绝要换账号而不是透传");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
  } finally {
    await server.close();
    await engine.close();
  }
});

test("200 流里的余额拒绝：带引擎前缀也要识别后换账号", async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  const SSE_BALANCE = 'data: {"error":{"message":"星驰API: Insufficient account balance"}}\n\n';
  const SSE_OK = ': keepalive\n\ndata: {"choices":[{"delta":{"content":"PONG"},"index":0}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r")
      ? { status: 200, body: SSE_OK, contentType: "text/event-stream" }
      : { status: 200, body: SSE_BALANCE, contentType: "text/event-stream" },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "magpie/m1",
      messages: [
        { role: "system", content: "you are a coding agent (prefixed sse balance case)" },
        { role: "user", content: "继续" },
      ],
      stream: true,
    });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /PONG/);
    assert.equal(engine.sessionIds.length, 2, "带前缀的 200 流余额拒绝要换账号");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
  } finally {
    clearStreamUnstable();
    await server.close();
    await engine.close();
  }
});

test("200 流里藏着的拒绝：识别后换账号，客户端拿到正常流", async () => {
  clearTurnCapWitness();
  witnessTurnCap("magpie/m1");
  const SSE_ERROR =
    'data: {"error":{"message":"星驰API: 当前会话模型已回复 100 轮，达到上限。run /compact","code":null}}\n\n';
  const SSE_OK =
    ': keepalive\n\ndata: {"choices":[{"delta":{"content":"PONG"},"index":0}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r")
      ? { status: 200, body: SSE_OK, contentType: "text/event-stream" }
      : { status: 200, body: SSE_ERROR, contentType: "text/event-stream" },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (sse error case)" },
        { role: "user", content: "继续" },
      ],
      stream: true,
    });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /PONG/, "客户端必须拿到第二个账号的正常流");
    assert.equal(engine.sessionIds.length, 2, "流内拒绝要换账号重试");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
  } finally {
    await server.close();
    await engine.close();
  }
});

test("200 正常流：头部检查放行，内容一字节不改", async () => {
  clearTurnCapWitness();
  witnessTurnCap("magpie/m1");
  const SSE_OK =
    ': keepalive\n\ndata: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: {"choices":[{"delta":{"content":"，世界"}}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine(() => ({ status: 200, body: SSE_OK, contentType: "text/event-stream" }));
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (healthy sse case)" },
        { role: "user", content: "打个招呼" },
      ],
      stream: true,
    });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /你好/);
    assert.match(response.text, /，世界/);
    assert.match(response.text, /\[DONE\]/);
    assert.equal(engine.sessionIds.length, 1, "健康流不该重试");
  } finally {
    await server.close();
    await engine.close();
  }
});

test("非 JSON 的 403 余额拒绝：纯文本也要换账号", async () => {
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r")
      ? { status: 200, body: OK }
      : { status: 403, body: "星驰API: Insufficient account balance", contentType: "text/plain" },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (text 403 case)" },
        { role: "user", content: "继续" },
      ],
      stream: false,
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(engine.sessionIds.length, 2, "裸文本 403 余额也要换账号");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
  } finally {
    await server.close();
    await engine.close();
  }
});

for (const status of [503, 524]) {
  for (const withBackup of [false, true]) {
    test(`HTTP ${status}：${withBackup ? "携带完整历史切换备用" : "没有备用时原样返回，不擅自缩窗"}`, async () => {
      clearTurnCapWitness();
      // Even a previously capped home cannot infer a new context limit from 5xx.
      witnessTurnCap("magpie/m1");
      const failure = { error: { message: "upstream temporarily unavailable" } };
      const primary = await fakeEngine(() => ({ status, body: failure }));
      const backup = await fakeEngine(() => ({ status: 200, body: OK }));
      const { service } = makeService({
        magpieBase: primary.url,
        agent2apiBase: backup.url,
        candidates: [
          { engine: "magpie", model: "m1" },
          ...(withBackup ? [{ engine: "agent2api" as const, model: "m1" }] : []),
        ],
      });
      const server = await hub(service);
      try {
        const messages = [{ role: "system", content: "preserve the original task" }];
        for (let i = 0; i < 10; i++) {
          messages.push({ role: "user", content: `requirement ${i}` }, { role: "assistant", content: `answer ${i}` });
        }
        const response = await post(server.url, { model: "m1", messages, stream: false });
        assert.equal(response.status, withBackup ? 200 : status, response.text);
        assert.equal(primary.payloads.length, 1, "服务端故障不该在同一引擎缩窗重放");
        assert.deepEqual(primary.payloads[0]?.messages, messages);
        assert.equal(backup.payloads.length, withBackup ? 1 : 0);
        if (withBackup) assert.deepEqual(backup.payloads[0]?.messages, messages, "备用必须收到完整历史");
        else assert.deepEqual(JSON.parse(response.text), failure);
      } finally {
        clearTurnCapWitness();
        await server.close();
        await primary.close();
        await backup.close();
      }
    });
  }
}

test("轮换序号落库：重启后直接命中上一个可用账号，不再先撞上限", async () => {
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r") ? { status: 200, body: OK } : { status: 400, body: TURN_LIMIT },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const body = {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (rotation persistence)" },
        { role: "user", content: "继续" },
      ],
      stream: false,
    };
    const first = await post(server.url, body);
    assert.equal(first.status, 200, first.text);
    assert.equal(engine.sessionIds.length, 2);

    // 模拟重启：内存里的轮换表清空，kv 保留
    clearRotationState();
    const second = await post(server.url, body);
    assert.equal(second.status, 200, second.text);
    assert.equal(engine.sessionIds.length, 3, "重启后第一发就该命中可用账号，不再先撞一次上限");
    assert.match(engine.sessionIds[2] ?? "", /#r1$/, "重启后应从落库的序号继续，而不是退回原始会话");
  } finally {
    clearRotationState();
    await server.close();
    await engine.close();
  }
});

test("流内 rate limit：换账号而不是缩窗，客户端拿到正常流", async () => {
  clearTurnCapWitness();
  witnessTurnCap("magpie/m1");
  // 真实形态：先来一帧 content 为空的角色占位，再报节流——空占位不算「已出内容」
  const SSE_RATE =
    ': keepalive\n\ndata: {"choices":[{"delta":{"content":"","role":"assistant"},"index":0}]}\n\ndata: {"error":{"message":"Upstream rate limit exceeded, please retry later","code":null}}\n\n';
  const SSE_OK = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r") ? { status: 200, body: SSE_OK, contentType: "text/event-stream" } : { status: 200, body: SSE_RATE, contentType: "text/event-stream" },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (rate limit case)" },
        { role: "user", content: "继续" },
      ],
      stream: true,
    });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /OK/);
    assert.equal(engine.sessionIds.length, 2, "节流要换账号重试");
    // 换号而不是缩窗：重放包与首发包大小一致（节流与体积无关）
    assert.equal(
      JSON.stringify(engine.payloads[1]?.messages ?? []).length,
      JSON.stringify(engine.payloads[0]?.messages ?? []).length,
      "节流不该缩窗",
    );
  } finally {
    await server.close();
    await engine.close();
  }
});

test("近期断流后整段缓冲：无需会话上限见证也可换号重试", async () => {
  clearTurnCapWitness();
  // 缓冲只依赖近期断流状态；会话上限见证与此无关
  markStreamUnstable("magpie/m1");
  // 线上形态（2026-11-26 12:33）：先吐一段正文，随后报 rate limit
  const HALF_THEN_ERROR =
    'data: {"choices":[{"delta":{"content":"半截"}}]}\n\ndata: {"error":{"message":"Upstream rate limit exceeded, please retry later"}}\n\n';
  const FULL = 'data: {"choices":[{"delta":{"content":"完整答案"}}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r")
      ? { status: 200, body: FULL, contentType: "text/event-stream" }
      : { status: 200, body: HALF_THEN_ERROR, contentType: "text/event-stream" },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (half then error)" },
        { role: "user", content: "继续" },
      ],
      stream: true,
    });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /完整答案/, "客户端必须拿到重试后的完整答案");
    assert.ok(!/半截/.test(response.text), "半截内容不能漏给客户端，否则无法重试");
    assert.equal(engine.sessionIds.length, 2, "半截后要换号重试");
  } finally {
    await server.close();
    await engine.close();
  }
});

test("waitForEngine: 引擎下线时不放弃，恢复后立刻返回 true", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("probe did not bind");
  const base = `http://127.0.0.1:${address.port}`;

  assert.equal(await waitForEngine(base, 2_000), true, "活着就应该立刻返回");

  server.close();
  await once(server, "close");
  assert.equal(await waitForEngine(base, 900), false, "真下线时等超时返回 false");

  // 与真实故障一致：等待期间引擎被监督进程拉起
  const revived = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  const pending = waitForEngine(base, 5_000);
  await new Promise((resolve) => setTimeout(resolve, 700));
  revived.listen(address.port, "127.0.0.1");
  await once(revived, "listening");
  assert.equal(await pending, true, "恢复后应该等到并返回 true");
  revived.close();
  await once(revived, "close");
});

test("streamUnstableNow: 只有故障后的 5 分钟窗口内才整段缓冲", () => {
  // 用独立 key + 解绑 store，避免其它用例落库的时间戳影响判定
  const key = "magpie/ttl-probe";
  clearStreamUnstable();
  const t0 = 1_000_000;
  assert.equal(streamUnstableNow(key, t0), false, "平时走实时流，用户能立刻看到字");
  markStreamUnstable(key, t0);
  assert.equal(streamUnstableNow(key, t0 + 60_000), true, "故障后 5 分钟内改为缓冲换取重试");
  assert.equal(streamUnstableNow(key, t0 + 6 * 60_000), false, "窗口过期恢复实时流");
  clearStreamUnstable();
});

test("retryBudgetExceeded: 重试有硬预算，不让一个回合磨十分钟", () => {
  const started = 1_000_000;
  assert.equal(retryBudgetExceeded(started, started + 5_000), false, "5 秒内继续重试没问题");
  assert.equal(retryBudgetExceeded(started, started + 100_000), false, "100 秒还在预算内");
  assert.equal(retryBudgetExceeded(started, started + 300_000), false, "慢上游单次 100-280 秒后仍可级联");
  assert.equal(retryBudgetExceeded(started, started + 421_000), true, "超过预算必须停下并报最后一次失败");
});

/** 60 KB 的填充文本，凑出远超 SESSION_PAYLOAD_BYTES 的请求体。 */
function bigChat(model: string): Record<string, unknown> {
  const filler = "x".repeat(60 * 1024);
  return {
    model,
    messages: [
      { role: "system", content: "you are a coding agent" },
      { role: "user", content: filler },
      { role: "assistant", content: "ok" },
      { role: "user", content: filler },
      { role: "assistant", content: "ok" },
      { role: "user", content: filler },
      { role: "assistant", content: "ok" },
      { role: "user", content: "继续" },
    ],
    stream: false,
  };
}

test("见证过期但曾拒绝过：超大 payload 首发即预裁剪，不再付 10 分钟挂起", async () => {
  clearTurnCapWitness();
  const engine = await fakeEngine(() => ({ status: 200, body: OK }));
  const { service } = makeService({
    magpieBase: engine.url,
    candidates: [{ engine: "magpie", model: "xingchi/gpt-6.1-sol" }],
  });
  // 历史见证：库里只有一条已过期的记录，内存里没有（模拟 6 小时 TTL 已过）
  const store = (service as unknown as { store: { kvGet(k: string): string | null; kvSet(k: string, v: string): void } }).store;
  bindWitnessStore(store);
  store.kvSet("gateway:turn-cap-witness:magpie/xingchi/gpt-6.1-sol", String(Date.now() - 60_000));
  clearTurnCapWitness();

  const server = await hub(service);
  try {
    const response = await post(server.url, bigChat("xingchi/gpt-6.1-sol"));
    assert.equal(response.status, 200, response.text);
    assert.equal(engine.payloads.length, 1, "超大包应在首发前裁剪，不先付一次整包");
    const sent = Buffer.byteLength(JSON.stringify(engine.payloads[0]));
    assert.ok(sent < 168 * 1024, `裁剪后 ${sent} bytes 仍超预算`);
    assert.match(engine.sessionIds[0] ?? "", /#r1$/, "裁剪重放推进轮换后缀");
    assert.ok(turnCapWitnessed("magpie/xingchi/gpt-6.1-sol"), "预裁剪后见证应被刷新");
  } finally {
    await server.close();
    await engine.close();
  }
});

test("星驰工具流超大 payload：首发前硬缩窗，避免 300s 本地缓冲截止", async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const engine = await fakeEngine(() => ({ status: 200, body: OK }));
  const model = "xingchi/gpt-6.1-sol";
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      ...bigChat(model),
      model: `magpie/${model}`,
      stream: true,
      tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
    }, "/v1/chat/completions", { "x-session-id": "xingchi-tool-pre-shrink" });
    assert.equal(response.status, 200, response.text);
    const sent = Buffer.byteLength(JSON.stringify(engine.payloads[0]));
    assert.ok(sent < 64 * 1024, `首发 ${sent} bytes 仍超过星驰工具窗口`);
    assert.match(engine.sessionIds[0] ?? "", /#r1$/, "硬缩窗后应推进轮换后缀");
    assert.deepEqual(calls.map((call) => call.status), [200]);
  } finally {
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("从未拒绝过的大上下文家：超大 payload 原样转发，不误裁上下文", async () => {
  clearTurnCapWitness();
  const engine = await fakeEngine(() => ({ status: 200, body: OK }));
  const { service } = makeService({
    magpieBase: engine.url,
    candidates: [{ engine: "magpie", model: "codexrelay/gpt-6.2-sol" }],
  });
  const server = await hub(service);
  try {
    const body = bigChat("codexrelay/gpt-6.2-sol");
    const response = await post(server.url, body);
    assert.equal(response.status, 200, response.text);
    assert.equal(engine.payloads.length, 1);
    const sent = Buffer.byteLength(JSON.stringify(engine.payloads[0]));
    const original = Buffer.byteLength(JSON.stringify(body));
    assert.equal(sent, original, "没有历史拒绝记录的家不该被裁剪");
    assert.ok(!/#r\d$/.test(engine.sessionIds[0] ?? ""), "未裁剪不应推进轮换后缀");
  } finally {
    await server.close();
    await engine.close();
  }
});

for (const endpoint of ["/v1/chat/completions", "/v1/responses"] as const) {
  for (const failure of ["error", "socket", "eof"] as const) {
    test(`星驰工具流首次 ${failure} ${endpoint}：完整确认后交付，换号不泄漏失败工具`, { timeout: 10_000 }, async () => {
      clearTurnCapWitness();
      clearStreamUnstable();
      clearRotationState();
      const chat = endpoint === "/v1/chat/completions";
      const tool = (id: string) => chat
        ? `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: "function", function: { name: "write_file", arguments: '{"path":"ok"}' } }] } }] })}\n\n`
        : `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", item: { type: "function_call", call_id: id, name: "write_file", arguments: '{"path":"ok"}' } })}\n\n`;
      const failed = tool("discarded_call");
      const full = tool("successful_call") + (chat
        ? 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
        : 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n');
      const error = chat
        ? 'data: {"error":{"message":"Unable to forward upstream stream"}}\n\n'
        : 'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"message":"Unable to forward upstream stream"}}}\n\n';
      const engine = await fakeEngine((_session, index) => ({
        status: 200, contentType: "text/event-stream",
        // Separate frames reproduce an error after the client could have seen a tool call.
        body: index > 0 ? full : failure === "socket" ? { __cut: failed }
          : { __chunks: [failed, failure === "error" ? error : ": eof\n\n"], delayMs: 15 },
      }));
      const model = "xingchi/gpt-6.1-sol";
      const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
      const server = await hub(service);
      const body = {
        model: `magpie/${model}`, stream: true,
        ...(chat ? { messages: CONVERSATION.messages } : { input: [{ role: "user", content: "write the file" }] }),
        tools: [chat ? { type: "function", function: { name: "write_file", parameters: { type: "object" } } }
          : { type: "function", name: "write_file", parameters: { type: "object" } }],
      };
      try {
        const response = await post(server.url, body, endpoint, { "x-session-id": `xingchi-first-${failure}-${chat}` });
        assert.equal(response.status, 200, response.text);
        assert.equal(response.text.replace(/^:.*\n\n/gm, ""), full, "客户端只能收到完整的成功工具调用");
        assert.doesNotMatch(response.text, /discarded_call|Unable to forward|"error"/);
        assert.equal((response.text.match(/successful_call/g) ?? []).length, 1);
        assert.equal(engine.payloads.length, 2);
        assert.match(engine.sessionIds[1]!, /#r1$/);
        assert.deepEqual(engine.payloads[0], engine.payloads[1], "临时断流保持全部历史和工具参数");
        assert.deepEqual(calls.map((call) => call.status), [200]);
        assert.equal(turnCapWitnessed(`magpie/${model}`), false);
      } finally {
        await engine.close();
        await server.close();
        clearStreamUnstable();
        clearRotationState();
      }
    });
  }
}

for (const endpoint of ["/v1/chat/completions", "/v1/responses"] as const) {
  test(`星驰工具流 ${endpoint} 完成帧后上游不关闭：按协议完成交付并取消读取`, { timeout: 5000 }, async () => {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    const chat = endpoint === "/v1/chat/completions";
    const tool = chat
      ? 'data: {"choices":[{"delta":{"tool_calls":[{"id":"complete_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n'
      : 'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"complete_call","name":"write_file","arguments":"{}"}}\n\n';
    const terminal = chat
      ? 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
      : 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
    const engine = await fakeEngine(() => ({
      status: 200, contentType: "text/event-stream",
      body: { __chunks: [tool, terminal], delayMs: 5, hang: true },
    }));
    const model = "xingchi/gpt-6.1-sol";
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
    const server = await hub(service);
    try {
      const upstream = await fetch(`${server.url}${endpoint}`, {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        signal: AbortSignal.timeout(2500),
        body: JSON.stringify({
          model: `magpie/${model}`, stream: true,
          ...(chat ? { messages: CONVERSATION.messages } : { input: [{ role: "user", content: "write the file" }] }),
          tools: [chat ? { type: "function", function: { name: "write_file", parameters: { type: "object" } } }
            : { type: "function", name: "write_file", parameters: { type: "object" } }],
        }),
      });
      const text = await upstream.text();
      assert.equal(upstream.status, 200, text);
      assert.equal(text, tool + terminal);
      assert.deepEqual(calls.map((call) => call.status), [200]);
      assert.equal(engine.payloads.length, 1);
      for (let n = 0; n < 100 && engine.cancelled === 0; n++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(engine.cancelled, 1, "完成帧后应停止读取未结束的上游连接");
    } finally {
      await server.close();
      await engine.close();
      clearStreamUnstable();
      clearRotationState();
    }
  });
}

for (const endpoint of ["/v1/chat/completions", "/v1/responses"] as const) {
  test(`星驰工具流 ${endpoint} 只有非完整终止帧：不能提前交付工具调用`, { timeout: 5000 }, async (t) => {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
      schedule(callback, ms === TOOL_BUFFER_DEADLINE_MS || ms === TOOL_BUFFER_RETRY_DEADLINE_MS ? 25 : ms, ...args)) as typeof setTimeout);
    const chat = endpoint === "/v1/chat/completions";
    const tool = chat
      ? 'data: {"choices":[{"delta":{"tool_calls":[{"id":"incomplete_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n'
      : 'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"incomplete_call","name":"write_file","arguments":"{}"}}\n\n';
    const incomplete = chat
      ? 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
      : 'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete"}}\n\n';
    const engine = await fakeEngine(() => ({
      status: 200, contentType: "text/event-stream",
      body: { __chunks: [tool, incomplete], delayMs: 5, hang: true },
    }));
    const model = "xingchi/gpt-6.1-sol";
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
    const server = await hub(service);
    try {
      const response = await fetch(`${server.url}${endpoint}`, {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        signal: AbortSignal.timeout(2500),
        body: JSON.stringify({
          model: `magpie/${model}`, stream: true,
          ...(chat ? { messages: CONVERSATION.messages } : { input: [{ role: "user", content: "write the file" }] }),
          tools: [chat ? { type: "function", function: { name: "write_file", parameters: { type: "object" } } }
            : { type: "function", name: "write_file", parameters: { type: "object" } }],
        }),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      assert.doesNotMatch(text, /incomplete_call|finish_reason|response\.incomplete/);
      assert.match(text, /safe buffering deadline/);
      assert.deepEqual(calls.map((call) => call.status), [502]);
      assert.equal(engine.payloads.length, 2, "缩无可缩时换号一次，第二次仍超时才报错");
    } finally {
      t.mock.restoreAll();
      await server.close();
      await engine.close();
      clearStreamUnstable();
      clearRotationState();
    }
  });
}

for (const limit of ["bytes", "deadline", "cancel", "exhausted"] as const) {
  test(`星驰工具流保护 ${limit}：不降级泄漏、不无限重试`, { timeout: 10_000 }, async (t) => {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    if (limit === "deadline") {
      const schedule = globalThis.setTimeout;
      t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
        schedule(callback, ms === TOOL_BUFFER_DEADLINE_MS || ms === TOOL_BUFFER_RETRY_DEADLINE_MS ? 25 : ms, ...args)) as typeof setTimeout);
    }
    const prefix = 'data: {"choices":[{"delta":{"tool_calls":[{"id":"discarded_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n';
    const engine = await fakeEngine(() => ({ status: 200, contentType: "text/event-stream", body: {
      __chunks: [prefix, limit === "bytes" ? `: ${"x".repeat(8 * 1024 * 1024 + 1)}\n\n` : limit === "exhausted"
        ? 'data: {"error":{"message":"Unable to forward upstream stream"}}\n\n' : ": waiting\n\n"],
      delayMs: 5, hang: limit === "deadline" || limit === "cancel",
    } }));
    const model = "xingchi/gpt-6.1-sol";
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
    const server = await hub(service);
    try {
      const response = await fetch(`${server.url}/v1/chat/completions`, {
        method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json", "x-session-id": `xingchi-guard-${limit}` },
        body: JSON.stringify({ ...CONVERSATION, model: `magpie/${model}`, stream: true, tools: [{ type: "function", function: { name: "write_file" } }] }),
      });
      if (limit === "cancel") {
        await response.body!.cancel();
        for (let n = 0; n < 100 && calls.length === 0; n++) await new Promise(resolve => setTimeout(resolve, 5));
        assert.deepEqual(calls.map(c => c.status), [499]);
      } else {
        const text = await response.text();
        assert.doesNotMatch(text, /discarded_call|\[DONE\]/);
        assert.match(text, limit === "exhausted" ? /Unable to forward/ : /safe buffering/);
        assert.deepEqual(calls.map(c => c.status), [502]);
      }
      assert.equal(
        engine.payloads.length,
        limit === "exhausted" ? 4 : limit === "cancel" ? 1 : 2,
        "本地上限最多缩窗或换号各一次；仅临时故障允许首发加3次轮换",
      );
      assert.equal(streamUnstableNow(`magpie/${model}`), limit === "exhausted");
    } finally {
      t.mock.restoreAll();
      await engine.close();
      await server.close();
      clearStreamUnstable();
      clearRotationState();
    }
  });
}

test("星驰工具流安全缓冲截止：硬缩窗重放后成功，不把 300s 超时抛给客户端", { timeout: 10_000 }, async (t) => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
    schedule(callback, ms === TOOL_BUFFER_DEADLINE_MS || ms === TOOL_BUFFER_RETRY_DEADLINE_MS ? 25 : ms, ...args)) as typeof setTimeout);
  const model = "xingchi/gpt-6.1-sol";
  const tool = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"discarded_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n';
  const full = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"completed_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n'
    + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((_session, index) => ({
    status: 200, contentType: "text/event-stream",
    body: index === 0 ? { __chunks: [tool], delayMs: 5, hang: true } : full,
  }));
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  // 8 anchors but ~1 KB total: below the 48 KB pre-dispatch shrink (so the
  // deadline is what triggers the replay) and still trimmable down to 6.
  const messages = [{ role: "system", content: "you are a coding agent" }];
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: `第 ${i} 轮小问题` });
    messages.push({ role: "assistant", content: "ok" });
  }
  const body = {
    model: `magpie/${model}`, stream: true, messages,
    tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
  };
  try {
    const response = await post(server.url, body, "/v1/chat/completions", { "x-session-id": "xingchi-local-limit-recovery" });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /completed_call/);
    assert.doesNotMatch(response.text, /discarded_call|safe buffering|"error"/);
    assert.equal(engine.payloads.length, 2, "本地缓冲上限只重放一次");
    const firstMsgs = (engine.payloads[0]?.messages ?? []) as unknown[];
    const secondMsgs = (engine.payloads[1]?.messages ?? []) as unknown[];
    assert.ok(secondMsgs.length < firstMsgs.length, `重放窗口没有变小：${firstMsgs.length} → ${secondMsgs.length}`);
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
    assert.deepEqual(calls.map((call) => call.status), [200]);
  } finally {
    t.mock.restoreAll();
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰流上游超时：请求没有派生会话键也会缩窗重放一次", { timeout: 10_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const model = "xingchi/gpt-6.1-sol";
  markStreamUnstable(`magpie/${model}`);
  const timeoutFrame = 'data: {"error":{"message":"Upstream response stream timed out"}}\n\n';
  const success = 'data: {"choices":[{"delta":{"content":"completed"},"finish_reason":null}]}\n\n'
    + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((_session, index) => ({
    status: 200,
    contentType: "text/event-stream",
    body: index === 0 ? timeoutFrame : success,
  }));
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  const messages: Array<Record<string, unknown>> = [{ role: "assistant", content: "prior answer" }];
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: `第 ${i} 轮小问题` });
    messages.push({ role: "assistant", content: "ok" });
  }
  try {
    const response = await post(server.url, { model: `magpie/${model}`, stream: true, messages });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /completed/);
    assert.doesNotMatch(response.text, /upstream_stream_error|timed out/);
    assert.equal(engine.payloads.length, 2, "无派生会话键时只缩窗重放一次，不轮换账号");
    assert.deepEqual(engine.sessionIds, ["", ""], "不伪造上游会话头");
    const firstMsgs = (engine.payloads[0]?.messages ?? []) as unknown[];
    const secondMsgs = (engine.payloads[1]?.messages ?? []) as unknown[];
    assert.ok(secondMsgs.length < firstMsgs.length, `重放窗口没有变小：${firstMsgs.length} → ${secondMsgs.length}`);
    assert.deepEqual(calls.map((call) => call.status), [200]);
  } finally {
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰工具流缓冲截止且无内容可缩：换一把 key 重试，而不是直接报错", { timeout: 10_000 }, async (t) => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
    schedule(callback, ms === TOOL_BUFFER_DEADLINE_MS || ms === TOOL_BUFFER_RETRY_DEADLINE_MS ? 25 : ms, ...args)) as typeof setTimeout);
  const model = "xingchi/gpt-6.1-sol";
  const tool = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"discarded_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n';
  const full = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"completed_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n'
    + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((_session, index) => ({
    status: 200, contentType: "text/event-stream",
    body: index === 0 ? { __chunks: [tool], delayMs: 5, hang: true } : full,
  }));
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  try {
    // CONVERSATION is 2 anchors / tiny: nothing left to trim, so a key that
    // hung the whole window must be swapped instead of failing the turn
    // (measured 2026-12-06 rows 82685, 82693).
    const response = await post(server.url, {
      ...CONVERSATION, model: `magpie/${model}`, stream: true,
      tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
    }, "/v1/chat/completions", { "x-session-id": "xingchi-local-limit-rotate" });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /completed_call/);
    assert.doesNotMatch(response.text, /discarded_call|safe buffering/);
    assert.equal(engine.payloads.length, 2, "缩无可缩时允许一次换号");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
    assert.deepEqual(engine.payloads[0], engine.payloads[1], "换号重放不裁上下文");
    assert.deepEqual(calls.map((call) => call.status), [200]);
    assert.equal(streamUnstableNow(`magpie/${model}`), false, "本地资源上限不证明账号坏了");
  } finally {
    t.mock.restoreAll();
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰工具流缓冲截止：缩窗与换号合计最多一次，不会轮询整池", { timeout: 10_000 }, async (t) => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
    schedule(callback, ms === TOOL_BUFFER_DEADLINE_MS || ms === TOOL_BUFFER_RETRY_DEADLINE_MS ? 25 : ms, ...args)) as typeof setTimeout);
  const model = "xingchi/gpt-6.1-sol";
  const tool = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"discarded_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n';
  const engine = await fakeEngine(() => ({
    status: 200, contentType: "text/event-stream", body: { __chunks: [tool], delayMs: 5, hang: true },
  }));
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  const messages: Array<Record<string, unknown>> = [{ role: "system", content: "you are a coding agent" }];
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: "第 " + i + " 轮小问题" });
    messages.push({ role: "assistant", content: "ok" });
  }
  try {
    const response = await post(server.url, {
      model: `magpie/${model}`, stream: true, messages,
      tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
    }, "/v1/chat/completions", { "x-session-id": "xingchi-local-limit-capped" });
    assert.doesNotMatch(response.text, /discarded_call|\[DONE\]/);
    assert.match(response.text, /safe buffering/);
    assert.equal(engine.payloads.length, 2, "首发 + 一次缩窗重放，之后必须终止");
    assert.deepEqual(calls.map((call) => call.status), [502]);
  } finally {
    t.mock.restoreAll();
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰工具流两个窗口都超时：把已缩窗的请求交给备用模型，而不是判死", { timeout: 10_000 }, async (t) => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
    schedule(callback, ms === TOOL_BUFFER_DEADLINE_MS || ms === TOOL_BUFFER_RETRY_DEADLINE_MS ? 25 : ms, ...args)) as typeof setTimeout);
  const model = "xingchi/gpt-6.1-sol";
  const tool = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"discarded_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n';
  const answer = 'data: {"choices":[{"delta":{"content":"backup answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((_session, _index, payload) => payload?.model === "backup-model"
    ? { status: 200, contentType: "text/event-stream", body: answer, delayMs: 5 }
    : { status: 200, contentType: "text/event-stream", body: { __chunks: [tool], delayMs: 5, hang: true } });
  const { service, calls } = makeService({
    magpieBase: engine.url,
    candidates: [{ engine: "magpie", model }],
    route: { engine: "magpie", model, ruleId: null },
  });
  let lookups = 0;
  service.modelFallbackCandidates = async () => {
    lookups++;
    return [{ engine: "magpie", model: "backup-model", reason: "recent-success" }];
  };
  const server = await hub(service);
  try {
    // Two whole windows on 星驰 are an upstream-shape stall, not a bad key:
    // nothing but keepalives reached the client, so the turn can still move.
    const response = await post(server.url, {
      ...CONVERSATION, model: `magpie/${model}`, stream: true,
      tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
    }, "/v1/chat/completions", { "x-session-id": "xingchi-tool-ceiling-fallback" });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /backup answer/);
    assert.doesNotMatch(response.text, /discarded_call|safe buffering|upstream_stream_error/);
    assert.equal(lookups, 1, "只查一次备用候选");
    assert.equal(engine.payloads.length, 3, "首发 + 换号一次 + 备用模型一次，不轮询整池");
    assert.equal(engine.payloads.at(-1)?.model, "backup-model");
    assert.deepEqual(calls.map((call) => call.status), [200]);
  } finally {
    t.mock.restoreAll();
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰工具流两个窗口都超时且无备用模型：仍按原样终止，不新增等待", { timeout: 10_000 }, async (t) => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
    schedule(callback, ms === TOOL_BUFFER_DEADLINE_MS || ms === TOOL_BUFFER_RETRY_DEADLINE_MS ? 25 : ms, ...args)) as typeof setTimeout);
  const model = "xingchi/gpt-6.1-sol";
  const tool = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"discarded_call","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n';
  const engine = await fakeEngine(() => ({
    status: 200, contentType: "text/event-stream", body: { __chunks: [tool], delayMs: 5, hang: true },
  }));
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      ...CONVERSATION, model: `magpie/${model}`, stream: true,
      tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
    }, "/v1/chat/completions", { "x-session-id": "xingchi-tool-ceiling-terminal" });
    assert.match(response.text, /safe buffering/);
    assert.doesNotMatch(response.text, /discarded_call|\[DONE\]/);
    assert.equal(engine.payloads.length, 2, "无备用模型时不产生第三次请求");
    assert.deepEqual(calls.map((call) => call.status), [502]);
  } finally {
    t.mock.restoreAll();
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰工具流缓冲时间预算：双窗总上限必须严格低于 fallback 预算，避免 tool-fallback 永不可达", () => {
  assert.ok(
    TOOL_BUFFER_DEADLINE_MS + TOOL_BUFFER_RETRY_DEADLINE_MS < TOOL_LIMIT_FALLBACK_BUDGET_MS,
    `两轮工具缓冲窗合计 ${TOOL_BUFFER_DEADLINE_MS + TOOL_BUFFER_RETRY_DEADLINE_MS}ms 不得达到或超过 ${TOOL_LIMIT_FALLBACK_BUDGET_MS}ms`,
  );
  assert.ok(
    TOOL_BUFFER_NO_CONTENT_DEADLINE_MS < TOOL_BUFFER_DEADLINE_MS &&
      TOOL_BUFFER_NO_CONTENT_RETRY_DEADLINE_MS < TOOL_BUFFER_RETRY_DEADLINE_MS,
    "零内容快败上限必须严格短于完整缓冲上限",
  );
});

test("星驰工具流持续零内容（如上游 503 重试风暴只吐心跳）：按零内容上限快败并回退到健康备用模型", { timeout: 10_000 }, async (t) => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const seenDelays: number[] = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
    seenDelays.push(ms);
    if (ms === TOOL_BUFFER_NO_CONTENT_DEADLINE_MS || ms === TOOL_BUFFER_NO_CONTENT_RETRY_DEADLINE_MS) {
      return schedule(callback, 20, ...args);
    }
    return schedule(callback, ms, ...args);
  }) as typeof setTimeout);
  const model = "xingchi/gpt-6.3-astra";
  const answer = 'data: {"choices":[{"delta":{"content":"fallback ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((_session, _index, payload) => payload?.model === "apifuli-gpt-6.3-astra"
    ? { status: 200, contentType: "text/event-stream", body: answer, delayMs: 5 }
    : { status: 200, contentType: "text/event-stream", body: { __chunks: [": keepalive\n\n"], delayMs: 5, hang: true } });
  const { service, calls } = makeService({
    magpieBase: engine.url,
    candidates: [{ engine: "magpie", model }],
    route: { engine: "magpie", model, ruleId: null },
  });
  service.sameReleaseFallbackCandidates = async () => [
    { engine: "magpie", model: "apifuli-gpt-6.3-astra", reason: "same-release" },
  ];
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      ...CONVERSATION, model: `magpie/${model}`, stream: true,
      tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
    }, "/v1/chat/completions", { "x-session-id": "xingchi-tool-nocontent-fallback" });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /fallback ok/);
    assert.doesNotMatch(response.text, /safe buffering|upstream_stream_error/);
    assert.equal(engine.payloads.length, 3, "首发零内容快败 + 换号零内容快败 + 同发行版备用一次");
    assert.equal(engine.payloads.at(-1)?.model, "apifuli-gpt-6.3-astra");
    assert.ok(seenDelays.includes(TOOL_BUFFER_NO_CONTENT_DEADLINE_MS), "首发应启用零内容快败计时器");
    assert.ok(seenDelays.includes(TOOL_BUFFER_NO_CONTENT_RETRY_DEADLINE_MS), "重放应启用更短的零内容快败计时器");
    assert.deepEqual(calls.map((call) => call.status), [200]);
  } finally {
    t.mock.restoreAll();
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰工具流收到首个内容增量后解除零内容快败，慢生成在完整窗口内正常完成", { timeout: 10_000 }, async (t) => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
    if (ms === TOOL_BUFFER_NO_CONTENT_DEADLINE_MS) return schedule(callback, 30, ...args);
    return schedule(callback, ms, ...args);
  }) as typeof setTimeout);
  const model = "xingchi/gpt-6.3-astra";
  const toolStart = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"slow_ok","type":"function","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n';
  const toolEnd = 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine(() => ({
    status: 200, contentType: "text/event-stream",
    body: { __chunks: [toolStart, toolEnd], delayMs: 80 },
  }));
  const { service, calls } = makeService({
    magpieBase: engine.url,
    candidates: [{ engine: "magpie", model }],
    route: { engine: "magpie", model, ruleId: null },
  });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      ...CONVERSATION, model: `magpie/${model}`, stream: true,
      tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
    }, "/v1/chat/completions", { "x-session-id": "xingchi-tool-content-disarms-nocontent" });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /slow_ok/);
    assert.doesNotMatch(response.text, /safe buffering|upstream_stream_error/);
    assert.equal(engine.payloads.length, 1, "已收到工具增量后不应误触发零内容快败");
    assert.deepEqual(calls.map((call) => call.status), [200]);
  } finally {
    t.mock.restoreAll();
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰 request_loop_detected：硬缩窗一次即可成功，不轮换账号池", { timeout: 10_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const model = "xingchi/gpt-6.1-sol";
  const loop = 'data: {"error":{"code":"request_loop_detected","message":"星驰API: loop detected: request looped back from upstream ext-channel-local.ext-channel.svc (HTTP 400, request_loop_detected)"}}\n\n';
  const full = 'data: {"choices":[{"delta":{"content":"完整答案"}}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((_session, index) => ({
    status: 200, contentType: "text/event-stream",
    body: index === 0 ? loop : full,
  }));
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  // 8 anchors / ~1 KB: below the 48 KB pre-dispatch shrink, so the loop path
  // itself is what triggers the replay, and there are still anchors to drop.
  const messages: Array<Record<string, unknown>> = [{ role: "system", content: "you are a coding agent" }];
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: "第 " + i + " 轮小问题" });
    messages.push({ role: "assistant", content: "ok" });
  }
  const body = {
    model: `magpie/${model}`, stream: true, messages,
    tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
  };
  try {
    const response = await post(server.url, body, "/v1/chat/completions", { "x-session-id": "xingchi-loop-recovery" });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /完整答案/);
    assert.equal(engine.payloads.length, 2, "loop detected 只允许一次硬缩窗，不换号轮询");
    const firstMsgs = (engine.payloads[0]?.messages ?? []) as unknown[];
    const secondMsgs = (engine.payloads[1]?.messages ?? []) as unknown[];
    assert.ok(secondMsgs.length < firstMsgs.length, `重放窗口没有变小：${firstMsgs.length} → ${secondMsgs.length}`);
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
    assert.deepEqual(calls.map((call) => call.status), [200]);
  } finally {
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰 request_loop_detected 以普通 400 返回：同样硬缩窗一次后成功", { timeout: 10_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const model = "xingchi/gpt-6.1-sol";
  const full = 'data: {"choices":[{"delta":{"content":"完整答案"}}]}\n\ndata: [DONE]\n\n';
  // Witnessed 2026-12-07 01:38Z: two 1.6-3.8 s 400s reached the client with
  // 星驰's loop text because only the streamed variants were classified.
  const engine = await fakeEngine((_session, index) => index === 0
    ? { status: 400, contentType: "application/json", body: { error: {
      code: "request_loop_detected",
      message: "星驰API: loop detected: request looped back from upstream ext-channel-fallback.ext-channel.svc (HTTP 400, request_loop_detected, request id 383318074060a24878027ea9aff285eb)",
    } } }
    : { status: 200, contentType: "text/event-stream", body: full });
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  const messages: Array<Record<string, unknown>> = [{ role: "system", content: "you are a coding agent" }];
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: "第 " + i + " 轮小问题" });
    messages.push({ role: "assistant", content: "ok" });
  }
  try {
    const response = await post(server.url, {
      model: `magpie/${model}`, stream: true, messages,
      tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
    }, "/v1/chat/completions", { "x-session-id": "xingchi-loop-plain-400" });
    const text = response.text;
    assert.equal(response.status, 200, text);
    assert.match(text, /完整答案/);
    assert.doesNotMatch(text, /request_loop_detected/, "loop 拒绝不能透传给客户端");
    assert.equal(engine.payloads.length, 2, "普通 400 的 loop 拒绝同样只硬缩窗一次");
    const firstMsgs = (engine.payloads[0]?.messages ?? []) as unknown[];
    const secondMsgs = (engine.payloads[1]?.messages ?? []) as unknown[];
    assert.ok(secondMsgs.length < firstMsgs.length, `重放窗口没有变小：${firstMsgs.length} → ${secondMsgs.length}`);
    assert.deepEqual(calls.map((call) => call.status), [200]);
  } finally {
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰 request_loop_detected 连续出现：缩窗一次后按永久拒绝终止，不再消耗账号", { timeout: 10_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const model = "xingchi/gpt-6.1-sol";
  const loop = 'data: {"error":{"code":"request_loop_detected","message":"星驰API: loop detected: request looped back from upstream ext-channel-local.ext-channel.svc (HTTP 400, request_loop_detected)"}}\n\n';
  const engine = await fakeEngine(() => ({ status: 200, contentType: "text/event-stream", body: loop }));
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  // 8 anchors / ~1 KB: below the 48 KB pre-dispatch shrink, so the loop path
  // itself is what triggers the replay, and there are still anchors to drop.
  const messages: Array<Record<string, unknown>> = [{ role: "system", content: "you are a coding agent" }];
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: "第 " + i + " 轮小问题" });
    messages.push({ role: "assistant", content: "ok" });
  }
  const body = {
    model: `magpie/${model}`, stream: true, messages,
    tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
  };
  try {
    const response = await post(server.url, body, "/v1/chat/completions", { "x-session-id": "xingchi-loop-terminal" });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /request_loop_detected/);
    assert.equal(engine.payloads.length, 2, "一次缩窗后必须终止，不能换号重放同一 payload");
    assert.deepEqual(calls.map((call) => call.status), [400], "永久拒绝记 400，而不是把账号记为坏号");
  } finally {
    await server.close();
    await engine.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("星驰工具流永久策略拒绝：不交付失败工具、不换号重试", async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const engine = await fakeEngine(() => ({ status: 200, contentType: "text/event-stream", body: { __chunks: [
    'data: {"choices":[{"delta":{"tool_calls":[{"id":"discarded_call","function":{"name":"write_file","arguments":"{}"}}]}}]}\n\n',
    'data: {"error":{"code":"content_policy_violation","message":"content policy violation"}}\n\n',
  ] } }));
  const model = "xingchi/gpt-6.1-sol";
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }], route: { engine: "magpie", model, ruleId: null } });
  const server = await hub(service);
  try {
    const response = await post(server.url, { ...CONVERSATION, model: `magpie/${model}`, stream: true, tools: [{ type: "function", function: { name: "write_file" } }] });
    assert.doesNotMatch(response.text, /discarded_call/);
    assert.match(response.text, /content.policy.violation/);
    assert.equal(engine.payloads.length, 1);
    assert.deepEqual(calls.map((call) => call.status), [400]);
  } finally {
    await engine.close();
    await server.close();
    clearStreamUnstable();
    clearRotationState();
  }
});

test("上游中途掐流（非拒绝类）：缓冲下也要换号重试，客户端只看到完整答案", async () => {
  clearTurnCapWitness();
  witnessTurnCap("magpie/m1");
  markStreamUnstable("magpie/m1");
  const CUT =
    'data: {"choices":[{"delta":{"content":"半截"}}]}\n\ndata: {"error":{"message":"Generation did not complete: the upstream response was interrupted."}}\n\n';
  const FULL = 'data: {"choices":[{"delta":{"content":"完整答案"}}]}\n\ndata: [DONE]\n\n';
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r")
      ? { status: 200, body: FULL, contentType: "text/event-stream" }
      : { status: 200, body: CUT, contentType: "text/event-stream" },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (cut mid-stream)" },
        { role: "user", content: "继续" },
      ],
      stream: true,
    });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /完整答案/);
    assert.ok(!/半截/.test(response.text), "半截不能漏给客户端");
    assert.equal(engine.sessionIds.length, 2, "通用中断也要换号重试");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
  } finally {
    await server.close();
    await engine.close();
  }
});

for (const failure of ["socket", "eof", "error"] as const) {
  test(`实时流 ${failure} 断流后：下一轮无上限见证也能原样重试，不泄漏半截答案`, { timeout: 10_000 }, async () => {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    const prefix = 'data: {"choices":[{"delta":{"content":"半截"}}]}\n\n';
    const full = 'data: {"choices":[{"delta":{"content":"完整答案"}}]}\n\ndata: [DONE]\n\n';
    const broken = failure === "socket" ? { __cut: prefix } : failure === "eof" ? prefix
      : prefix + 'data: {"error":{"message":"Generation did not complete: the upstream response was interrupted."}}\n\n';
    const engine = await fakeEngine((_sessionId, index) => ({
      status: 200, contentType: "text/event-stream", body: index < 2 ? broken : full,
    }));
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
    const server = await hub(service);
    const body = { ...bigChat("m1"), stream: true };
    const headers = { "x-session-id": `uncapped-live-cut-${failure}` };
    try {
      const first = await post(server.url, body, "/v1/chat/completions", headers);
      if (failure === "error") {
        assert.equal(first.status, 502, "同块错误可在头部检查阶段被发现，尚未提交 SSE");
        assert.match(JSON.parse(first.text).error.message, /upstream response was interrupted/);
        assert.doesNotMatch(first.text, /data:|半截/);
      } else {
        assert.equal(first.status, 200, "已提交的响应不能改 HTTP 状态");
        assert.ok(first.text.startsWith(prefix));
        assert.match(first.text, new RegExp(`"code":"upstream_stream_${failure === "eof" ? "incomplete" : "error"}"`));
        assert.equal((first.text.match(/"error":/g) ?? []).length, 1);
      }
      assert.doesNotMatch(first.text, /\[DONE\]/);
      for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(streamUnstableNow("magpie/m1"), true, "实时流断流必须标记为不稳定");
      assert.deepEqual(calls.map((call) => call.status), [502]);
      assert.equal(engine.payloads.length, 1, "已经外发的半截答案不可自动重放");
      assert.equal(turnCapWitnessed("magpie/m1"), false, "普通断流不应误记会话上限");

      const response = await post(server.url, body, "/v1/chat/completions", headers);
      assert.equal(response.status, 200, response.text);
      assert.equal(response.text, full, "缓冲失败的半截内容不能漏给客户端");
      assert.deepEqual(calls.map((call) => call.status), [502, 200]);
      assert.equal(engine.payloads.length, 3, "下一轮缓冲断流后应重试一次");
      for (const payload of engine.payloads) assert.deepEqual(payload, body, "普通断流恢复不应裁剪上下文");
      assert.equal(engine.sessionIds[1], headers["x-session-id"]);
      assert.equal(engine.sessionIds[2], `${headers["x-session-id"]}#r1`);
      assert.equal(turnCapWitnessed("magpie/m1"), false);
    } finally {
      clearTurnCapWitness();
      clearStreamUnstable();
      clearRotationState();
      await engine.close();
      await server.close();
    }
  });
}

test("星驰 Responses 流内 api_error：HTTP 200 后的错误在安全窗口内重放", { timeout: 15_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const previousFlush = process.env.PLATFORM_XINGCHI_STREAM_FLUSH_MS;
  // Production default is 5 s so a long answer is not held until its terminal
  // frame. This test pins a wider window to exercise the >5 s late error frame
  // the 2026-12-15 turn hit, and restores the operator value afterwards.
  process.env.PLATFORM_XINGCHI_STREAM_FLUSH_MS = "30000";
  const prefix = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"不完整前缀"}\n\n';
  const failure = 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Upstream request failed"}}\n\n';
  const PARTIAL = { __chunks: [prefix, failure], delayMs: 3_000 };
  const FULL = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"content":[{"type":"output_text","text":"重试后的完整回答"}]}]}}\n\n';
  const engine = await fakeEngine((sessionId) => sessionId.includes("#r")
    ? { status: 200, body: FULL, contentType: "text/event-stream" }
    : { status: 200, body: PARTIAL, contentType: "text/event-stream" });
  const model = "xingchi/gpt-6.3-astra";
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }] });
  const server = await hub(service);
  const body = { model, stream: true, input: "请完整回答" };
  const headers = { "x-session-id": "xingchi-api-error-replay" };
  try {
    const response = await post(server.url, body, "/v1/responses", headers);
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /重试后的完整回答/);
    assert.doesNotMatch(response.text, /不完整前缀|Upstream request failed/);
    assert.equal(engine.payloads.length, 2, "处于安全缓冲窗口内的流内 error 帧应判失败并轮换账号一次");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
    for (const payload of engine.payloads) assert.deepEqual(payload, body, "恢复请求不改写会话上下文");
  } finally {
    if (previousFlush === undefined) delete process.env.PLATFORM_XINGCHI_STREAM_FLUSH_MS;
    else process.env.PLATFORM_XINGCHI_STREAM_FLUSH_MS = previousFlush;
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    await engine.close();
    await server.close();
  }
});

test("星驰 Responses 流中途断开：只换号原样重放，半截内容不泄漏", { timeout: 10_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const PARTIAL = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"半截回答"}\n\nevent: error\ndata: {"type":"error","error":{"message":"Upstream response stream was interrupted"}}\n\n';
  const FULL = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"content":[{"type":"output_text","text":"完整回答"}]}]}}\n\n';
  const engine = await fakeEngine((sessionId) => sessionId.includes("#r")
    ? { status: 200, body: FULL, contentType: "text/event-stream" }
    : { status: 200, body: PARTIAL, contentType: "text/event-stream" });
  const model = "xingchi/gpt-6.3-astra";
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }] });
  const server = await hub(service);
  const body = { model, stream: true, input: "写一段长回答" };
  try {
    const response = await post(server.url, body, "/v1/responses", { "x-session-id": "xingchi-long-stream-cut" });
    assert.equal(response.status, 200, response.text);
    assert.match(response.text, /完整回答/);
    assert.doesNotMatch(response.text, /半截回答/);
    assert.equal(engine.payloads.length, 2, "断流后应换号重放一次");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
    for (const payload of engine.payloads) {
      assert.deepEqual(payload, body, "重放必须保持原始请求体");
    }
    assert.equal(streamUnstableNow(`magpie/${model}`), true, "断流后记录不稳定窗口，供后续同模型请求缓冲");
  } finally {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    await engine.close();
    await server.close();
  }
});

test("星驰 Responses 流中途断开后再次请求：缓冲重放，整体端到端仍完整交付", { timeout: 20_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const PARTIAL = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"半截回答"}\n\ndata: {"type":"error","error":{"message":"Upstream response stream was interrupted"}}\n\n';
  const FULL = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"content":[{"type":"output_text","text":"完整回答"}]}]}}\n\n';
  const engine = await fakeEngine((_sessionId, index) => ({
    status: 200,
    contentType: "text/event-stream",
    body: index === 0 ? PARTIAL : index === 3 ? { __cut: FULL } : FULL,
  }));
  const model = "xingchi/gpt-6.3-astra";
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }] });
  const server = await hub(service);
  const body = { model, stream: true, input: "保持同样请求体" };
  const headers = { "x-session-id": "xingchi-repeat-request" };
  try {
    const first = await post(server.url, body, "/v1/responses", headers);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.text, FULL);
    assert.equal(engine.payloads.length, 2, "首次断流应热切换同请求体一次");

    const second = await post(server.url, body, "/v1/responses", headers);
    assert.equal(second.status, 200, second.text);
    assert.equal(second.text, FULL, "第二次请求走缓冲，断流也只在缓冲内重试");
    for (const payload of engine.payloads) assert.deepEqual(payload, body);
    assert.equal(engine.payloads.length, 3, "缓冲请求读满整个事件流后直接交付，不额外重放");
    assert.deepEqual(calls.map((call) => call.status), [200, 200]);
  } finally {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    await engine.close();
    await server.close();
  }
});

test("星驰 Responses 混合会话断流：两条并发流各自原样重放，不互相错配", { timeout: 20_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const PARTIAL = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"半截回答"}\n\ndata: {"type":"error","error":{"message":"Upstream response stream was interrupted"}}\n\n';
  const FULL = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"content":[{"type":"output_text","text":"完整回答"}]}]}}\n\n';
  const engine = await fakeEngine((_sessionId, index) => ({
    status: 200,
    contentType: "text/event-stream",
    body: index < 2 ? PARTIAL : FULL,
  }));
  const model = "xingchi/gpt-6.3-astra";
  const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }] });
  const server = await hub(service);
  const left = { model, stream: true, input: "左边请求" };
  const right = { model, stream: true, input: "右边请求" };
  try {
    const [a, b] = await Promise.all([
      post(server.url, left, "/v1/responses", { "x-session-id": "xingchi-shared-a" }),
      post(server.url, right, "/v1/responses", { "x-session-id": "xingchi-shared-b" }),
    ]);
    assert.equal(a.status, 200, a.text);
    assert.equal(b.status, 200, b.text);
    assert.equal(a.text, FULL);
    assert.equal(b.text, FULL);
    assert.equal(engine.payloads.length, 4, "两条并发流各自换号重放一次");
    assert.equal(engine.payloads.filter((payload) => JSON.stringify(payload) === JSON.stringify(left)).length, 2);
    assert.equal(engine.payloads.filter((payload) => JSON.stringify(payload) === JSON.stringify(right)).length, 2);
    assert.deepEqual(calls.map((call) => call.status), [200, 200]);
  } finally {
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    await engine.close();
    await server.close();
  }
});

test("星驰普通流缓冲有上限：到点就开流，长答案不会全程空白", { timeout: 30_000 }, async () => {
  clearTurnCapWitness();
  clearStreamUnstable();
  clearRotationState();
  const previousFlush = process.env.PLATFORM_XINGCHI_STREAM_FLUSH_MS;
  process.env.PLATFORM_XINGCHI_STREAM_FLUSH_MS = "2000";
  // 上游 200ms 就吐字但永不结束（真实长答案的形态）。缓冲上限必须把已经到手
  // 的字节交给客户端，而不是等一个永远不来的终帧——这正是 2026-12-14 用户反馈
  // 「1 分钟还没出字」的根因。
  const engine = await fakeEngine(() => ({
    status: 200,
    contentType: "text/event-stream",
    body: { __chunks: ['data: {"choices":[{"delta":{"content":"开头"}}]}\n\n'], delayMs: 200, hang: true },
  }));
  const model = "xingchi/gpt-6.3-astra";
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model }] });
  const server = await hub(service);
  const started = Date.now();
  let firstByteMs: number | null = null;
  let text = "";
  try {
    const response = await fetch(`${server.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-token" },
      body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "长答案" }] }),
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    while (firstByteMs === null) {
      const { done, value } = await reader.read();
      if (done) break;
      firstByteMs = Date.now() - started;
      text += decoder.decode(value, { stream: true });
    }
    assert.equal(response.status, 200, text);
    assert.ok(firstByteMs !== null && firstByteMs >= 1_800 && firstByteMs < 4_000,
      `首字节 ${firstByteMs}ms：既不该早于缓冲上限，也不该一直空等终帧`);
    assert.match(text, /开头/, "开流时必须把已缓冲的内容交付");
    await reader.cancel().catch(() => {});
    assert.equal(engine.payloads.length, 1, "已经外发的内容不能重放");
  } finally {
    if (previousFlush === undefined) delete process.env.PLATFORM_XINGCHI_STREAM_FLUSH_MS;
    else process.env.PLATFORM_XINGCHI_STREAM_FLUSH_MS = previousFlush;
    clearTurnCapWitness();
    clearStreamUnstable();
    clearRotationState();
    await engine.close();
    await server.close();
  }
});

for (const fixture of [
  { endpoint: "/v1/chat/completions", prefix: 'data: {"choices":[{"delta":{"content":"kept"}}]}\n\n' },
  { endpoint: "/v1/messages", prefix: 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"kept"}}\n\n' },
  { endpoint: "/v1beta/models/m1:streamGenerateContent?alt=sse", prefix: 'data: {"candidates":[{"content":{"parts":[{"text":"kept"}]}}]}\n\n' },
]) {
  for (const failure of ["eof", "socket", "partial-json", "partial-comment"] as const) {
    test(`实时 SSE ${fixture.endpoint} ${failure}：保留前缀、只补一个协议错误且不重放`, { timeout: 5000 }, async () => {
      clearTurnCapWitness();
      clearStreamUnstable();
      clearRotationState();
      const tail = failure === "partial-json" ? 'event: dropped\ndata: {"secret-fragment":'
        : failure === "partial-comment" ? ": unfinished comment" : "";
      const bytes = fixture.prefix + tail;
      const engine = await fakeEngine(() => ({
        status: 200, contentType: "text/event-stream", body: failure === "socket" ? { __cut: bytes } : bytes,
      }));
      const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
      let penalties = 0;
      let fallbacks = 0;
      service.noteEngineFailure = () => { penalties++; };
      service.modelFallbackCandidates = async () => { fallbacks++; return []; };
      const logs: string[] = [];
      service.logger.warn = (_scope, message) => { logs.push(message); };
      const server = await hub(service);
      try {
        const response = await post(server.url, { ...CONVERSATION, stream: true }, fixture.endpoint);
        assert.equal(response.status, 200);
        assert.ok(response.text.startsWith(fixture.prefix));
        assert.doesNotMatch(response.text, /secret-fragment|event: dropped|\[DONE\]|response\.completed|message_stop/);
        const data = response.text.slice(fixture.prefix.length).split(/\r\n|\r|\n/)
          .filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
        assert.equal(data.length, 1, "只有一个失败事件，且不能是半帧 JSON");
        const error = data[0];
        if (fixture.endpoint === "/v1/responses") {
          assert.equal(error.type, "error");
          assert.equal(error.sequence_number, 13);
          assert.equal(error.code, failure === "socket" ? "upstream_stream_error" : "upstream_stream_incomplete");
          assert.match(response.text, /\n\nevent: error\ndata:/);
        } else if (fixture.endpoint === "/v1/messages") {
          assert.equal(error.type, "error");
          assert.equal(error.error.type, "api_error");
          assert.match(response.text, /\n\nevent: error\ndata:/);
        } else if (fixture.endpoint.startsWith("/v1beta")) {
          assert.equal(error.error.code, 502);
          assert.equal(error.error.status, "UNAVAILABLE");
        } else {
          assert.equal(error.error.code, failure === "socket" ? "upstream_stream_error" : "upstream_stream_incomplete");
        }
        assert.deepEqual(calls.map((call) => call.status), [502]);
        assert.equal(engine.payloads.length, 1);
        assert.equal(penalties, 0);
        assert.equal(fallbacks, 0);
        assert.equal(streamUnstableNow("magpie/m1"), true);
        assert.ok(logs.some((message) => message.includes(`cause=${failure === "socket" ? "upstream_read_error" : "upstream_eof"}`)));
      } finally {
        clearTurnCapWitness();
        clearStreamUnstable();
        clearRotationState();
        await server.close();
        await engine.close();
      }
    });
  }
}

for (const fixture of COMPLETED_STREAMS) {
  test(`完成后上游断 socket ${fixture.name}：仍是成功，不补错误`, { timeout: 5000 }, async () => {
    clearTurnCapWitness();
    clearStreamUnstable();
    const engine = await fakeEngine(() => ({ status: 200, contentType: "text/event-stream", body: { __cut: fixture.frames } }));
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
    const server = await hub(service);
    try {
      const response = await post(server.url, { ...CONVERSATION, stream: true }, fixture.endpoint);
      assert.equal(response.status, 200);
      assert.equal(response.text, fixture.frames);
      assert.deepEqual(calls.map((call) => call.status), [200]);
      assert.equal(streamUnstableNow("magpie/m1"), false);
      assert.equal(engine.payloads.length, 1);
    } finally {
      clearTurnCapWitness();
      clearStreamUnstable();
      await server.close();
      await engine.close();
    }
  });
}

for (const status of [200, 400]) {
  test(`stream:true 的普通 JSON ${status}：保留字节与审计状态，不误判 SSE 断流`, async () => {
    clearTurnCapWitness();
    clearStreamUnstable();
    const json = JSON.stringify(status === 200 ? OK : { error: { message: "bad request", type: "invalid_request_error" } });
    const engine = await fakeEngine(() => ({ status, contentType: "application/json", body: json }));
    const { service, calls } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
    const server = await hub(service);
    try {
      const response = await post(server.url, { ...CONVERSATION, stream: true });
      assert.equal(response.status, status);
      assert.equal(response.text, json);
      assert.equal(response.headers.get("content-type"), "application/json");
      assert.doesNotMatch(response.text, /event:|data:/);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.status, status);
      assert.equal(streamUnstableNow("magpie/m1"), false, "普通 JSON EOF 不能开启 SSE 断流惩罚");
      assert.equal(engine.payloads.length, 1);
    } finally {
      clearTurnCapWitness();
      clearStreamUnstable();
      await server.close();
      await engine.close();
    }
  });
}

test("chat-only 账号拒绝工具调用：换号重试而不是把 400 甩给客户端", async () => {
  clearTurnCapWitness();
  const CHAT_ONLY = {
    error: { message: "gpt-6.1-sol requires Responses for tool calls; this account only supports Chat Completions", type: "invalid_request_error" },
  };
  const engine = await fakeEngine((sessionId) =>
    sessionId.includes("#r") ? { status: 200, body: OK } : { status: 400, body: CHAT_ONLY },
  );
  const { service } = makeService({ magpieBase: engine.url, candidates: [{ engine: "magpie", model: "m1" }] });
  const server = await hub(service);
  try {
    const response = await post(server.url, {
      model: "m1",
      messages: [
        { role: "system", content: "you are a coding agent (chat-only account)" },
        { role: "user", content: "读一下 README" },
      ],
      stream: false,
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(engine.sessionIds.length, 2, "chat-only 账号必须换号");
    assert.match(engine.sessionIds[1] ?? "", /#r1$/);
  } finally {
    await server.close();
    await engine.close();
  }
});
