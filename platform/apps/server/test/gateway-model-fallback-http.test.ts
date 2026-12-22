import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { setTimeout as delay } from "node:timers/promises";
import { startServer } from "../src/app.js";
import { PlatformService } from "../src/service.js";
import { bindWitnessStore, clearStreamUnstable, clearTurnCapWitness, streamUnstableNow } from "../src/gateway.js";
import { MODEL_FALLBACK_LIMIT } from "../src/model-fallback.js";
import { modelKey } from "../src/engine-catalog.js";
import { ACCOUNT_MODELS_SETTINGS_KEY, ACCOUNT_MODELS_STATE_KEY, mappingAlias, resetMapping } from "../src/account-models.js";

/**
 * Real HTTP → production app/service → loopback engines → temporary SQLite.
 * Only background startup is disabled: no real engines, external sync, live
 * credentials, or production data. Candidate selection and audit writes are real.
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
}
type EngineScript = (call: EngineCall) => EngineResponse | Promise<EngineResponse>;
interface AuditRow {
  token_id: string;
  engine: Engine;
  model: string;
  status: number;
  stream: number;
}

const ORIGINAL = "gpt-5.3";
const ALTERNATIVE = "claude-sonnet-5.5";
const OTHER_MODELS = ["kimi-k3.1-pro", "gemini-4-neon"];
/** Another relay of the original release on the same engine (casa- wrapper). */
const RELAY = "casa-gpt-5.3";
const MODELS = [ORIGINAL, ALTERNATIVE, ...OTHER_MODELS, RELAY];
const APIFULI_PAUSED = "apifuli-gpt-6.3-astra";
const APIFULI_REPLACEMENT = "apifuli-gpt-6-astra";
const CHAT = "/v1/chat/completions";
const RESPONSES = "/v1/responses";
const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const event = (type: string, value: Record<string, unknown>): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;

