/**
 * Localhost-only end-to-end test: real app process + HTTP + SQLite + mock engines.
 * No production files, credentials, ports or upstream model calls are used.
 * Unlike forgetSessionTargets(), stopping the child here really loses all RAM.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";

const MODEL = "claude-sonnet-5.5";
const BETTER_MODEL = "gemini-4-neon";
const CHAT = "/v1/chat/completions";
const MESSAGES = "/v1/messages";
const alias = "smart-route";
const bundled = process.argv[1]?.endsWith(".cjs") ?? false;
const workerPath = bundled
  ? join(dirname(process.argv[1]!), "fixtures", "smart-route-process-worker.cjs")
  : fileURLToPath(new URL("./fixtures/smart-route-process-worker.ts", import.meta.url));

type Call = { engine: string; endpoint: string; body: Record<string, unknown>; session: unknown };
type Worker = { process: ChildProcess; address: string; token: string };

async function harness(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "smart-route-process-e2e-"));
  const engines: Array<ReturnType<typeof Fastify>> = [];
  const workers = new Set<ChildProcess>();
  const errors = new WeakMap<ChildProcess, string>();
  const calls: Call[] = [];
  t.after(async () => {
    for (const child of workers) {
      if (child.exitCode === null) child.kill();
    }
    await Promise.all(engines.map(engine => engine.close()));
    rmSync(directory, { recursive: true, force: true });
  });
  const ports: Record<string, number> = {};
  for (const engine of ["magpie", "agent2api"]) {
    const upstream = Fastify({ logger: false });
    engines.push(upstream);
    upstream.get("/v1/models", async () => ({ data: [MODEL, BETTER_MODEL].map(model => ({
      id: engine === "magpie" ? `fixture/${model}` : model, kind: "chat",
    })) }));
    for (const endpoint of [CHAT, MESSAGES, "/v1/messages/count_tokens"]) {
      upstream.post(endpoint, async (request, reply) => {
        const body = request.body as Record<string, unknown>;
        calls.push({ engine, endpoint, body, session: request.headers["x-session-id"] });
        if (endpoint.endsWith("count_tokens")) return { input_tokens: 123 };
        const messages = body.messages as Array<{ role?: string; content?: unknown }>;
        if (endpoint === MESSAGES) {
          const last = messages.at(-1)?.content;
          const result = Array.isArray(last) && last.some(block => block.type === "tool_result");
          const tools = Array.isArray(body.tools) && body.tools.length > 0;
          return { id: "msg_fixture", type: "message", role: "assistant", model: body.model,
            content: tools && !result
              ? [{ type: "tool_use", id: "toolu_fixture", name: "read_fixture", input: { path: "fixture.txt" } }]
              : [{ type: "text", text: result ? "The fixture says 42." : "OK" }],
            stop_reason: tools && !result ? "tool_use" : "end_turn",
            usage: { input_tokens: 10, output_tokens: 8 },
          };
        }
        if (body.stream) {
          reply.type("text/event-stream");
          return `data: ${JSON.stringify({ model: body.model, choices: [{ index: 0, delta: { content: "OK" }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
        }
        return { object: "chat.completion", model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] };
      });
    }
    await upstream.listen({ host: "127.0.0.1", port: 0 });
    const address = upstream.server.address();
    assert.ok(address && typeof address !== "string");
    ports[engine] = address.port;
  }

  async function start(): Promise<Worker> {
    const child = spawn(process.execPath, [...(bundled ? [] : ["--import", "tsx"]), workerPath], {
      env: { ...process.env, SMART_E2E_DATA: directory,
        SMART_E2E_MAGPIE_PORT: String(ports.magpie), SMART_E2E_AGENT_PORT: String(ports.agent2api),
        NODE_NO_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
    });
    workers.add(child);
    // Drain log streams; don't propagate tokens or request bodies into the test log.
    child.stdout!.resume();
    let stderr = "";
    child.stderr!.on("data", data => { stderr = (stderr + String(data)).slice(-2000); errors.set(child, stderr); });
    const ready = await new Promise<Worker>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error("E2E child did not become ready")); }, 15_000);
      const fail = (error: Error) => { clearTimeout(timer); reject(error); };
      child.once("error", fail);
      child.once("exit", code => fail(new Error(`E2E child exited ${code}: ${stderr}`)));
      child.on("message", (message: unknown) => {
        const event = message as { type: string; address?: string; token?: string; message?: string };
        if (event.type === "failed") return fail(new Error(event.message));
        if (event.type !== "ready") return;
        clearTimeout(timer);
        resolve({ process: child, address: event.address!, token: event.token! });
      });
    });
    return ready;
  }

  async function stop(worker: Worker): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { worker.process.kill(); reject(new Error("E2E child failed to stop")); }, 10_000);
      worker.process.once("exit", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`E2E child stop exit ${code}: ${errors.get(worker.process) ?? ""}`)); });
      worker.process.send({ type: "stop" });
    });
    workers.delete(worker.process);
  }

  async function post(worker: Worker, endpoint: string, body: Record<string, unknown>): Promise<Response> {
    return fetch(`${worker.address}/gw${endpoint}`, { method: "POST",
      headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  }
  async function get(worker: Worker, endpoint: string, token = worker.token): Promise<Response> {
    return fetch(`${worker.address}/gw${endpoint}`, {
      headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
    });
  }
  async function seed(worker: Worker, model: string): Promise<void> {
    const response = await post(worker, CHAT, { model: `pool/${model}`, messages: [{ role: "user", content: "seed evidence" }] });
    assert.equal(response.status, 200);
    await response.text();
  }
  function pinCount(): number {
    const db = new DatabaseSync(join(directory, "platform.db"), { readOnly: true });
    try { return Number((db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'gateway:smart-pin:%'").get() as { n: number }).n); }
    finally { db.close(); }
  }
  return { start, stop, post, get, seed, pinCount, calls };
}

const target = (response: Response): string => decodeURIComponent(response.headers.get("x-platform-resolved-model") ?? "");

test("internal process E2E: tool loop survives an actual app restart without changing model", { timeout: 45_000 }, async (t) => {
  const h = await harness(t);
  const first = await h.start();
  await h.seed(first, MODEL);
  const opening = { role: "user", content: [{ type: "text", text: "Read fixture.txt and give its number." }] };
  const body = { model: alias, max_tokens: 512, messages: [opening], tools: [{
    name: "read_fixture", input_schema: { type: "object", properties: { path: { type: "string" } } },
  }] };
  const r1 = await h.post(first, MESSAGES, body);
  assert.equal(r1.status, 200);
  assert.equal(target(r1), `agent2api/${MODEL}`);
  const j1 = await r1.json() as { content: unknown[]; stop_reason: string };
  assert.equal(j1.stop_reason, "tool_use");
  const session1 = h.calls.at(-1)!.session;
  // A stronger release becomes available before the process loses all RAM.
  await h.seed(first, BETTER_MODEL);
  await h.stop(first);
  const restarted = await h.start();
  assert.notEqual(first.process.pid, restarted.process.pid);
  assert.equal(first.token, restarted.token, "client principal must stay the same");
  const next = { ...body, messages: [opening, { role: "assistant", content: j1.content }, {
    role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fixture", content: "42" }],
  }] };
  const r2 = await h.post(restarted, MESSAGES, next);
  assert.equal(r2.status, 200);
  assert.equal(target(r2), `agent2api/${MODEL}`, "persisted pin must defeat a newly stronger release");
  assert.deepEqual((await r2.json() as { content: unknown[] }).content, [{ type: "text", text: "The fixture says 42." }]);
  assert.equal(h.calls.at(-1)!.session, session1, "engine/account session must also stay stable");
  assert.deepEqual(h.calls.at(-1)!.body, { ...next, model: MODEL }, "full tool history must survive unchanged");
  // A new conversation still re-ranks instead of inheriting the old pin.
  const fresh = await h.post(restarted, MESSAGES, { model: alias, max_tokens: 128, messages: [{ role: "user", content: "New task" }] });
  assert.equal(fresh.status, 200);
  assert.equal(target(fresh), `agent2api/${BETTER_MODEL}`);
  await fresh.text();
  await h.stop(restarted);
});

test("internal process E2E: parallel long-boilerplate sessions are distinct; count_tokens and SSE are served", { timeout: 45_000 }, async (t) => {
  const h = await harness(t);
  const worker = await h.start();
  const models = await h.get(worker, "/v1/models");
  assert.equal(models.status, 200);
  const modelIds = (await models.json() as { data: Array<{ id: string }> }).data.map(model => model.id);
  assert.ok(modelIds.includes("smart-route"));
  assert.ok(!modelIds.includes("smart-route-auto"));
  assert.ok(!modelIds.includes("smart-route-strong"));
  const unauthorized = await h.get(worker, "/v1/models", "invalid-token");
  assert.equal(unauthorized.status, 401);
  await h.seed(worker, MODEL);
  const before = h.pinCount();
  const messages = ["Task A", "Task B", "Task C"].map(task => [{ role: "system", content: "Identical boilerplate. ".repeat(1000) }, { role: "user", content: task }]);
  const start = h.calls.length;
  const responses = await Promise.all(messages.map(items => h.post(worker, CHAT, { model: alias, max_tokens: 128, messages: items })));
  for (const response of responses) { assert.equal(response.status, 200); await response.text(); }
  const sessions = h.calls.slice(start).map(call => call.session);
  assert.equal(sessions.length, 3);
  assert.ok(sessions.every(session => typeof session === "string" && session.length > 0));
  assert.equal(new Set(sessions).size, 3);
  assert.equal(h.pinCount() - before, 3);
  const countStart = h.calls.length;
  const counted = await h.post(worker, "/v1/messages/count_tokens", {
    model: alias,
    system: "Count this stable system context.",
    messages: [{ role: "user", content: "count" }],
    tools: [{ name: "read_fixture", input_schema: { type: "object", properties: {} } }],
  });
  assert.equal(counted.status, 200);
  assert.equal(target(counted), `agent2api/${MODEL}`);
  assert.equal(decodeURIComponent(counted.headers.get("x-platform-requested-model") ?? ""), alias);
  assert.deepEqual(await counted.json(), { input_tokens: 123 });
  const countCall = h.calls.slice(countStart).find(call => call.endpoint === "/v1/messages/count_tokens");
  assert.ok(countCall, "count_tokens must reach the mock upstream");
  assert.equal(countCall!.body.model, MODEL);
  assert.equal(countCall!.body.system, "Count this stable system context.");
  assert.deepEqual(countCall!.body.messages, [{ role: "user", content: "count" }]);
  assert.deepEqual(countCall!.body.tools, [{ name: "read_fixture", input_schema: { type: "object", properties: {} } }]);
  const stream = await h.post(worker, CHAT, { model: alias, stream: true, max_tokens: 128, messages: [{ role: "user", content: "stream" }] });
  assert.equal(stream.status, 200);
  const text = await stream.text();
  assert.match(text, /"content":"OK"/);
  assert.match(text, /data: \[DONE\]/);
  await h.stop(worker);
});
