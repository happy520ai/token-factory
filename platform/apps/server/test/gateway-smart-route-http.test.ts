import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { setTimeout as delay } from "node:timers/promises";
import { startServer } from "../src/app.js";
import { PlatformService } from "../src/service.js";
import { bindWitnessStore, clearStreamUnstable, clearTurnCapWitness, forgetSessionTargets, pruneSessionPins, requestSessionKey, stableSessionKey } from "../src/gateway.js";
import { estimatePromptTokens } from "../src/smart-route.js";
import { modelKey } from "../src/engine-catalog.js";

/**
 * Real HTTP smart-route coverage: request model exactly "smart-route" on
 * stateless text /v1/chat/completions or /v1/responses must resolve, before
 * dispatch, to a live supported top-40 release with recent 2xx evidence or a
 * fresh available-credit recommendation — never the configured smart-route
 * rule target. First choice follows passive measured speed, then capability
 * rank. The same-model engine/account cascade is retained; alternative models
 * load only lazily after a safe failure. No eligible candidate → 503 without
 * forwarding; unsupported or stateful bodies → 400 without forwarding.
 *
 * The harness mirrors test/gateway-model-fallback-http.test.ts: real
 * Fastify/PlatformService, loopback engines, temporary SQLite.
 */

type Engine = "magpie" | "agent2api";
interface EngineCall {
  engine: Engine;
  endpoint: string;
  body: Record<string, unknown>;
}
interface EngineResponse {
  status?: number;
  body: unknown;
  sse?: boolean;
  delayMs?: number;
  headersFirst?: boolean;
}
interface AuditRow {
  token_id: string;
  engine: Engine;
  model: string;
  status: number;
  stream: number;
}

const ORIGINAL = "gpt-5.3";
const ALTERNATIVE = "claude-sonnet-5.5";
const SLOW_MODEL = "kimi-k3.1-pro";
const QWEN_MODEL = "qwen3.8-27b";
const MODELS = [ORIGINAL, ALTERNATIVE, SLOW_MODEL, QWEN_MODEL, "gemini-4-neon"];
const CHAT = "/v1/chat/completions";
const RESPONSES = "/v1/responses";
const MESSAGES = "/v1/messages";
const SMART_ROUTE = "smart-route";
const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const event = (type: string, value: Record<string, unknown>): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;

function success(model: string, endpoint: string): Record<string, unknown> {
  if (endpoint === MESSAGES) {
    return {
      id: "msg_fixture", type: "message", role: "assistant", model,
      content: [{ type: "text", text: "fixture answer" }], stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    };
  }
  if (endpoint === RESPONSES) {
    return {
      id: "resp_fixture", object: "response", model, status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "fixture answer" }] }],
    };
  }
  return {
    id: "chatcmpl_fixture", object: "chat.completion", model,
    choices: [{ index: 0, message: { role: "assistant", content: "fixture answer" }, finish_reason: "stop" }],
  };
}