function success(model: string, endpoint: string): Record<string, unknown> {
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
  return frame({ id: "chatcmpl_fixture", model, choices: [{ index: 0, delta: { content: "fixture answer" }, finish_reason: null }] }) +
    frame({ id: "chatcmpl_fixture", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    "data: [DONE]\n\n";
}

function requestBody(endpoint: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  if (endpoint === RESPONSES) {
    return {
      model: ORIGINAL,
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
    model: ORIGINAL,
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

async function harness(
  t: TestContext,
  env: Record<string, string> = {},
  engineModels: Partial<Record<Engine, string[]>> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "coding-hub-model-fallback-"));
  const calls: EngineCall[] = [];
  const scripts = new Map<string, EngineScript>();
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
      data: (engineModels[engine] ?? MODELS).map((model) => ({ id: engine === "magpie" ? `fixture/${model}` : model, kind: "chat" })),
    }));
    for (const endpoint of [CHAT, RESPONSES, "/v1/embeddings"]) {
      app.post(endpoint, async (request, reply) => {
        const call: EngineCall = { engine, endpoint, body: request.body as Record<string, unknown> };
        calls.push(call);
        const scripted = await scripts.get(`${engine}/${String(call.body.model)}`)?.(call);
        const response = scripted ?? (call.body.stream
          ? { body: successStream(String(call.body.model), endpoint), sse: true }
          : { body: success(String(call.body.model), endpoint) });
        reply.code(response.status ?? 200);
        if (response.sse) reply.type("text/event-stream");
        if (response.body && typeof response.body === "object" && "__chunks" in response.body) {
          const fixture = response.body as { __chunks: string[]; delayMs?: number; hang?: boolean };
          reply.hijack();
          reply.raw.writeHead(response.status ?? 200, { "content-type": "text/event-stream" });
          fixture.__chunks.forEach((chunk, index) => setTimeout(() => {
            if (reply.raw.destroyed) return;
            reply.raw.write(chunk);
            if (!fixture.hang && index === fixture.__chunks.length - 1) reply.raw.end();
          }, (fixture.delayMs ?? 5) * (index + 1)));
          return;
        }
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
    ...env,
  });
  const { service, address } = running;
  service.store.setDefaultEngine("magpie");
  const client = service.store.createToken("isolated-http-fixture");
  const post = (endpoint: string, body: Record<string, unknown>, token = client.token): Promise<Response> => fetch(`${address}/gw${endpoint}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const audit = async (after = 0): Promise<AuditRow[]> => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const rows = service.store.db.prepare(
        "SELECT token_id, engine, model, status, stream FROM gateway_requests ORDER BY rowid",
      ).all() as unknown as AuditRow[];
      if (rows.length > after) return rows.map((row) => ({ ...row }));
      await delay(10);
    }
    throw new Error("gateway did not finish its SQLite audit write");
  };
  const script = (engine: Engine, model: string, response: EngineResponse | EngineScript): void => {
    scripts.set(`${engine}/${model}`, typeof response === "function" ? response : () => response);
  };
  const failOriginal = (response: EngineResponse = { status: 503, body: { error: { message: "fixture upstream unavailable", type: "server_error" } } }): void => {
    script("magpie", `fixture/${ORIGINAL}`, response);
    script("agent2api", ORIGINAL, response);
  };
  const seed = async (models = [ALTERNATIVE]): Promise<number> => {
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
  return { service, client, calls, script, failOriginal, seed, post, audit };
}

function assertFallbackHeaders(response: Response, requested = ORIGINAL, resolved = ALTERNATIVE): void {
  assert.equal(response.headers.get("x-platform-model-fallback"), "true");
  assert.equal(decodeURIComponent(response.headers.get("x-platform-requested-model") ?? ""), requested);
  assert.equal(decodeURIComponent(response.headers.get("x-platform-resolved-model") ?? ""), `agent2api/${resolved}`);
  assert.equal(response.headers.get("x-platform-fallback-reason"), "recent-success");
  assert.match(response.headers.get("access-control-expose-headers") ?? "", /x-platform-resolved-model/);
}

function assertReplay(calls: EngineCall[], body: Record<string, unknown>): void {
  assert.deepEqual(calls.map(({ engine, body }) => `${engine}/${body.model}`), [
    `magpie/fixture/${ORIGINAL}`, `agent2api/${ORIGINAL}`, `agent2api/${ALTERNATIVE}`,
  ]);
  for (const call of calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
}

for (const endpoint of [CHAT, RESPONSES]) {
  test(`HTTP fallback ${endpoint}: exhaust original engines, preserve tool history, audit final model`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed();
    h.failOriginal();
    const body = requestBody(endpoint);
    const response = await h.post(endpoint, body);
    assert.equal(response.status, 200);
    assertFallbackHeaders(response);
    assert.deepEqual(await response.json(), success(ALTERNATIVE, endpoint));
    assertReplay(h.calls, body);
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: 0,
    }]);
  });

  test(`SSE fallback ${endpoint}: pre-output upstream errors switch once and preserve terminal bytes`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed();
    h.failOriginal({ body: frame({ error: { message: "fixture upstream unavailable", type: "server_error" } }), sse: true });
    const body = requestBody(endpoint, { stream: true });
    const response = await h.post(endpoint, body);
    assert.equal(response.status, 200);
    assertFallbackHeaders(response);
    assert.equal(await response.text(), successStream(ALTERNATIVE, endpoint));
    assertReplay(h.calls, body);
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: 1,
    }]);
  });

  test(`SSE ${endpoint}: visible output followed by EOF is not replayed and audits 502`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed();
    const partial = endpoint === RESPONSES
      ? event("response.output_text.delta", { delta: "visible partial answer", output_index: 0, content_index: 0 })
      : frame({ choices: [{ index: 0, delta: { content: "visible partial answer" }, finish_reason: null }] });
    h.script("magpie", `fixture/${ORIGINAL}`, { body: partial, sse: true });
    const response = await h.post(endpoint, requestBody(endpoint, { stream: true }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-platform-model-fallback"), null);
    const text = await response.text();
    assert.equal(text.slice(0, partial.length), partial);
    const failure = text.slice(partial.length);
    const data = failure.split("\n").filter((line) => line.startsWith("data: "));
    assert.equal(data.length, 1);
    const error = JSON.parse(data[0]!.slice(6));
    assert.equal(endpoint === RESPONSES ? error.code : error.error.code, "upstream_stream_incomplete");
    if (endpoint === RESPONSES) assert.match(failure, /^event: error\n/);
    assert.doesNotMatch(failure, /\[DONE\]|response\.completed/);
    assert.equal(h.calls.length, 1);
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "magpie", model: `fixture/${ORIGINAL}`, status: 502, stream: 1,
    }]);
  });
}

test("HTTP fallback: penalized recent-success pairs do not crowd out a healthy third model", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const before = await h.seed([ALTERNATIVE, ...OTHER_MODELS]);
  for (const model of OTHER_MODELS) h.service.noteEngineFailure(modelKey(model), "agent2api");
  h.failOriginal();
  const response = await h.post(CHAT, requestBody(CHAT));
  assert.equal(response.status, 200);
  assertFallbackHeaders(response);
  await response.text();
  assertReplay(h.calls, requestBody(CHAT));
  assert.equal((await h.audit(before)).length, before + 1);
});

test("HTTP fallback: at most two distinct alternatives and one final failure audit", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const before = await h.seed([ALTERNATIVE, ...OTHER_MODELS]);
  h.failOriginal();
  for (const model of [ALTERNATIVE, ...OTHER_MODELS]) {
    h.script("agent2api", model, { status: 503, body: { error: { message: `fixture unavailable: ${model}` } } });
  }
  const response = await h.post(CHAT, requestBody(CHAT));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  const result = await response.json() as { error: { message: string } };
  const alternatives = h.calls.filter((call) => call.body.model !== ORIGINAL && call.body.model !== `fixture/${ORIGINAL}`);
  assert.equal(alternatives.length, MODEL_FALLBACK_LIMIT);
  assert.equal(new Set(alternatives.map((call) => call.body.model)).size, MODEL_FALLBACK_LIMIT);
  assert.equal(h.calls.length, 2 + MODEL_FALLBACK_LIMIT);
  const finalModel = String(alternatives.at(-1)?.body.model);
  assert.equal(result.error.message, `fixture unavailable: ${finalModel}`);
  assert.deepEqual((await h.audit(before)).slice(before), [{
    token_id: h.client.record.id, engine: "agent2api", model: finalModel, status: 503, stream: 0,
  }]);
});

for (const endpoint of [CHAT, RESPONSES]) {
  const error = { message: "Incorrect API key", type: "authentication_error", code: "invalid_api_key" };
  for (const failure of [
    { name: "HTTP 401", response: { status: 401, body: { error } }, stream: false },
    { name: "unstructured HTTP 401", response: { status: 401, body: "Unauthorized" }, stream: false },
    { name: "HTTP 502 authentication wrapper", response: { status: 502, body: { error } }, stream: false },
    { name: "message-only HTTP 502 authentication wrapper", response: { status: 502, body: { error: { message: error.message } } }, stream: false },
    {
      name: "message-only SSE authentication error",
      response: { body: frame({ error: { message: error.message } }), sse: true },
      stream: true,
    },
    {
      name: "pre-output SSE authentication error",
      response: {
        body: endpoint === RESPONSES ? event("response.failed", { response: { status: "failed", error } }) : frame({ error }),
        sse: true,
      },
      stream: true,
    },
  ]) {
    test(`Upstream authentication fallback ${endpoint}: ${failure.name} switches models and preserves history`, { timeout: 20_000 }, async (t) => {
      const h = await harness(t);
      const before = await h.seed();
      h.failOriginal(failure.response);
      const body = requestBody(endpoint, { stream: failure.stream });
      const response = await h.post(endpoint, body);
      assert.equal(response.status, 200);
      assertFallbackHeaders(response);
      if (failure.stream) assert.equal(await response.text(), successStream(ALTERNATIVE, endpoint));
      else assert.deepEqual(await response.json(), success(ALTERNATIVE, endpoint));
      assertReplay(h.calls, body);
      assert.deepEqual((await h.audit(before)).slice(before), [{
        token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: failure.stream ? 1 : 0,
      }]);
    });
  }
}

for (const endpoint of [CHAT, RESPONSES]) {
  for (const failure of [
    { name: "HTTP 401", response: { status: 401, body: { error: { message: "Incorrect API key", code: "invalid_api_key" } } }, stream: false },
    { name: "message-only HTTP 502", response: { status: 502, body: { error: { message: "Incorrect API key" } } }, stream: false },
    { name: "pre-output SSE", response: { body: frame({ error: { message: "Incorrect API key", type: "authentication_error" } }), sse: true }, stream: true },
  ]) {
    test(`Routing fixed-route ${endpoint}: ${failure.name} changes models without replaying its resolved source`, { timeout: 20_000 }, async (t) => {
      const h = await harness(t);
      const before = await h.seed([ALTERNATIVE, ORIGINAL]);
      h.service.store.upsertRoute({ pattern: "fixed-route", engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
      h.script("agent2api", ORIGINAL, failure.response);
      const body = requestBody(endpoint, { model: "fixed-route", stream: failure.stream });
      const response = await h.post(endpoint, body);
      assert.equal(response.status, 200);
      assertFallbackHeaders(response, "fixed-route");
      if (failure.stream) assert.equal(await response.text(), successStream(ALTERNATIVE, endpoint));
      else assert.deepEqual(await response.json(), success(ALTERNATIVE, endpoint));
      assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [
        `agent2api/${ORIGINAL}`, `agent2api/${ALTERNATIVE}`,
      ]);
      for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
      assert.deepEqual((await h.audit(before)).slice(before), [{
        token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: failure.stream ? 1 : 0,
      }]);
    });
  }
}

const balanceError = { message: "星驰API: Insufficient account balance" };

for (const endpoint of [CHAT, RESPONSES]) {
  for (const failure of [
    { name: "HTTP 200 JSON error", response: { body: { error: balanceError } }, stream: false },
    { name: "stream request rejected as HTTP 200 JSON", response: { body: { error: balanceError } }, stream: true },
    { name: "HTTP 200 SSE error", response: { body: frame({ error: balanceError }), sse: true }, stream: true },
  ]) {
    test(`Balance fallback ${endpoint}: ${failure.name} exhausts accounts before changing models`, { timeout: 20_000 }, async (t) => {
      const h = await harness(t);
      const before = await h.seed();
      h.failOriginal(failure.response);
      const body = requestBody(endpoint, { stream: failure.stream });
      const response = await h.post(endpoint, body);
      assert.equal(response.status, 200);
      assertFallbackHeaders(response);
      if (failure.stream) assert.equal(await response.text(), successStream(ALTERNATIVE, endpoint));
      else assert.deepEqual(await response.json(), success(ALTERNATIVE, endpoint));
      const targets = h.calls.map(({ engine, body }) => `${engine}/${body.model}`);
      assert.deepEqual(targets.filter((target, index) => index === 0 || target !== targets[index - 1]), [
        `magpie/fixture/${ORIGINAL}`, `agent2api/${ORIGINAL}`, `agent2api/${ALTERNATIVE}`,
      ]);
      assert.ok(h.calls.length > 3, "depleted accounts rotate before model fallback");
      assert.equal(streamUnstableNow(`magpie/fixture/${ORIGINAL}`), false);
      assert.equal(streamUnstableNow(`agent2api/${ORIGINAL}`), false);
      for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
      assert.deepEqual((await h.audit(before)).slice(before), [{
        token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: failure.stream ? 1 : 0,
      }]);
    });
  }

  test(`Rate fallback ${endpoint}: SSE account refusal rotates without buffering or blocking model fallback`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed();
    h.failOriginal({ body: frame({ error: { message: "Upstream rate limit exceeded, please retry later" } }), sse: true });
    const body = requestBody(endpoint, { stream: true });
    const response = await h.post(endpoint, body);
    assert.equal(response.status, 200);
    assertFallbackHeaders(response);
    assert.equal(await response.text(), successStream(ALTERNATIVE, endpoint));
    const targets = h.calls.map(({ engine, body }) => `${engine}/${body.model}`);
    assert.deepEqual(targets.filter((target, index) => index === 0 || target !== targets[index - 1]), [
      `magpie/fixture/${ORIGINAL}`, `agent2api/${ORIGINAL}`, `agent2api/${ALTERNATIVE}`,
    ]);
    assert.ok(h.calls.length > 3, "throttled accounts rotate before model fallback");
    assert.equal(streamUnstableNow(`magpie/fixture/${ORIGINAL}`), false);
    assert.equal(streamUnstableNow(`agent2api/${ORIGINAL}`), false);
    for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: 1,
    }]);
  });

  for (const stream of [false, true]) {
    test(`Balance guard ${endpoint}: quoted error and metadata remain a successful ${stream ? "SSE" : "JSON"} answer`, { timeout: 20_000 }, async (t) => {
      const h = await harness(t);
      const before = await h.seed();
      const answer = JSON.parse(JSON.stringify(success(`fixture/${ORIGINAL}`, endpoint)).replaceAll(
        "fixture answer", `Quoted error: ${balanceError.message}; check the account settings.`,
      )) as Record<string, unknown>;
      answer.metadata = { error: balanceError };
      const output = stream
        ? successStream(`fixture/${ORIGINAL}`, endpoint).replaceAll("fixture answer", String(balanceError.message))
        : answer;
      h.script("magpie", `fixture/${ORIGINAL}`, { body: output, sse: stream });
      const response = await h.post(endpoint, requestBody(endpoint, { stream }));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-platform-model-fallback"), null);
      if (stream) assert.equal(await response.text(), output);
      else assert.deepEqual(await response.json(), answer);
      assert.equal(h.calls.length, 1);
      assert.deepEqual((await h.audit(before)).slice(before), [{
        token_id: h.client.record.id, engine: "magpie", model: `fixture/${ORIGINAL}`, status: 200, stream: stream ? 1 : 0,
      }]);
    });
  }
}

const queuedMessage = "上游模型排队中（模型暂不可服务，上游建议 60 秒后重试）：这不是登录态或额度问题（已按上游建议等待 60 秒仍不可服务）";
const queuedError = { message: queuedMessage, type: "invalid_request_error", code: "403" };

for (const endpoint of [CHAT, RESPONSES]) {
  for (const failure of [
    { name: "HTTP 502 queue message", response: { status: 502, body: { error: queuedError } }, stream: false },
    { name: "HTTP 502 explicit queue flag", response: { status: 502, body: { error: { message: "fixture queue full", isQueued: true } } }, stream: false },
    { name: "HTTP 403 provider queue code", response: { status: 403, body: { error: { message: "fixture queue full", code: "10605" } } }, stream: false },
    {
      name: "nested JSON queue wrapper",
      response: { status: 502, body: { error: { code: "403", message: JSON.stringify({ code: "10605", message: JSON.stringify({ isQueued: true, retryAfterSeconds: 60 }) }) } } },
      stream: false,
    },
    { name: "non-JSON queue message", response: { status: 502, body: queuedMessage }, stream: false },
    { name: "stream request rejected as JSON", response: { status: 502, body: { error: queuedError } }, stream: true },
    { name: "pre-output SSE queue message", response: { body: frame({ error: queuedError }), sse: true }, stream: true },
    {
      name: "pre-output SSE queue flag",
      response: {
        body: endpoint === RESPONSES
          ? event("response.failed", { response: { status: "failed", error: { message: "fixture queue full", isQueued: true } } })
          : frame({ error: { message: "fixture queue full", isQueued: true } }),
        sse: true,
      },
      stream: true,
    },
  ]) {
    test(`Queued routing fixed-route ${endpoint}: ${failure.name} changes models with intact history and final audit`, { timeout: 20_000 }, async (t) => {
      const h = await harness(t);
      const before = await h.seed([ALTERNATIVE, ORIGINAL]);
      h.service.store.upsertRoute({ pattern: "fixed-route", engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
      h.script("agent2api", ORIGINAL, failure.response);
      const body = requestBody(endpoint, { model: "fixed-route", stream: failure.stream });
      const response = await h.post(endpoint, body);
      assert.equal(response.status, 200);
      assertFallbackHeaders(response, "fixed-route");
      if (failure.stream) assert.equal(await response.text(), successStream(ALTERNATIVE, endpoint));
      else assert.deepEqual(await response.json(), success(ALTERNATIVE, endpoint));
      assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [
        `agent2api/${ORIGINAL}`, `agent2api/${ALTERNATIVE}`,
      ]);
      for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
      assert.deepEqual((await h.audit(before)).slice(before), [{
        token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: failure.stream ? 1 : 0,
      }]);
    });
  }
}

const fixedRouteFailures = [
  { name: "transient fixed-route failure", endpoint: CHAT, model: "fixed-route", status: 503, error: { message: "fixture upstream unavailable", type: "server_error" } },
  { name: "generic fixed-route HTTP 502", endpoint: RESPONSES, model: "fixed-route", status: 502, error: { message: "fixture upstream unavailable", type: "server_error" } },
  { name: "queued policy refusal", endpoint: CHAT, model: "fixed-route", status: 502, error: { message: "content policy violation", type: "content_policy_violation", isQueued: true } },
  { name: "queued invalid parameter refusal", endpoint: RESPONSES, model: "fixed-route", status: 400, error: { message: "invalid parameter", type: "invalid_parameter", code: "10605" } },
  { name: "stateful queued Responses", endpoint: RESPONSES, model: "fixed-route", status: 502, error: queuedError, extra: { previous_response_id: "resp_previous" } },
  { name: "explicit queued pool namespace", endpoint: CHAT, model: `pool/${ORIGINAL}`, status: 502, error: queuedError },
  { name: "explicit queued magpie namespace", endpoint: RESPONSES, model: `magpie/${ORIGINAL}`, status: 502, error: queuedError },
  { name: "quoted queue message in policy refusal", endpoint: CHAT, model: "fixed-route", status: 502, error: { message: `content policy violation: ${queuedMessage}`, type: "content_policy_violation" } },
  { name: "policy fixed-route refusal", endpoint: CHAT, model: "fixed-route", status: 502, error: { message: "content policy violation", type: "content_policy_violation" } },
  { name: "invalid fixed-route parameters", endpoint: CHAT, model: "fixed-route", status: 400, error: { message: "invalid parameter", type: "invalid_parameter" } },
  { name: "stateful fixed-route Responses", endpoint: RESPONSES, model: "fixed-route", status: 401, error: { message: "Incorrect API key", type: "authentication_error" }, extra: { previous_response_id: "resp_previous" } },
  { name: "explicit pool namespace", endpoint: CHAT, model: `pool/${ORIGINAL}`, status: 401, error: { message: "Incorrect API key", type: "authentication_error" } },
  { name: "explicit magpie namespace", endpoint: RESPONSES, model: `magpie/${ORIGINAL}`, status: 401, error: { message: "Incorrect API key", type: "authentication_error" } },
];
for (const failure of fixedRouteFailures) {
  test(`Routing fixed-route guard: ${failure.name} does not change models`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed();
    h.service.store.upsertRoute({ pattern: failure.model, engine: "agent2api", targetModel: ORIGINAL, priority: 1000, enabled: true });
    h.script("agent2api", ORIGINAL, { status: failure.status, body: { error: failure.error } });
    const body = requestBody(failure.endpoint, { model: failure.model, ...failure.extra });
    const response = await h.post(failure.endpoint, body);
    assert.equal(response.status, failure.status);
    assert.equal(response.headers.get("x-platform-model-fallback"), null);
    assert.equal(response.headers.get("x-platform-smart-route"), null);
    assert.deepEqual(await response.json(), { error: failure.error });
    assert.deepEqual(h.calls.map(({ engine, body }) => `${engine}/${body.model}`), [`agent2api/${ORIGINAL}`]);
    assert.deepEqual(h.calls[0]?.body, { ...body, model: ORIGINAL });
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "agent2api", model: ORIGINAL, status: failure.status, stream: 0,
    }]);
  });
}

test("Platform authentication: invalid client token never reaches an engine or switches models", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed();
  const response = await h.post(CHAT, requestBody(CHAT), "invalid-platform-token");
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  assert.equal(h.calls.length, 0);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "invalid_api_key");
});

test("Upstream 401: no proven alternative preserves the last authentication failure", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const error = { message: "Incorrect API key", type: "authentication_error" };
  h.failOriginal({ status: 401, body: { error } });
  const response = await h.post(CHAT, requestBody(CHAT));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error });
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(await h.audit(), [{
    token_id: h.client.record.id, engine: "agent2api", model: ORIGINAL, status: 401, stream: 0,
  }]);
});

for (const backupSucceeds of [true, false]) {
  test(`Upstream 401: a rejected backup ${backupSucceeds ? "continues to the next model" : "stops at the model fallback limit"}`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed([ALTERNATIVE, ...OTHER_MODELS]);
    const refusal = { status: 401, body: { error: { message: "Incorrect API key", code: "invalid_api_key" } } };
    h.failOriginal(refusal);
    let backupCalls = 0;
    for (const model of [ALTERNATIVE, ...OTHER_MODELS]) {
      h.script("agent2api", model, (call) => {
        backupCalls++;
        return backupSucceeds && backupCalls > 1 ? { body: success(String(call.body.model), CHAT) } : refusal;
      });
    }
    const body = requestBody(CHAT);
    const response = await h.post(CHAT, body);
    const finalModel = String(h.calls.at(-1)?.body.model);
    const status = backupSucceeds ? 200 : 401;
    assert.equal(response.status, status);
    assert.equal(backupCalls, MODEL_FALLBACK_LIMIT);
    assert.equal(h.calls.length, 2 + MODEL_FALLBACK_LIMIT);
    assert.equal(new Set(h.calls.slice(2).map((call) => call.body.model)).size, MODEL_FALLBACK_LIMIT);
    for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
    if (backupSucceeds) {
      assertFallbackHeaders(response, ORIGINAL, finalModel);
      assert.deepEqual(await response.json(), success(finalModel, CHAT));
    } else {
      assert.equal(response.headers.get("x-platform-model-fallback"), null);
      assert.deepEqual(await response.json(), refusal.body);
    }
    assert.deepEqual((await h.audit(before)).slice(before), [{
      token_id: h.client.record.id, engine: "agent2api", model: finalModel, status, stream: 0,
    }]);
  });
}

for (const refusal of [
  { status: 400, error: { message: "invalid request parameter", type: "invalid_request_error" } },
  { status: 502, error: { message: "content policy violation", type: "content_policy_violation" } },
]) {
  test(`HTTP fallback: permanent ${refusal.error.type} is never replayed`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed();
    h.script("magpie", `fixture/${ORIGINAL}`, { status: refusal.status, body: { error: refusal.error } });
    const response = await h.post(CHAT, requestBody(CHAT));
    assert.equal(response.status, refusal.status);
    assert.deepEqual(await response.json(), { error: refusal.error });
    assert.equal(response.headers.get("x-platform-model-fallback"), null);
    assert.equal(h.calls.length, 1);
    assert.equal((await h.audit(before)).length, before + 1);
  });
}

test("Provider-paused model: switch to the same provider's explicitly named replacement", { timeout: 20_000 }, async (t) => {
  const h = await harness(t, {}, { magpie: [], agent2api: [APIFULI_PAUSED, APIFULI_REPLACEMENT] });
  const before = 0;
  assert.deepEqual(await h.service.providerSuggestedModelFallback(
    { engine: "agent2api", model: APIFULI_PAUSED }, "gpt-6-astra",
  ), { engine: "agent2api", model: APIFULI_REPLACEMENT, reason: "provider-suggested" });
  h.script("agent2api", APIFULI_PAUSED, {
    status: 400,
    body: { error: { message: "上游返回 400: gpt-6.3-astra 暂停供应，恢复时间另行通知，请先切换到 gpt-6-astra 继续使用（Codex 输入 /model）。 gpt-6.3-astra is paused until further notice; please switch to gpt-6-astra.", type: "invalid_request_error", code: "invalid_request" } },
  });
  const body = requestBody(CHAT, { model: `pool/${APIFULI_PAUSED}` });
  const response = await h.post(CHAT, body);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-platform-model-fallback"), "true");
  assert.equal(decodeURIComponent(response.headers.get("x-platform-requested-model") ?? ""), `pool/${APIFULI_PAUSED}`);
  assert.equal(decodeURIComponent(response.headers.get("x-platform-resolved-model") ?? ""), `agent2api/${APIFULI_REPLACEMENT}`);
  assert.equal(response.headers.get("x-platform-fallback-reason"), "provider-suggested");
  assert.deepEqual(await response.json(), success(APIFULI_REPLACEMENT, CHAT));
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [
    `agent2api/${APIFULI_PAUSED}`, `agent2api/${APIFULI_REPLACEMENT}`,
  ]);
  for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
  assert.deepEqual((await h.audit(before)).slice(before).map((row) => [row.engine, row.model, row.status]), [
    ["agent2api", APIFULI_REPLACEMENT, 200],
  ]);
});

test("Apifuli Astra tool SSE idle timeout hands the unchanged request to one proven alternative", { timeout: 20_000 }, async (t) => {
  const h = await harness(t, {}, { magpie: [], agent2api: [APIFULI_PAUSED, ALTERNATIVE] });
  const before = await h.seed([ALTERNATIVE]);
  const previousIdleTimeout = process.env.PLATFORM_APIFULI_ASTRA_TOOL_IDLE_MS;
  process.env.PLATFORM_APIFULI_ASTRA_TOOL_IDLE_MS = "20";
  t.after(() => {
    if (previousIdleTimeout === undefined) delete process.env.PLATFORM_APIFULI_ASTRA_TOOL_IDLE_MS;
    else process.env.PLATFORM_APIFULI_ASTRA_TOOL_IDLE_MS = previousIdleTimeout;
  });
  const body = requestBody(CHAT, {
    model: `pool/${APIFULI_PAUSED}`,
    stream: true,
    tools: [{ type: "function", function: { name: "read_fixture", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  });
  h.script("agent2api", APIFULI_PAUSED, {
    sse: true,
    body: { __chunks: [frame({ id: "partial", model: APIFULI_PAUSED, choices: [{ index: 0, delta: { reasoning_content: "unreleased reasoning" }, finish_reason: null }] })], hang: true },
  });
  const response = await h.post(CHAT, body);
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /fixture answer/);
  assert.doesNotMatch(stream, /unreleased reasoning/);
  assert.ok(stream.includes("[DONE]"));
  assert.deepEqual(h.calls.map((call) => `agent2api/${call.body.model}`), [
    `agent2api/${APIFULI_PAUSED}`, `agent2api/${ALTERNATIVE}`,
  ]);
  assert.deepEqual(h.calls[1]?.body, { ...body, model: ALTERNATIVE });
  assert.deepEqual((await h.audit(before)).slice(before).map((row) => [row.engine, row.model, row.status]), [
    ["agent2api", ALTERNATIVE, 200],
  ]);
});

test("Provider-paused replacement failure does not fan out to unrelated models", { timeout: 20_000 }, async (t) => {
  const h = await harness(t, {}, { magpie: [], agent2api: [APIFULI_PAUSED, APIFULI_REPLACEMENT, ALTERNATIVE] });
  const before = await h.seed([APIFULI_REPLACEMENT]);
  h.script("agent2api", APIFULI_PAUSED, {
    status: 400,
    body: { error: { message: "gpt-6.3-astra is paused; please switch to gpt-6-astra", type: "invalid_request_error" } },
  });
  h.script("agent2api", APIFULI_REPLACEMENT, {
    status: 400,
    body: { error: { message: "invalid tool schema", type: "invalid_request_error" } },
  });
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${APIFULI_PAUSED}` }));
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  await response.text();
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [
    `agent2api/${APIFULI_PAUSED}`, `agent2api/${APIFULI_REPLACEMENT}`,
  ]);
  assert.equal((await h.audit(before)).length, before + 1);
});

test("HTTP fallback: PLATFORM_EXPLICIT_MODEL_CONTINUITY=0 keeps an explicit pool name pinned", { timeout: 20_000 }, async (t) => {
  const h = await harness(t, { PLATFORM_EXPLICIT_MODEL_CONTINUITY: "0" });
  const before = await h.seed();
  h.failOriginal();
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  assert.equal(response.status, 503);
  await response.text();
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`agent2api/${ORIGINAL}`]);
  assert.equal((await h.audit(before)).length, before + 1);
});

test("HTTP fallback: stateful Responses requests never change models", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const before = await h.seed();
  h.failOriginal();
  const response = await h.post(RESPONSES, requestBody(RESPONSES, { previous_response_id: "resp_existing" }));
  assert.equal(response.status, 503);
  await response.text();
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [
    `magpie/fixture/${ORIGINAL}`, `agent2api/${ORIGINAL}`,
  ]);
  assert.equal((await h.audit(before)).length, before + 1);
});

test("HTTP fallback: a catalog entry without recent success is not enough", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  h.failOriginal();
  const response = await h.post(CHAT, requestBody(CHAT));
  assert.equal(response.status, 503);
  await response.text();
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  assert.equal(h.calls.length, 2);
  assert.equal((await h.audit()).length, 1);
});