function successStream(model: string, endpoint: string): string {
  if (endpoint === RESPONSES) {
    return event("response.created", { response: { id: "resp_fixture", status: "in_progress", model } }) +
      event("response.output_text.delta", { delta: "fixture answer", output_index: 0, content_index: 0 }) +
      event("response.completed", { response: success(model, endpoint) });
  }
  if (endpoint === MESSAGES) {
    return event("message_start", { message: { id: "msg_fixture", type: "message", role: "assistant", model, content: [], stop_reason: null } }) +
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "fixture answer" } }) +
      event("content_block_stop", { index: 0 }) +
      event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }) +
      event("message_stop", {});
  }
  return frame({ id: "chatcmpl_fixture", model, choices: [{ index: 0, delta: { content: "fixture answer" }, finish_reason: null }] }) +
    frame({ id: "chatcmpl_fixture", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    "data: [DONE]\n\n";
}

function requestBody(endpoint: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  if (endpoint === RESPONSES) {
    return {
      model: SMART_ROUTE,
      instructions: "Keep all earlier tool results and answer in Chinese.",
      input: [
        { role: "user", content: "Read the fixture before answering." },
        { type: "function_call", call_id: "call_fixture", name: "read_fixture", arguments: '{"path":"fixture.txt"}' },
        { type: "function_call_output", call_id: "call_fixture", output: "fixture contents: 你好" },
        { role: "user", content: "Now explain the result." },
      ],
      tools: [{ type: "function", name: "read_fixture", parameters: { type: "object", properties: { path: { type: "string" } } } }],
      tool_choice: "auto",
      max_output_tokens: 512,
      metadata: { fixture: "preserve-me" },
      ...extra,
    };
  }
  return {
    model: SMART_ROUTE,
    messages: [
      { role: "system", content: "Keep all earlier tool results and answer in Chinese." },
      { role: "user", content: "Read the fixture before answering." },
      { role: "assistant", content: null, tool_calls: [{ id: "call_fixture", type: "function", function: { name: "read_fixture", arguments: '{"path":"fixture.txt"}' } }] },
      { role: "tool", tool_call_id: "call_fixture", content: "fixture contents: 你好" },
      { role: "user", content: "Now explain the result." },
    ],
    tools: [{ type: "function", function: { name: "read_fixture", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
    tool_choice: "auto",
    temperature: 0.2,
    max_tokens: 512,
    metadata: { fixture: "preserve-me" },
    ...extra,
  };
}

async function harness(t: TestContext, headersTimeoutMs?: number, env: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "coding-hub-smart-route-"));
  const calls: EngineCall[] = [];
  const scripts = new Map<string, (call: EngineCall) => EngineResponse>();
  const engines: Array<ReturnType<typeof Fastify>> = [];
  let running: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => {
    bindWitnessStore(null);
    clearStreamUnstable();
    clearTurnCapWitness();
    try {
      await running?.close();
    } finally {
      await Promise.all(engines.map((engine) => engine.close()));
      rmSync(directory, { recursive: true, force: true });
    }
  });
  clearStreamUnstable();
  clearTurnCapWitness();
  // Use the production bootstrap and routes without starting background jobs.
  t.mock.method(PlatformService.prototype, "start", async () => {});
  const ports = {} as Record<Engine, number>;
  for (const engine of ["magpie", "agent2api"] as const) {
    const app = Fastify({ logger: false });
    engines.push(app);
    app.get("/v1/models", async () => ({
      data: MODELS.map((model) => ({ id: engine === "magpie" ? `fixture/${model}` : model, kind: "chat" })),
    }));
    for (const endpoint of [CHAT, RESPONSES, MESSAGES]) {
      app.post(endpoint, async (request, reply) => {
        const call: EngineCall = { engine, endpoint, body: request.body as Record<string, unknown> };
        calls.push(call);
        const scripted = scripts.get(`${engine}/${String(call.body.model)}`)?.(call);
        const response = scripted ?? (call.body.stream
          ? { body: successStream(String(call.body.model), endpoint), sse: true }
          : { body: success(String(call.body.model), endpoint) });
        if (response.headersFirst) {
          reply.hijack();
          reply.raw.writeHead(response.status ?? 200, { "content-type": response.sse ? "text/event-stream" : "application/json" });
          reply.raw.flushHeaders();
          await delay(response.delayMs ?? 0);
          reply.raw.end(response.sse ? response.body as string : JSON.stringify(response.body));
          return reply;
        }
        if (response.delayMs) await delay(response.delayMs);
        reply.code(response.status ?? 200);
        if (response.sse) reply.type("text/event-stream");
        return reply.send(response.body);
      });
    }
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("fixture engine did not bind");
    ports[engine] = address.port;
  }
  running = await startServer({
    PLATFORM_DATA_DIR: directory,
    PLATFORM_ENGINES_DIR: join(directory, "absent-engines"),
    PLATFORM_UI_DIR: join(directory, "absent-ui"),
    PLATFORM_HOST: "127.0.0.1",
    PLATFORM_PORT: "0",
    MAGPIE_GATEWAY_PORT: String(ports.magpie),
    MAGPIE_WEB_PORT: String(ports.magpie),
    AGENT2API_PORT: String(ports.agent2api),
    PLATFORM_CASCADE_MODE: "failover",
    PLATFORM_ROUTING_POLICY: "off",
    ...(headersTimeoutMs ? { PLATFORM_SMART_ROUTE_HEADERS_TIMEOUT_MS: String(headersTimeoutMs) } : {}),
    ...env,
  });
  const { service, address } = running;
  service.store.setDefaultEngine("magpie");
  const client = service.store.createToken("isolated-http-fixture");
  const post = (
    endpoint: string,
    body: Record<string, unknown>,
    token = client.token,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> => fetch(`${address}/gw${endpoint}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const audit = async (after = -1): Promise<AuditRow[]> => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const rows = service.store.db.prepare(
        "SELECT token_id, engine, model, status, stream FROM gateway_requests ORDER BY rowid",
      ).all() as unknown as AuditRow[];
      if (after < 0 || rows.length > after) return rows.map((row) => ({ ...row }));
      await delay(10);
    }
    throw new Error("gateway did not finish its SQLite audit write");
  };
  const script = (engine: Engine, model: string, response: EngineResponse | ((call: EngineCall) => EngineResponse)): void => {
    scripts.set(`${engine}/${model}`, typeof response === "function" ? response : () => response);
  };
  /**
   * Seed recent 2xx evidence for `models` through the agent2api pool (bare
   * names), leaving the magpie side without successes.
   */
  const seed = async (models: string[] = [ALTERNATIVE, SLOW_MODEL]): Promise<number> => {
    for (const model of models) {
      const response = await post(CHAT, { model: `pool/${model}`, messages: [{ role: "user", content: "seed recent success" }] });
      assert.equal(response.status, 200);
      await response.text();
    }
    const rows = await audit();
    assert.equal(rows.length, models.length);
    calls.length = 0;
    return rows.length;
  };
  const seedSpeeds = (speeds: Array<{ model: string; tokensPerSecond: number }>): void => {
    const engineDirectory = join(directory, "engines", "agent2api");
    mkdirSync(engineDirectory, { recursive: true });
    const db = new DatabaseSync(join(engineDirectory, "agent2api.db"));
    try {
      db.exec(`
        CREATE TABLE requests (
          ts INTEGER NOT NULL, account_id TEXT NOT NULL, model TEXT NOT NULL,
          status INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
          first_response_ms INTEGER NOT NULL, completion_tokens INTEGER NOT NULL
        );
      `);
      const insert = db.prepare(
        "INSERT INTO requests (ts, account_id, model, status, duration_ms, first_response_ms, completion_tokens) " +
          "VALUES (?, ?, ?, 200, ?, 100, 100)",
      );
      for (const { model, tokensPerSecond } of speeds) {
        for (let sample = 0; sample < 5; sample++) {
          insert.run(Date.now() - 1_000, "fixture-account", model, 100 + 100_000 / tokensPerSecond);
        }
      }
    } finally {
      db.close();
    }
  };
  const refreshEligibility = async (models: string[]): Promise<void> => {
    t.mock.method(service.adapters.agent2api, "accountRecords", async () => [
      { id: "fixture-account", provider: "fixture", name: "fixture-account", enabled: true },
    ]);
    t.mock.method(service.adapters.agent2api, "routingQueue", async () => ({
      ordered: [{ id: "fixture-account", provider: "fixture", state: "ok" }],
      blocked: [],
    }));
    await service.recommendationEngine.refreshEligibility(models);
  };
  let smartSelectionCalls = 0;
  const delaySmartSelection = (milliseconds: number): void => {
    const original = service.smartRouteCandidates.bind(service);
    t.mock.method(service, "smartRouteCandidates", async (...args: Parameters<PlatformService["smartRouteCandidates"]>) => {
      smartSelectionCalls += 1;
      await delay(milliseconds);
      return original(...args);
    });
  };
  return {
    service, client, calls, script, seed, seedSpeeds, refreshEligibility, delaySmartSelection,
    smartSelectionCount: () => smartSelectionCalls, post, audit, app: running.app,
  };
}

function assertSmartRouteHeaders(response: Response, resolved: string, fallback = false): void {
  assert.equal(response.headers.get("x-platform-smart-route"), "true");
  assert.equal(decodeURIComponent(response.headers.get("x-platform-requested-model") ?? ""), SMART_ROUTE);
  assert.equal(decodeURIComponent(response.headers.get("x-platform-resolved-model") ?? ""), resolved);
  assert.equal(response.headers.get("x-platform-model-fallback"), fallback ? "true" : null);
  assert.match(response.headers.get("access-control-expose-headers") ?? "", /x-platform-smart-route/);
  assert.match(response.headers.get("access-control-expose-headers") ?? "", /x-platform-resolved-model/);
}

for (const endpoint of [CHAT, RESPONSES]) {
  test(`Smart-route ${endpoint}: selects a recently proven top-40 release, not the configured target`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed([ALTERNATIVE]);
    // A stored smart-route rule exists but must be ignored by the built-in.
    const rule = h.service.store.upsertRoute({ pattern: SMART_ROUTE, engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
    h.script("agent2api", ORIGINAL, { status: 503, body: { error: { message: "configured target unavailable", type: "server_error" } } });
    const body = requestBody(endpoint);
    const response = await h.post(endpoint, body);
    assert.equal(response.status, 200);
    assertSmartRouteHeaders(response, `agent2api/${ALTERNATIVE}`);
    assert.deepEqual(await response.json(), success(ALTERNATIVE, endpoint));
    assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [`agent2api/${ALTERNATIVE}`]);
    for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: 0,
    }]);
    const rules = h.service.store.listRoutes().filter((entry) => entry.id === rule.id);
    assert.equal(rules.length, 1);
    assert.equal(rules[0]?.targetModel, ORIGINAL);
    assert.equal(rules[0]?.enabled, true);
  });

  test(`Smart-route ${endpoint} SSE: dynamic selection streams with smart-route headers and full tool history`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed([ALTERNATIVE]);
    h.service.store.upsertRoute({ pattern: SMART_ROUTE, engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
    const body = requestBody(endpoint, { stream: true });
    const response = await h.post(endpoint, body);
    assert.equal(response.status, 200);
    assertSmartRouteHeaders(response, `agent2api/${ALTERNATIVE}`);
    assert.equal(await response.text(), successStream(ALTERNATIVE, endpoint));
    assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [`agent2api/${ALTERNATIVE}`]);
    for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: 1,
    }]);
  });

  test(`Smart-route ${endpoint}: measured speed outranks capability rank`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    // Both releases have recent 2xx evidence and neither is penalized. Claude
    // ranks 7 and kimi ranks 12, but kimi's measured 200 token/s beats 20 token/s.
    const before = await h.seed([SLOW_MODEL, ALTERNATIVE]);
    h.seedSpeeds([
      { model: ALTERNATIVE, tokensPerSecond: 20 },
      { model: SLOW_MODEL, tokensPerSecond: 200 },
    ]);
    await h.refreshEligibility([SLOW_MODEL, ALTERNATIVE]);
    const body = requestBody(endpoint);
    const response = await h.post(endpoint, body);
    assert.equal(response.status, 200);
    assertSmartRouteHeaders(response, `agent2api/${SLOW_MODEL}`);
    assert.deepEqual(await response.json(), success(SLOW_MODEL, endpoint));
    assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [`agent2api/${SLOW_MODEL}`]);
    for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "agent2api", model: SLOW_MODEL, status: 200, stream: 0,
    }]);
  });

  test(`Smart-route ${endpoint}: lazy fallback after safe failure keeps the release-pinned cascade`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed([ALTERNATIVE, SLOW_MODEL]);
    h.service.store.upsertRoute({ pattern: SMART_ROUTE, engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
    h.script("agent2api", ALTERNATIVE, { status: 503, body: { error: { message: "fixture selected model unavailable", type: "server_error" } } });
    h.script("magpie", `fixture/${ALTERNATIVE}`, { status: 503, body: { error: { message: "fixture selected model unavailable", type: "server_error" } } });
    const body = requestBody(endpoint);
    const response = await h.post(endpoint, body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), success(SLOW_MODEL, endpoint));
    assertSmartRouteHeaders(response, `agent2api/${SLOW_MODEL}`, true);
    assert.equal(response.headers.get("x-platform-fallback-reason"), "recent-success");
    const targets = h.calls.map(({ engine, body }) => `${engine}/${body.model}`);
    // Same-model engine cascade runs first, then the lazy alternative loads.
    // The failure-fallback source is the chosen actual model, so the
    // alternative is a different release (kimi, never a gpt-5.3 replay) — the
    // contract forbids replaying the alias on an engine of the same release,
    // which here would mean dispatching the configured ORIGINAL target.
    assert.deepEqual(targets, [`agent2api/${ALTERNATIVE}`, `magpie/fixture/${ALTERNATIVE}`, `agent2api/${SLOW_MODEL}`]);
    assert.ok(!targets.includes(`agent2api/${ORIGINAL}`), "configured smart-route target must never be dispatched");
    for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "agent2api", model: SLOW_MODEL, status: 200, stream: 0,
    }]);
  });

  test(`Smart-route ${endpoint}: HTTP 402 skips slow account rotation and loads an alternate model`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    await h.seed([ALTERNATIVE, SLOW_MODEL]);
    h.script("agent2api", ALTERNATIVE, { status: 402, body: { error: { message: "insufficient credits" } } });
    h.script("magpie", `fixture/${ALTERNATIVE}`, { status: 402, body: { error: { message: "insufficient credits" } } });
    const response = await h.post(endpoint, requestBody(endpoint));
    assert.equal(response.status, 200);
    assertSmartRouteHeaders(response, `agent2api/${SLOW_MODEL}`, true);
    assert.equal(response.headers.get("x-platform-fallback-reason"), "recent-success");
    assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [
      `agent2api/${ALTERNATIVE}`, `magpie/fixture/${ALTERNATIVE}`, `agent2api/${SLOW_MODEL}`,
    ]);
    await response.text();
  });
}

test("Smart-route chat JSON: penalized selection is bypassed before dispatch", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE, SLOW_MODEL]);
  h.service.noteEngineFailure(modelKey(ALTERNATIVE), "agent2api");
  h.script("agent2api", ALTERNATIVE, { status: 503, body: { error: { message: "must not be dispatched", type: "server_error" } } });
  const response = await h.post(CHAT, requestBody(CHAT));
  assert.equal(response.status, 200);
  assertSmartRouteHeaders(response, `agent2api/${SLOW_MODEL}`);
  assert.deepEqual(await response.json(), success(SLOW_MODEL, CHAT));
  assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [`agent2api/${SLOW_MODEL}`]);
  assert.deepEqual((await h.audit()).at(-1), {
    token_id: h.client.record.id, engine: "agent2api", model: SLOW_MODEL, status: 200, stream: 0,
  });
});

test("Smart-route: no evidence-backed candidate is a 503 without forwarding", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  h.service.store.upsertRoute({ pattern: SMART_ROUTE, engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
  const response = await h.post(CHAT, requestBody(CHAT));
  assert.equal(response.status, 503);
  assert.equal(h.calls.length, 0);
  assert.equal(response.headers.get("x-platform-smart-route"), null);
  const result = await response.json() as { error: { code: string } };
  assert.equal(result.error.code, "smart_route_unavailable");
  const rows = await h.audit().catch(() => [] as AuditRow[]);
  assert.equal(rows.length, 0);
});

for (const unsupported of [
  {
    name: "stateful Responses previous_response_id",
    endpoint: RESPONSES,
    extra: { previous_response_id: "resp_existing" },
  },
  {
    name: "multimodal image input",
    endpoint: CHAT,
    extra: {},
    replace: {
      messages: [
        { role: "user", content: [{ type: "text", text: "describe" }, { type: "image_url", image_url: { url: "data:image/png;base64,xxx" } }] },
      ],
    },
  },
  {
    name: "non-function tool type",
    endpoint: CHAT,
    extra: {},
    replace: {
      tools: [{ type: "web_search" }],
    },
  },
]) {
  test(`Smart-route guard: ${unsupported.name} fails 400 without forwarding`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed([ALTERNATIVE]);
    h.service.store.upsertRoute({ pattern: SMART_ROUTE, engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
    const base = requestBody(unsupported.endpoint, unsupported.extra);
    const body = unsupported.replace ? { ...base, ...unsupported.replace } : base;
    const response = await h.post(unsupported.endpoint, body);
    assert.equal(response.status, 400);
    assert.equal(h.calls.length, 0);
    assert.equal(response.headers.get("x-platform-smart-route"), null);
    const result = await response.json() as { error: { code: string } };
    assert.equal(result.error.code, "unsupported_smart_route");
    // 400 without forwarding never writes an audit row.
    assert.equal((await h.audit(-1)).length, before);
  });
}

test("Smart-route: explicit pool prefix is never treated as the built-in alias", { timeout: 20_000 }, async (t) => {
  // Strict pinning isolates the alias question from explicit-model continuity.
  const h = await harness(t, undefined, { PLATFORM_EXPLICIT_MODEL_CONTINUITY: "0" });
  const before = await h.seed([ALTERNATIVE]);
  h.service.store.upsertRoute({ pattern: SMART_ROUTE, engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
  // Whatever the engine answers for the literal "smart-route" model is passed
  // through unchanged; the prefix never triggers dynamic selection or a model
  // change, even with a proven alternative available.
  h.script("agent2api", SMART_ROUTE, { status: 401, body: { error: { message: "Incorrect API key", type: "authentication_error" } } });
  const body = { ...requestBody(CHAT), model: `pool/${SMART_ROUTE}` };
  const response = await h.post(CHAT, body);
  assert.ok([401, 502, 503].includes(response.status), `unexpected status ${response.status}`);
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  assert.equal(response.headers.get("x-platform-smart-route"), null);
  assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [`agent2api/${SMART_ROUTE}`]);
  for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
  await response.text();
  assert.equal((await h.audit(before)).length, before + 1);
});

test("Smart-route: explicit magpie prefix is never treated as the built-in alias", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const before = await h.seed([ALTERNATIVE]);
  h.service.store.upsertRoute({ pattern: SMART_ROUTE, engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
  const body = { ...requestBody(CHAT), model: `magpie/${SMART_ROUTE}` };
  const response = await h.post(CHAT, body);
  // The prefix pins magpie with the literal model id; no dynamic selection,
  // no fallback, and the engine's own answer (here a fixture 200) is passed
  // through untouched.
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  assert.equal(response.headers.get("x-platform-smart-route"), null);
  assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [`magpie/${SMART_ROUTE}`]);
  for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
  await response.text();
  assert.equal((await h.audit(before)).length, before + 1);
});

// ---------------------------------------------------------------------------
// Subagent fitness: Anthropic Messages, per-conversation model pin, tiers,
// reliability demotion and collision-free session identity.
// ---------------------------------------------------------------------------

function messagesBody(task: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: SMART_ROUTE,
    system: [{ type: "text", text: "You are a coding subagent." }],
    messages: [{ role: "user", content: [{ type: "text", text: task }] }],
    tools: [{ name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
    max_tokens: 512,
    ...extra,
  };
}

/** The next turn of a Messages conversation: same opening, plus a tool round. */
function nextTurn(first: Record<string, unknown>): Record<string, unknown> {
  const messages = first.messages as unknown[];
  return {
    ...first,
    messages: [
      ...messages,
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file contents" }] },
    ],
  };
}

async function seedMore(h: Awaited<ReturnType<typeof harness>>, model: string): Promise<void> {
  const response = await h.post(CHAT, { model: `pool/${model}`, messages: [{ role: "user", content: `seed ${model}` }] });
  assert.equal(response.status, 200);
  await response.text();
  h.calls.length = 0;
}

test("Smart-route /v1/messages: Anthropic subagent request is routed with tools and history intact", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const before = await h.seed([ALTERNATIVE]);
  const body = nextTurn(messagesBody("Read a.ts"));
  const response = await h.post(MESSAGES, body);
  assert.equal(response.status, 200);
  assertSmartRouteHeaders(response, `agent2api/${ALTERNATIVE}`);
  assert.deepEqual(await response.json(), success(ALTERNATIVE, MESSAGES));
  assert.deepEqual(h.calls.map(({ engine, endpoint, body }) => `${engine}${endpoint}/${body.model}`), [`agent2api${MESSAGES}/${ALTERNATIVE}`]);
  assert.deepEqual(h.calls[0]?.body, { ...body, model: ALTERNATIVE });
  assert.equal((await h.audit(before)).length, before + 1);
});

test("Smart-route /v1/messages guard: server tools and images fail 400 without forwarding", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE]);
  for (const body of [
    messagesBody("search", { tools: [{ type: "web_search_20250305", name: "web_search" }] }),
    messagesBody("look", { messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "xx" } }] }] }),
  ]) {
    const response = await h.post(MESSAGES, body);
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "unsupported_smart_route");
  }
  assert.equal(h.calls.length, 0);
});

test("Smart-route: a conversation keeps its model while a new conversation selects an eligible candidate", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE]);
  const first = messagesBody("Refactor routing-policy.ts");
  const turn1 = await h.post(MESSAGES, first);
  assert.equal(turn1.status, 200);
  assertSmartRouteHeaders(turn1, `agent2api/${ALTERNATIVE}`);
  await turn1.text();
  await seedMore(h, "gemini-4-neon");
  const fresh = await h.post(MESSAGES, messagesBody("Write tests for gateway.ts"));
  const freshTarget = decodeURIComponent(fresh.headers.get("x-platform-resolved-model") ?? "");
  assert.ok([`agent2api/${ALTERNATIVE}`, "agent2api/gemini-4-neon"].includes(freshTarget));
  await fresh.text();
  // The running conversation stays on the model that holds its context.
  const turn2 = await h.post(MESSAGES, nextTurn(first));
  assert.equal(turn2.status, 200);
  assertSmartRouteHeaders(turn2, `agent2api/${ALTERNATIVE}`);
  await turn2.text();
  assert.deepEqual(h.calls.map(({ body }) => body.model), [freshTarget.split("/").at(-1), ALTERNATIVE]);
});

test("Smart-route: the pin follows the model that actually answered after a fallback", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE, SLOW_MODEL]);
  // A rate limit moves the turn to another model without putting the original
  // on the 60 s engine cooldown, so turn 2 really has both models available.
  const unavailable = { status: 429, body: { error: { message: "Upstream rate limit exceeded, please retry later", type: "rate_limit_error" } } };
  h.script("agent2api", ALTERNATIVE, unavailable);
  h.script("magpie", `fixture/${ALTERNATIVE}`, unavailable);
  const first = requestBody(CHAT);
  const turn1 = await h.post(CHAT, first);
  assertSmartRouteHeaders(turn1, `agent2api/${SLOW_MODEL}`, true);
  await turn1.text();
  // The original model recovers, but the conversation now lives on kimi.
  h.script("agent2api", ALTERNATIVE, (call) => ({ body: success(String(call.body.model), CHAT) }));
  h.script("magpie", `fixture/${ALTERNATIVE}`, (call) => ({ body: success(String(call.body.model), CHAT) }));
  h.calls.length = 0;
  const messages = first.messages as unknown[];
  const turn2 = await h.post(CHAT, { ...first, messages: [...messages, { role: "assistant", content: "done" }, { role: "user", content: "next" }] });
  assertSmartRouteHeaders(turn2, `agent2api/${SLOW_MODEL}`);
  await turn2.text();
  assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [`agent2api/${SLOW_MODEL}`]);
});

test("Smart-route: strong request profiles capability while a simple request stays speed-first", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([SLOW_MODEL, ALTERNATIVE]);
  h.seedSpeeds([
    { model: ALTERNATIVE, tokensPerSecond: 20 },
    { model: SLOW_MODEL, tokensPerSecond: 200 },
  ]);
  await h.refreshEligibility([SLOW_MODEL, ALTERNATIVE]);
  const strong = await h.post(CHAT, requestBody(CHAT));
  assert.equal(strong.status, 200);
  assertSmartRouteHeaders(strong, `agent2api/${SLOW_MODEL}`);
  assert.match(strong.headers.get("x-platform-route-profile") ?? "", /^strong;/);
  await strong.text();
  const fast = await h.post(CHAT, { model: SMART_ROUTE, messages: [{ role: "user", content: "another conversation" }] });
  assertSmartRouteHeaders(fast, `agent2api/${SLOW_MODEL}`);
  assert.match(fast.headers.get("x-platform-route-profile") ?? "", /^fast;reason=simple;/);
  await fast.text();
});

test("Smart-route: concurrent fast and strong profiles keep independent first selections", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE, QWEN_MODEL]);
  h.seedSpeeds([
    { model: ALTERNATIVE, tokensPerSecond: 10 },
    { model: QWEN_MODEL, tokensPerSecond: 100 },
  ]);
  await h.refreshEligibility([ALTERNATIVE, QWEN_MODEL]);
  h.delaySmartSelection(25);
  const headers = { "x-session-id": "profile-race" };
  const strongPromise = h.post(CHAT, requestBody(CHAT), h.client.token, headers);
  await delay(5);
  const fastPromise = h.post(CHAT, {
    model: SMART_ROUTE,
    messages: [{ role: "user", content: "short question" }],
  }, h.client.token, headers);
  const [strong, fast] = await Promise.all([strongPromise, fastPromise]);
  assert.equal(strong.status, 200);
  assert.equal(fast.status, 200);
  assertSmartRouteHeaders(strong, `agent2api/${ALTERNATIVE}`);
  assertSmartRouteHeaders(fast, `agent2api/${QWEN_MODEL}`);
  assert.match(strong.headers.get("x-platform-route-profile") ?? "", /^strong;/);
  assert.match(fast.headers.get("x-platform-route-profile") ?? "", /^fast;/);
  await Promise.all([strong.text(), fast.text()]);
});

test("Smart-route: concurrent independent sessions reserve the selected model before peer lookup", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE]);
  const magpieSeed = await h.post(CHAT, {
    model: `magpie/fixture/${ALTERNATIVE}`,
    messages: [{ role: "user", content: "seed magpie release" }],
  });
  assert.equal(magpieSeed.status, 200);
  await magpieSeed.text();
  h.calls.length = 0;
  h.delaySmartSelection(25);
  h.script("agent2api", ALTERNATIVE, (call) => ({
    body: success(String(call.body.model), CHAT), delayMs: 200,
  }));
  h.script("magpie", `fixture/${ALTERNATIVE}`, (call) => ({
    body: success(String(call.body.model), CHAT), delayMs: 200,
  }));
  const first = h.post(CHAT, {
    model: SMART_ROUTE, messages: [{ role: "user", content: "burst A" }],
  }, h.client.token, { "x-session-id": "independent-burst-a" });
  await delay(5);
  const second = h.post(CHAT, {
    model: SMART_ROUTE, messages: [{ role: "user", content: "burst B" }],
  }, h.client.token, { "x-session-id": "independent-burst-b" });
  const responses = await Promise.all([first, second]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assertSmartRouteHeaders(response, decodeURIComponent(response.headers.get("x-platform-resolved-model") ?? ""));
  }
  const selected = responses.map((response) => decodeURIComponent(response.headers.get("x-platform-resolved-model") ?? ""));
  assert.notEqual(selected[0], selected[1], "same-release burst should see the first in-flight exact-model reservation");
  await Promise.all(responses.map((response) => response.text()));
});

test("Smart-route: concurrent same-tier requests with and without tools do not share ranking", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE]);
  h.delaySmartSelection(25);
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }];
  const plainByTokens = new Map<number, Record<string, unknown>>();
  for (let length = 0; length < 8192; length++) {
    const plain = {
      model: SMART_ROUTE, reasoning_effort: "high",
      messages: [{ role: "user", content: "x".repeat(length) }],
    };
    const tokens = estimatePromptTokens(plain);
    if (!plainByTokens.has(tokens)) plainByTokens.set(tokens, plain);
  }
  let noTools: Record<string, unknown> | null = null;
  let withTools: Record<string, unknown> | null = null;
  for (let length = 0; length < 8192 && !noTools; length++) {
    const toolRequest = {
      model: SMART_ROUTE, reasoning_effort: "high",
      messages: [{ role: "user", content: "x".repeat(length) }], tools,
    };
    const matchingPlain = plainByTokens.get(estimatePromptTokens(toolRequest));
    if (matchingPlain) {
      noTools = matchingPlain;
      withTools = toolRequest;
    }
  }
  assert.ok(noTools && withTools, "fixtures must have the same estimated prompt length");
  const promptTokens = estimatePromptTokens(noTools);
  assert.equal(estimatePromptTokens(withTools), promptTokens);
  const headers = { "x-session-id": "tool-profile-race" };
  const plainPromise = h.post(CHAT, noTools, h.client.token, headers);
  await delay(5);
  const toolPromise = h.post(CHAT, withTools, h.client.token, headers);
  const [plain, toolRequest] = await Promise.all([plainPromise, toolPromise]);
  assert.equal(plain.status, 200);
  assert.equal(toolRequest.status, 200);
  assert.match(plain.headers.get("x-platform-route-profile") ?? "", /^strong;reason=effort-high;/);
  assert.match(toolRequest.headers.get("x-platform-route-profile") ?? "", /^strong;reason=effort-high;/);
  assert.equal(h.smartSelectionCount(), 2, "tool capability is an independent selection input");
  await Promise.all([plain.text(), toolRequest.text()]);
});

test("Smart-route: a release that mostly failed for clients is demoted below a weaker healthy one", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE, SLOW_MODEL]);
  // 1 success (from seed) + 10 availability failures in the window.
  for (let index = 0; index < 10; index++) {
    h.service.store.recordGatewayRequest({
      ts: Date.now() - 1_000, tokenId: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 503, ms: 10, stream: false,
    });
  }
  const response = await h.post(CHAT, requestBody(CHAT));
  assert.equal(response.status, 200);
  assert.equal(decodeURIComponent(response.headers.get("x-platform-resolved-model") ?? ""), `agent2api/${SLOW_MODEL}`);
  await response.text();
});

test("Session key: whole opening identifies a conversation; boilerplate and cache markers do not", () => {
  const boilerplate = { role: "system", content: "You are a coding agent. ".repeat(600) };
  const a = [boilerplate, { role: "user", content: "重构 routing-policy.ts" }];
  const b = [boilerplate, { role: "user", content: "给 gateway.ts 补测试" }];
  assert.notEqual(stableSessionKey(a), stableSessionKey(b));
  // Later turns keep the key.
  assert.equal(stableSessionKey(a), stableSessionKey([...a, { role: "assistant", content: "ok" }, { role: "user", content: "next" }]));
  // Codex-style opening: environment first, the task second, both before any output.
  const env = { role: "user", content: [{ type: "input_text", text: "<environment_context>same</environment_context>" }] };
  const codexA = [env, { role: "user", content: [{ type: "input_text", text: "task A" }] }];
  const codexB = [env, { role: "user", content: [{ type: "input_text", text: "task B" }] }];
  assert.notEqual(stableSessionKey(codexA), stableSessionKey(codexB));
  assert.equal(stableSessionKey(codexA), stableSessionKey([...codexA, { type: "function_call", call_id: "c", name: "x", arguments: "{}" }]));
  // Anthropic moves cache_control to the newest block each turn.
  const marked = [{ role: "user", content: [{ type: "text", text: "task", cache_control: { type: "ephemeral" } }] }];
  const unmarked = [{ role: "user", content: [{ type: "text", text: "task" }] }];
  assert.equal(stableSessionKey(marked), stableSessionKey([...unmarked, { role: "assistant", content: "ok" }]));
  assert.equal(stableSessionKey([]), null);
  assert.equal(stableSessionKey([{ role: "assistant", content: "x" }]), null);
  // Explicit identities win, in order: header, then prompt_cache_key.
  assert.equal(requestSessionKey(" client-1 ", { prompt_cache_key: "conv-1", messages: a }), "client-1");
  assert.equal(requestSessionKey(undefined, { prompt_cache_key: "conv-1", messages: a }), "conv-1");
  assert.equal(requestSessionKey(undefined, { messages: a }), stableSessionKey(a));
  // Derived identity also includes protocol context: same visible messages with
  // different system/instructions/tools must not share a persisted smart pin.
  const sameMessages = [{ role: "user", content: "same" }];
  assert.notEqual(
    requestSessionKey(undefined, { system: "policy A", messages: sameMessages }),
    requestSessionKey(undefined, { system: "policy B", messages: sameMessages }),
  );
  assert.notEqual(
    requestSessionKey(undefined, { instructions: "task A", input: sameMessages }),
    requestSessionKey(undefined, { instructions: "task B", input: sameMessages }),
  );
  assert.notEqual(
    requestSessionKey(undefined, { messages: sameMessages, tools: [{ name: "read" }] }),
    requestSessionKey(undefined, { messages: sameMessages, tools: [{ name: "write" }] }),
  );
});

test("Smart-route: the conversation pin survives a gateway restart and expired pins are pruned", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE]);
  const first = messagesBody("Long-running refactor");
  const turn1 = await h.post(MESSAGES, first);
  assertSmartRouteHeaders(turn1, `agent2api/${ALTERNATIVE}`);
  await turn1.text();
  const pins = (): Array<{ key: string; value: string }> => h.service.store.db.prepare(
    "SELECT key, value FROM kv WHERE key LIKE 'gateway:smart-pin:%'",
  ).all() as unknown as Array<{ key: string; value: string }>;
  assert.equal(pins().length, 1);
  // The persisted record holds the target and expiry only, never the client session id or content.
  assert.deepEqual(Object.keys(JSON.parse(pins()[0]!.value)).sort(), ["engine", "expiresAt", "model"]);
  assert.doesNotMatch(pins()[0]!.key + pins()[0]!.value, /Long-running|refactor/);
  await seedMore(h, "gemini-4-neon");
  h.seedSpeeds([
    { model: "gemini-4-neon", tokensPerSecond: 200 },
    { model: ALTERNATIVE, tokensPerSecond: 20 },
  ]);
  forgetSessionTargets(h.service);
  const turn2 = await h.post(MESSAGES, nextTurn(first));
  assertSmartRouteHeaders(turn2, `agent2api/${ALTERNATIVE}`);
  await turn2.text();
  // Expired and malformed pins go; a live one stays.
  h.service.store.kvSet("gateway:smart-pin:expired", JSON.stringify({ engine: "agent2api", model: "x", expiresAt: Date.now() - 1 }));
  h.service.store.kvSet("gateway:smart-pin:broken", "{");
  assert.equal(pruneSessionPins(h.service.store.db), 2);
  assert.equal(pins().length, 1);
  // A forgotten in-memory pin with an expired kv record is not revived.
  const [live] = pins();
  h.service.store.kvSet(live!.key, JSON.stringify({ ...JSON.parse(live!.value), expiresAt: Date.now() - 1 }));
  forgetSessionTargets(h.service);
  const turn3 = await h.post(MESSAGES, nextTurn(first));
  assertSmartRouteHeaders(turn3, `agent2api/${ALTERNATIVE}`);
  await turn3.text();
});


test("Smart-route: header timeout skips a hung model, penalizes it and keeps the successful fallback pin", { timeout: 20_000 }, async (t) => {
  const h = await harness(t, 100);
  await h.seed([ALTERNATIVE, SLOW_MODEL]);
  const hung = { body: success(ALTERNATIVE, CHAT), delayMs: 500 };
  h.script("agent2api", ALTERNATIVE, hung);
  h.script("magpie", `fixture/${ALTERNATIVE}`, hung);
  const started = Date.now();
  const r = await h.post(CHAT, requestBody(CHAT));
  assert.equal(r.status, 200);
  assertSmartRouteHeaders(r, `agent2api/${SLOW_MODEL}`, true);
  await r.text();
  assert.ok(Date.now() - started < 450, "must not wait for the two hung responses");
  assert.ok(h.service.enginePenalized(modelKey(ALTERNATIVE), "agent2api"));
  assert.ok(h.service.enginePenalized(modelKey(ALTERNATIVE), "magpie"));
  assert.equal(h.calls.filter(call => call.body.model === ALTERNATIVE).length, 1, "no retry of a timed-out target");
});

test("Smart-route: headers cancel the wait timer, a healthy delayed body completes", { timeout: 20_000 }, async (t) => {
  const h = await harness(t, 100);
  await h.seed([ALTERNATIVE]);
  h.script("agent2api", ALTERNATIVE, { body: success(ALTERNATIVE, CHAT), delayMs: 300, headersFirst: true });
  const r = await h.post(CHAT, requestBody(CHAT));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), success(ALTERNATIVE, CHAT));
  assertSmartRouteHeaders(r, `agent2api/${ALTERNATIVE}`);
  assert.equal(h.service.enginePenalized(modelKey(ALTERNATIVE), "agent2api"), false);
});

test("Smart-route header wait does not change explicitly named model requests", { timeout: 20_000 }, async (t) => {
  const h = await harness(t, 100);
  h.script("agent2api", ALTERNATIVE, { body: success(ALTERNATIVE, CHAT), delayMs: 300 });
  const r = await h.post(CHAT, { ...requestBody(CHAT), model: `pool/${ALTERNATIVE}` });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), success(ALTERNATIVE, CHAT));
  assert.equal(r.headers.get("x-platform-smart-route"), null);
});


test("Smart-route: provider model entitlement refusal permits fallback, not generic content refusals", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE, SLOW_MODEL]);
  const denied = { status: 400, body: { error: {
    message: `上游返回 400: model [${ALTERNATIVE}] is not allowed for user type [personal_free_user]`,
    type: "invalid_request_error", upstream_code: 11158,
  } } };
  h.script("agent2api", ALTERNATIVE, denied);
  h.script("magpie", `fixture/${ALTERNATIVE}`, denied);
  const r = await h.post(CHAT, requestBody(CHAT));
  assert.equal(r.status, 200);
  assertSmartRouteHeaders(r, `agent2api/${SLOW_MODEL}`, true);
  await r.text();
  assert.equal(h.calls.length, 3);
});

test("Smart-route: an agent turn takes the strong tier and a short question the fast tier", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([SLOW_MODEL, ALTERNATIVE]);
  h.seedSpeeds([
    { model: ALTERNATIVE, tokensPerSecond: 20 },
    { model: SLOW_MODEL, tokensPerSecond: 200 },
  ]);
  await h.refreshEligibility([SLOW_MODEL, ALTERNATIVE]);
  // The Responses fixture already carries a function_call / function_call_output turn.
  const agent = await h.post(RESPONSES, requestBody(RESPONSES));
  assert.equal(agent.status, 200);
  assert.equal(decodeURIComponent(agent.headers.get("x-platform-requested-model") ?? ""), SMART_ROUTE);
  assert.equal(decodeURIComponent(agent.headers.get("x-platform-resolved-model") ?? ""), `agent2api/${SLOW_MODEL}`);
  assert.match(agent.headers.get("x-platform-route-profile") ?? "", /^strong;reason=agent-loop;prompt-tokens=\d+$/);
  assert.match(agent.headers.get("access-control-expose-headers") ?? "", /x-platform-route-profile/);
  await agent.text();
  const simple = await h.post(CHAT, { model: SMART_ROUTE, messages: [{ role: "user", content: "一句话回答：今天周几？" }] });
  assert.equal(simple.status, 200);
  assert.equal(decodeURIComponent(simple.headers.get("x-platform-resolved-model") ?? ""), `agent2api/${SLOW_MODEL}`);
  assert.match(simple.headers.get("x-platform-route-profile") ?? "", /^fast;reason=simple;prompt-tokens=\d+$/);
  await simple.text();
});

test("Smart-route: a long prompt goes to the pair already proven at that size, cache reads included", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE, SLOW_MODEL]);
  // kimi answered a 200k prompt (150k fresh + 50k cache read); claude never one this large.
  h.service.store.recordGatewayRequest({
    ts: Date.now() - 1_000, tokenId: h.client.record.id, engine: "agent2api", model: SLOW_MODEL,
    status: 200, ms: 10, stream: false, inputTokens: 150_000, cacheReadTokens: 50_000, outputTokens: 10, totalTokens: 200_010,
  });
  const long = await h.post(CHAT, { model: SMART_ROUTE, messages: [{ role: "user", content: "x".repeat(160_000) }] });
  assert.equal(long.status, 200);
  assert.equal(decodeURIComponent(long.headers.get("x-platform-resolved-model") ?? ""), `agent2api/${SLOW_MODEL}`);
  assert.match(long.headers.get("x-platform-route-profile") ?? "", /^strong;reason=long-context;prompt-tokens=4\d{4}$/);
  await long.text();
  // A short prompt in a new conversation uses the fast tier and the measured speed.
  const short = await h.post(CHAT, { model: SMART_ROUTE, messages: [{ role: "user", content: "short" }] });
  assert.equal(decodeURIComponent(short.headers.get("x-platform-resolved-model") ?? ""), `agent2api/${ALTERNATIVE}`);
  assert.match(short.headers.get("x-platform-route-profile") ?? "", /^fast;reason=simple;prompt-tokens=\d+$/);
  await short.text();
});

test("Smart-route browser sessions: CORS preflight allows the explicit session key", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const preflight = await h.app.inject({
    method: "OPTIONS", url: "/gw/v1/chat/completions",
    headers: {
      origin: "https://fixture.example",
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization,content-type,x-session-id",
    },
  });
  assert.equal(preflight.statusCode, 204);
  const allowed = String(preflight.headers["access-control-allow-headers"]).split(",").map((name) => name.trim());
  assert.ok(allowed.includes("x-session-id"));
  assert.equal(h.calls.length, 0);
});

test("Smart-route: HTTP-200 entitlement envelopes fall back, generic 200 content refusals stay terminal", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE, SLOW_MODEL]);
  const entitlement = {
    error: {
      message: `model [${ALTERNATIVE}] is not allowed for user type [personal_free_user]`,
      type: "invalid_request_error",
      upstream_code: 11158,
    },
  };
  h.script("agent2api", ALTERNATIVE, { status: 200, body: entitlement });
  h.script("magpie", `fixture/${ALTERNATIVE}`, { status: 200, body: entitlement });
  const fallback = await h.post(CHAT, requestBody(CHAT));
  assert.equal(fallback.status, 200);
  assertSmartRouteHeaders(fallback, `agent2api/${SLOW_MODEL}`, true);
  await fallback.text();
  assert.equal(h.calls.filter((call) => call.body.model === ALTERNATIVE || call.body.model === `fixture/${ALTERNATIVE}`).length, 2);

  const h2 = await harness(t);
  await h2.seed([ALTERNATIVE, SLOW_MODEL]);
  h2.script("agent2api", ALTERNATIVE, {
    status: 200,
    body: { error: { message: "content policy refusal", type: "invalid_request_error" } },
  });
  const terminal = await h2.post(CHAT, requestBody(CHAT));
  assert.equal(terminal.status, 200);
  assert.deepEqual(await terminal.json(), { error: { message: "content policy refusal", type: "invalid_request_error" } });
  assert.equal(h2.calls.filter((call) => call.body.model === ALTERNATIVE).length, 1);
});

test("Smart-route /v1/messages: successful SSE preserves Anthropic event framing and resolved headers", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([ALTERNATIVE]);
  const response = await h.post(MESSAGES, { ...messagesBody("streaming subagent"), stream: true });
  assert.equal(response.status, 200);
  assertSmartRouteHeaders(response, `agent2api/${ALTERNATIVE}`);
  const text = await response.text();
  assert.match(text, /event: message_start/);
  assert.match(text, /event: content_block_delta/);
  assert.match(text, /event: message_stop/);
  assert.equal(h.calls.filter((call) => call.endpoint === MESSAGES).length, 1);
});

test("Smart-route: an explicit pool/smart-route that fails continues as a plain model, never as the alias", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const before = await h.seed([ALTERNATIVE]);
  h.script("agent2api", SMART_ROUTE, { status: 401, body: { error: { message: "Incorrect API key", type: "authentication_error" } } });
  const response = await h.post(CHAT, { ...requestBody(CHAT), model: `pool/${SMART_ROUTE}` });
  assert.equal(response.status, 200);
  // Continuity fallback, not dynamic selection: no smart-route headers.
  assert.equal(response.headers.get("x-platform-smart-route"), null);
  assert.equal(response.headers.get("x-platform-model-fallback"), "true");
  assert.equal(h.calls[0] && `${h.calls[0].engine}/${h.calls[0].body.model}`, `agent2api/${SMART_ROUTE}`);
  await response.text();
  assert.equal((await h.audit(before)).length, before + 1);
});