test("explicit model header timeout is disabled by default", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const original = `fixture/${ORIGINAL}`;
  h.script("magpie", original, async () => {
    await delay(100);
    return { body: success(ORIGINAL, CHAT) };
  });
  const response = await h.post(CHAT, requestBody(CHAT, { model: `magpie/${original}` }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  await response.text();
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`magpie/${original}`]);
});

test("opt-in explicit model header timeout penalizes target and uses proven fallback", { timeout: 20_000 }, async (t) => {
  const h = await harness(t, { PLATFORM_EXPLICIT_MODEL_HEADERS_TIMEOUT_MS: "100" });
  const before = await h.seed();
  const original = `fixture/${ORIGINAL}`;
  h.script("magpie", original, async () => {
    await delay(500);
    return { body: success(ORIGINAL, CHAT) };
  });
  const response = await h.post(CHAT, requestBody(CHAT, { model: `magpie/${original}` }));
  assert.equal(response.status, 200);
  assertFallbackHeaders(response, `magpie/${original}`);
  assert.deepEqual(await response.json(), success(ALTERNATIVE, CHAT));
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [
    `magpie/${original}`, `agent2api/${ALTERNATIVE}`,
  ]);
  assert.deepEqual((await h.audit(before)).slice(before), [{
    token_id: h.client.record.id, engine: "agent2api", model: ALTERNATIVE, status: 200, stream: 0,
  }]);
});

function assertResolved(response: Response, requested: string, resolved: string, reason: string): void {
  assert.equal(response.headers.get("x-platform-model-fallback"), "true");
  assert.equal(decodeURIComponent(response.headers.get("x-platform-requested-model") ?? ""), requested);
  assert.equal(decodeURIComponent(response.headers.get("x-platform-resolved-model") ?? ""), resolved);
  assert.equal(response.headers.get("x-platform-fallback-reason"), reason);
}

test("Continuity: an explicit pool name moves to the same release on another relay first", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  // Evidence for the same release on a second relay and for a different model.
  const before = await h.seed([RELAY, ALTERNATIVE]);
  h.failOriginal({ status: 503, body: { error: { message: "Request body buffering capacity is exhausted; retry later", type: "server_error" } } });
  const body = requestBody(CHAT, { model: `pool/${ORIGINAL}` });
  const response = await h.post(CHAT, body);
  assert.equal(response.status, 200);
  assertResolved(response, `pool/${ORIGINAL}`, `agent2api/${RELAY}`, "same-release");
  assert.deepEqual(await response.json(), success(RELAY, CHAT));
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`agent2api/${ORIGINAL}`, `agent2api/${RELAY}`]);
  for (const call of h.calls) assert.deepEqual(call.body, { ...body, model: call.body.model });
  assert.deepEqual((await h.audit(before)).slice(before), [{
    token_id: h.client.record.id, engine: "agent2api", model: RELAY, status: 200, stream: 0,
  }]);
});

test("Continuity: explicit magpie name reaches the same release on the other engine", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const before = await h.seed([ORIGINAL]);
  h.script("magpie", `fixture/${ORIGINAL}`, { status: 402, body: { error: { message: "insufficient credits" } } });
  const response = await h.post(CHAT, requestBody(CHAT, { model: `magpie/fixture/${ORIGINAL}` }));
  assert.equal(response.status, 200);
  assertResolved(response, `magpie/fixture/${ORIGINAL}`, `agent2api/${ORIGINAL}`, "same-release");
  await response.text();
  // A starved key first rotates through the pool's other accounts (1 + 3),
  // then the same release on the other engine serves the turn.
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [
    ...Array(4).fill(`magpie/fixture/${ORIGINAL}`), `agent2api/${ORIGINAL}`,
  ]);
  assert.equal((await h.audit(before)).length, before + 1);
});

test("Continuity: without a live relay of that release, an explicit name falls back to a proven other model", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const before = await h.seed([ALTERNATIVE]);
  h.failOriginal();
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  assert.equal(response.status, 200);
  assertResolved(response, `pool/${ORIGINAL}`, `agent2api/${ALTERNATIVE}`, "recent-success");
  await response.text();
  // The catalog-only relay (no success evidence) and the magpie twin are not tried.
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`agent2api/${ORIGINAL}`, `agent2api/${ALTERNATIVE}`]);
  assert.equal((await h.audit(before)).length, before + 1);
});

test("Continuity: explicit names still stop on permanent refusals", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([RELAY, ALTERNATIVE]);
  const refusal = { status: 400, body: { error: { message: "content policy violation", type: "content_policy_violation" } } };
  h.failOriginal(refusal);
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), refusal.body);
  assert.equal(response.headers.get("x-platform-model-fallback"), null);
  assert.equal(h.calls.length, 1);
});

for (const quota of [
  { status: 402, message: "insufficient credits" },
  { status: 402, message: "AppId:**Kn2m Usage limit reached." },
  { status: 403, message: "insufficient credit balance" },
  { status: 429, message: "额度已用尽，请访问以下链接，购买加量包以获取更多额度" },
  { status: 403, message: "[1113][余额不足或无可用资源包,请充值。]" },
]) {
  test(`Quota exhausted (${quota.status} ${quota.message.slice(0, 24)}): bare name moves on instead of ending the turn`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed();
    h.failOriginal({ status: quota.status, body: { error: { message: quota.message } } });
    const response = await h.post(CHAT, requestBody(CHAT));
    assert.equal(response.status, 200);
    assertFallbackHeaders(response);
    await response.text();
    assert.equal((await h.audit(before)).slice(before).at(-1)?.model, ALTERNATIVE);
  });
}

test("Continuity: an explicit relay's entitlement refusal keeps going instead of ending the turn", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  await h.seed([RELAY, ALTERNATIVE]);
  h.failOriginal();
  // Witnessed 2026-12-07: `pool/casa-gpt-6.2-astra` 503'd, the same release on
  // another relay answered this entitlement 400 after 61 s, and the turn died
  // because the refusal was only classified as entitlement under smart routing.
  const denied = { status: 400, body: { error: {
    message: `上游返回 400: model [${ORIGINAL}] is not allowed for user type [personal_free_user]`,
    type: "invalid_request_error", upstream_code: 11158,
  } } };
  h.script("agent2api", RELAY, denied);
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.doesNotMatch(text, /personal_free_user/, "entitlement refusal must not reach the client");
  assertResolved(response, `pool/${ORIGINAL}`, `agent2api/${ALTERNATIVE}`, "recent-success");
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [
    `agent2api/${ORIGINAL}`, `agent2api/${RELAY}`, `agent2api/${ALTERNATIVE}`,
  ]);
});

for (const overflow of [
  "prompt is too long: 100001 tokens > 100000 maximum",
  "OpenXLab 书端: estimated input tokens exceed the model's context limit",
  "invalid params, context window exceeds limit (2013)",
  "上游返回 400: Prompt exceeds max_seq",
  "Prompt exceeds max_seq_len",
]) {
  test(`Context overflow (${overflow.slice(0, 28)}): a larger window serves the same turn`, { timeout: 20_000 }, async (t) => {
    const h = await harness(t);
    const before = await h.seed();
    h.failOriginal({ status: 400, body: { error: { message: overflow, type: "invalid_request_error" } } });
    const body = requestBody(CHAT);
    const response = await h.post(CHAT, body);
    assert.equal(response.status, 200);
    assertFallbackHeaders(response);
    await response.text();
    // The full history is replayed unchanged; nothing is trimmed to fit.
    assert.deepEqual(h.calls.at(-1)?.body, { ...body, model: ALTERNATIVE });
    assert.equal((await h.audit(before)).length, before + 1);
  });
}

test("Context overflow with nowhere to go returns a standard context error", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const refusal = { status: 400, body: { error: { message: "prompt is too long: 100001 tokens > 100000 maximum", type: "invalid_request_error" } } };
  h.failOriginal(refusal);
  const response = await h.post(CHAT, requestBody(CHAT));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: { ...refusal.body.error, code: "context_length_exceeded" } });
});

const maxSeqError = { message: "上游返回 400: Prompt exceeds max_seq", type: "invalid_request_error", code: "invalid_request" };
for (const endpoint of [CHAT, RESPONSES]) {
  for (const failure of [
    { name: "HTTP 400", response: { status: 400, body: { error: maxSeqError } }, stream: false },
    { name: "plain-text HTTP 400", response: { status: 400, body: maxSeqError.message }, stream: false },
    { name: "stream request with HTTP 400", response: { status: 400, body: { error: maxSeqError } }, stream: true },
    { name: "HTTP 200 error envelope", response: { body: { error: maxSeqError } }, stream: false },
    {
      name: "pre-output SSE error", response: {
        body: endpoint === RESPONSES ? event("response.failed", { response: { status: "failed", error: maxSeqError } }) : frame({ error: maxSeqError }),
        sse: true,
      }, stream: true,
    },
  ]) {
    test(`Context overflow ${endpoint} ${failure.name}: normalize max_seq without trimming or rotating`, { timeout: 20_000 }, async (t) => {
      const h = await harness(t);
      h.failOriginal(failure.response);
      const body = requestBody(endpoint, { model: `pool/${ORIGINAL}`, stream: failure.stream });
      const response = await h.post(endpoint, body);
      assert.equal(response.status, 400);
      assert.match(response.headers.get("content-type") ?? "", /application\/json/);
      const result = await response.json() as { error: { message: string; type: string; code: string; provider_code?: string } };
      assert.equal(result.error.message, maxSeqError.message);
      assert.equal(result.error.type, "invalid_request_error");
      assert.equal(result.error.code, "context_length_exceeded");
      if (typeof failure.response.body !== "string" || failure.response.sse) assert.equal(result.error.provider_code, "invalid_request");
      assert.equal(response.headers.get("x-platform-model-fallback"), null);
      assert.equal(h.calls.length, 1, "a model-wide max_seq error must not rotate accounts or silently change models");
      assert.deepEqual(h.calls[0]?.body, { ...body, model: ORIGINAL });
      assert.deepEqual((await h.audit()).map((row) => [row.engine, row.model, row.status, row.stream]), [
        ["agent2api", ORIGINAL, 400, failure.stream ? 1 : 0],
      ]);
    });
  }
}

test("Context overflow detection ignores request fields echoed in an unrelated refusal", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const refusal = { status: 400, body: { error: { message: "invalid tool schema", type: "invalid_request_error" }, request: { prompt: "Prompt exceeds max_seq" } } };
  h.failOriginal(refusal);
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), refusal.body);
  assert.equal(h.calls.length, 1);
});

test("Continuity: an explicit relay that no longer has the model (404) moves to the same release elsewhere", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const before = await h.seed([RELAY]);
  h.script("agent2api", ORIGINAL, { status: 404, body: { error: { message: `模型不存在: ${ORIGINAL}。完整列表见 GET /v1/models`, type: "invalid_request_error" } } });
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  assert.equal(response.status, 200, await response.clone().text());
  assertResolved(response, `pool/${ORIGINAL}`, `agent2api/${RELAY}`, "same-release");
  await response.text();
  assert.equal((await h.audit(before)).length, before + 1);
});

test("account publication: managedOnly blocks an unpublished model before either engine", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  // 白名单只在「发布过至少一个模型」之后生效（见下一条护栏用例），所以先发布一个别的模型。
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([{
    id: "pub-other", engine: "agent2api", accountId: "fixture-account", provider: "fixture",
    accountName: "Fixture", model: "published-fixture", alias: "account-map-1a2b3c4d-published-fixture",
    gatewayModel: "pool/published-fixture", scope: "model",
    enabled: true, verifiedAt: 1, lastProbe: null,
  }]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: true }));
  const response = await h.post(CHAT, requestBody(CHAT, { model: ORIGINAL }));
  assert.equal(response.status, 403);
  assert.match(JSON.stringify(await response.json()), /账号模型白名单|managedOnly/);
  assert.equal(h.calls.length, 0, "未发布模型不得到达任何引擎，也不能跨模型回退");
});

test("account publication: managedOnly with zero enabled publications falls back instead of locking the site out", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: true }));
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  // 护栏（2026-12-05 实测踩过）：开启托管但一条启用发布都没有时，白名单等于空集，
  // 不放行就是全站 pool/* 一起 403。这种状态下放行回退引擎池。
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`agent2api/${ORIGINAL}`]);
});

test("account publication: a mapped model keeps its public name and reaches the engine under the internal mapping alias", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const alias = mappingAlias("agent2api", ORIGINAL);
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([{
    id: "pub-mapped", engine: "agent2api", accountId: "fixture-account", provider: "fixture",
    accountName: "Fixture", model: ORIGINAL, alias, gatewayModel: `pool/${ORIGINAL}`, scope: "model",
    enabled: true, verifiedAt: 1, lastProbe: null,
  }]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: false }));
  h.script("agent2api", alias, { body: success(alias, CHAT) });

  // 客户端用原模型名（pool/ 前缀的与裸的都算）；引擎只看到内部映射名。
  for (const model of [`pool/${ORIGINAL}`, ORIGINAL]) {
    const response = await h.post(CHAT, requestBody(CHAT, { model }));
    assert.equal(response.status, 200, await response.clone().text());
    await response.text();
  }
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`agent2api/${alias}`, `agent2api/${alias}`]);
  // 请求账本记原模型名，不记内部映射名（按原模型名统计用量）。
  assert.deepEqual((await h.audit()).map((row) => [row.engine, row.model, row.status]), [
    ["agent2api", ORIGINAL, 200],
    ["agent2api", ORIGINAL, 200],
  ]);
});

test("account publication: a withdrawn mapping is refused instead of falling back to the whole pool", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([{
    id: "pub-withdrawn", engine: "agent2api", accountId: "fixture-account", provider: "fixture",
    accountName: "Fixture", model: ORIGINAL, alias: mappingAlias("agent2api", ORIGINAL), gatewayModel: `pool/${ORIGINAL}`,
    scope: "model", enabled: false, verifiedAt: 1, lastProbe: null,
  }]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: false }));
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  assert.equal(response.status, 403);
  assert.match(JSON.stringify(await response.json()), /已撤下/);
  assert.equal(h.calls.length, 0, "撤下的模型不能落回全量账号池");
});

test("account publication: resetting a withdrawn mapping hands the model back to the engine under its own name", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const alias = mappingAlias("agent2api", ORIGINAL);
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([{
    id: "pub-withdrawn", engine: "agent2api", accountId: "fixture-account", provider: "fixture",
    accountName: "Fixture", model: ORIGINAL, alias, gatewayModel: `pool/${ORIGINAL}`,
    scope: "model", enabled: false, verifiedAt: 1, lastProbe: null,
  }]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: false }));
  const refused = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  assert.equal(refused.status, 403, "撤下状态先拒绝");

  assert.deepEqual(await resetMapping(h.service, "agent2api", ORIGINAL), { ok: true, removed: 1 });
  assert.equal(JSON.parse(String(h.service.store.kvGet(ACCOUNT_MODELS_STATE_KEY))).length, 0);
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${ORIGINAL}` }));
  assert.equal(response.status, 200, await response.clone().text());
  // 没有映射了：引擎收到的是原模型名，而不是内部映射名。
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`agent2api/${ORIGINAL}`]);
});

test("account publication: an internal mapping name is not callable directly", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: false }));
  const response = await h.post(CHAT, requestBody(CHAT, { model: `pool/${mappingAlias("agent2api", ORIGINAL)}` }));
  assert.equal(response.status, 403);
  assert.match(JSON.stringify(await response.json()), /内部映射名/);
  assert.equal(h.calls.length, 0);
});

test("account publication: a disabled tombstone is refused even when managedOnly is off", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const alias = "account-fixture-gpt";
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([{
    id: "pub-disabled", engine: "agent2api", accountId: "fixture-account", provider: "fixture",
    accountName: "Fixture", model: ORIGINAL, alias, gatewayModel: alias, scope: "account",
    enabled: false, verifiedAt: null, lastProbe: null,
  }]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: false }));
  const response = await h.post(CHAT, requestBody(CHAT, { model: alias }));
  assert.equal(response.status, 403);
  assert.match(JSON.stringify(await response.json()), /入口已禁用/);
  assert.equal(h.calls.length, 0, "撤下入口不得落回默认引擎池");
});

test("Doubao published SSE exposes headers before the first content delta", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const alias = "pool/doubaowork-person-deepseek-v4-1-flash-261017";
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([{
    id: "pub-doubaowork", engine: "agent2api", accountId: "fixture-doubao", provider: "doubaowork",
    accountName: "Doubao fixture", model: "person-deepseek-v4-1-flash-261017", alias, gatewayModel: alias, scope: "account",
    enabled: true, verifiedAt: Date.now(), lastProbe: null,
  }]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: false }));
  h.script("agent2api", alias, () => ({
    status: 200,
    sse: true,
    body: { __chunks: [
      ": keepalive\n\n",
      frame({ id: "chatcmpl_fixture", model: alias, choices: [{ index: 0, delta: { content: "PONG" }, finish_reason: null }] }) +
        frame({ id: "chatcmpl_fixture", model: alias, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n",
    ], delayMs: 5 },
  }));
  const started = Date.now();
  const response = await h.post(CHAT, requestBody(CHAT, { model: alias, stream: true }));
  const headersMs = Date.now() - started;
  assert.equal(response.status, 200);
  assert.ok(headersMs < 1_000, `Doubao SSE headers took ${headersMs}ms`);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const text = await response.text();
  assert.ok(text.includes("data: [DONE]"));
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`agent2api/${alias}`]);
  assert.equal(h.calls[0]?.body.reasoning_effort, "low");
});

test("Doubao published route reports a stream error without cross-model fallback", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const alias = "pool/doubaowork-person-deepseek-v4-1-flash-261017";
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([{
    id: "pub-doubaowork-fixed", engine: "agent2api", accountId: "fixture-doubao", provider: "doubaowork",
    accountName: "Doubao fixture", model: "person-deepseek-v4-1-flash-261017", alias, gatewayModel: alias, scope: "account",
    enabled: true, verifiedAt: Date.now(), lastProbe: null,
  }]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: false }));
  let fallbackLookups = 0;
  h.service.modelFallbackCandidates = async () => {
    fallbackLookups++;
    return [{ engine: "magpie", model: ALTERNATIVE, reason: "recent-success" }];
  };
  h.script("agent2api", alias, {
    sse: true,
    body: frame({ error: { message: "豆包工作：上游返回了无法解析的错误" } }),
  });
  const response = await h.post(CHAT, requestBody(CHAT, { model: alias, stream: true }));
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.match(text, /上游返回了无法解析的错误/);
  assert.equal(fallbackLookups, 0, "账号公开发布必须保持固定路由");
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`agent2api/${alias}`]);
  await h.audit();
});

test("Doubao pinned DeepSeek Flash alias preserves explicit reasoning effort", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const alias = "pool/doubaowork-person-deepseek-v4-1-flash-261017";
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([{
    id: "pub-doubaowork", engine: "agent2api", accountId: "fixture-doubao", provider: "doubaowork",
    accountName: "Doubao fixture", model: "person-deepseek-v4-1-flash-261017", alias, gatewayModel: alias, scope: "account",
    enabled: true, verifiedAt: Date.now(), lastProbe: null,
  }]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: false }));
  h.script("agent2api", alias, { body: success(alias, CHAT) });
  const response = await h.post(CHAT, requestBody(CHAT, { model: alias, reasoning_effort: "high" }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), success(alias, CHAT));
  assert.equal(h.calls[0]?.body.reasoning_effort, "high");
});

test("account publication: an enabled alias stays pinned to its selected engine and alias", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const alias = "account-fixture-gpt";
  h.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([{
    id: "pub-enabled", engine: "agent2api", accountId: "fixture-account", provider: "fixture",
    accountName: "Fixture", model: ORIGINAL, alias, gatewayModel: alias, scope: "account",
    enabled: true, verifiedAt: Date.now(), lastProbe: null,
  }]));
  h.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: false }));
  h.script("agent2api", alias, { body: success(alias, CHAT) });
  const response = await h.post(CHAT, requestBody(CHAT, { model: alias }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), success(alias, CHAT));
  assert.deepEqual(h.calls.map((call) => `${call.engine}/${call.body.model}`), [`agent2api/${alias}`]);
});
