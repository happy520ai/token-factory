import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";
import Fastify from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { WebSocket, WebSocketServer } from "ws";
import { handlePhanthyGateway } from "../src/phanthy-gateway.js";
import { PHANTHY_GATEWAY_MODEL } from "../src/phanthy-models.js";
import type { PlatformService } from "../src/service.js";

const EXPECTED = "GATEWAY_PHANTHY_OK";
const TOOL_CALL_TEXT = JSON.stringify({ tool_call: { name: "read_file", arguments: { path: "README.md" } } });
const TOOL_RESULT = "README preview";

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

async function startSidecar(options: { replies?: string[] } = {}) {
  const sessions = new Map<string, { workDir: string; title: string; transcript: Array<Record<string, unknown>> }>();
  const socketPeers = new Set<WebSocket>();
  const prompts: string[] = [];
  let createdOptions: Record<string, unknown> | null = null;
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> : {};
      if (request.method === "GET" && path === "/health") return sendJson(response, 200, { status: "ok" });
      if (request.method === "GET" && path === "/api/models") return sendJson(response, 200, { models: [{ id: PHANTHY_GATEWAY_MODEL }] });
      if (request.method === "POST" && path === "/api/sessions") {
        createdOptions = body;
        const id = `ses_gateway_${Math.random().toString(36).slice(2, 12)}`;
        const workDir = String(body.workDir ?? "");
        sessions.set(id, { workDir, title: "New Session", transcript: [] });
        return sendJson(response, 201, { sessionId: id, workDir, workspaceKind: body.workspaceKind });
      }
      const match = path.match(/^\/api\/sessions\/([^/]+)(?:\/messages)?$/);
      if (match) {
        const session = sessions.get(match[1]!);
        if (!session) return sendJson(response, 404, { error: "not found" });
        if (request.method === "GET" && path.endsWith("/messages")) return sendJson(response, 200, { messages: session.transcript });
        if (request.method === "GET") return sendJson(response, 200, { id: match[1], title: session.title, workDir: session.workDir });
        if (request.method === "DELETE") { sessions.delete(match[1]!); return sendJson(response, 200, { ok: true }); }
      }
      sendJson(response, 404, { error: "not found" });
    });
  });
  const websocket = new WebSocketServer({ server });
  websocket.on("connection", (socket, request) => {
    socketPeers.add(socket);
    const id = decodeURIComponent((request.url ?? "").split("/ws/")[1] ?? "");
    socket.send(JSON.stringify({ type: "connected", sessionId: id, latestEventSequence: 0 }));
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      if (frame.type !== "user_message") return;
      const session = sessions.get(id);
      if (!session) return;
      const prompt = String(frame.content ?? "");
      prompts.push(prompt);
      const reply = options.replies?.shift() ?? EXPECTED;
      session.transcript = [
        { type: "user", model: PHANTHY_GATEWAY_MODEL, content: [{ type: "text", text: prompt }] },
        { type: "assistant", model: PHANTHY_GATEWAY_MODEL, content: [{ type: "text", text: reply }] },
      ];
      socket.send(JSON.stringify({ type: "user_message_ack", clientMessageId: frame.clientMessageId, accepted: true, queued: false }));
      socket.send(JSON.stringify({ type: "message_complete", reason: "completed" }));
    });
    socket.on("close", () => socketPeers.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    sessions,
    prompts,
    getCreatedOptions: () => createdOptions,
    async close() {
      for (const socket of socketPeers) socket.terminate();
      websocket.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startHub(sidecarUrl: string, dataDir: string) {
  const recorded: Array<Record<string, unknown>> = [];
  const service = {
    config: { dataDir },
    store: {
      authenticate(token: string) { return token === "valid-gateway-token" ? { id: "client-1", kind: "client" } : null; },
      recordGatewayRequest(value: Record<string, unknown>) { recorded.push(value); },
    },
  } as unknown as PlatformService;
  const app = Fastify({ logger: false, bodyLimit: 6 * 1024 * 1024 });
  await app.register(fastifyWebsocket);
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.all("/gw/*", async (request, reply) => {
    if (await handlePhanthyGateway(request, reply, service, sidecarUrl)) return;
    reply.code(200).send({ fallthrough: true });
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  return { app, url: `http://127.0.0.1:${port}/gw`, recorded };
}

async function post(hubUrl: string, body: unknown, token = "valid-gateway-token") {
  return await fetch(`${hubUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function input(extra: Record<string, unknown> = {}) {
  return {
    model: PHANTHY_GATEWAY_MODEL,
    messages: [{ role: "user", content: "Say only GATEWAY_PHANTHY_OK" }],
    ...extra,
  };
}

const TOOL = { type: "function", function: { name: "read_file", description: "Read a text file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } } };

test("Phanthy gateway advertises safe text model, calls official sidecar, and cleans the ephemeral session", async () => {
  const sidecar = await startSidecar();
  const dataDir = mkdtempSync(join(tmpdir(), "phanthy-gateway-test-"));
  const hub = await startHub(sidecar.url, dataDir);
  try {
    const response = await post(hub.url, input());
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json() as { model: string; choices: Array<{ message: { content: string }; finish_reason: string }> };
    assert.equal(result.model, PHANTHY_GATEWAY_MODEL);
    assert.equal(result.choices[0]?.message.content, EXPECTED);
    assert.equal(result.choices[0]?.finish_reason, "stop");
    const created = sidecar.getCreatedOptions();
    assert.equal(created?.permissionMode, "plan");
    assert.equal(created?.workspaceKind, "task");
    for (let attempt = 0; attempt < 20 && sidecar.sessions.size > 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(sidecar.sessions.size, 0);
    assert.equal(hub.recorded.at(-1)?.status, 200);
    assert.equal(hub.recorded.at(-1)?.engine, "direct");
  } finally {
    await hub.app.close();
    await sidecar.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phanthy gateway relays one declared client tool call and continues only for its bound tool result", async () => {
  const sidecar = await startSidecar({ replies: [TOOL_CALL_TEXT, EXPECTED] });
  const dataDir = mkdtempSync(join(tmpdir(), "phanthy-gateway-tools-"));
  const hub = await startHub(sidecar.url, dataDir);
  const declared = [TOOL];
  let callId = "";
  try {
    const first = await post(hub.url, input({ tools: declared, tool_choice: "auto", parallel_tool_calls: false }));
    assert.equal(first.status, 200, await first.clone().text());
    const firstBody = await first.json() as { choices: Array<{ finish_reason: string; message: { tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }> };
    const calls = firstBody.choices[0]?.message.tool_calls ?? [];
    assert.equal(firstBody.choices[0]?.finish_reason, "tool_calls");
    assert.equal(calls.length, 1);
    callId = calls[0]!.id;
    assert.equal(calls[0]!.function.name, "read_file");
    assert.deepEqual(JSON.parse(calls[0]!.function.arguments), { path: "README.md" });
    assert.equal(sidecar.sessions.size, 1, "pending client tool call should retain its official GUI session");

    const badReplay = await post(hub.url, input({ tools: declared, messages: [
      { role: "user", content: "Read README.md" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_read_file_forged123456", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_read_file_forged123456", content: TOOL_RESULT },
    ] }));
    assert.equal(badReplay.status, 400);

    const continued = await post(hub.url, input({ tools: declared, messages: [
      { role: "user", content: "Read README.md" },
      { role: "assistant", content: null, tool_calls: calls },
      { role: "tool", tool_call_id: callId, content: TOOL_RESULT },
    ] }));
    assert.equal(continued.status, 200, await continued.clone().text());
    const finalBody = await continued.json() as { choices: Array<{ finish_reason: string; message: { content: string; tool_calls?: unknown[] } }> };
    assert.equal(finalBody.choices[0]?.finish_reason, "stop");
    assert.equal(finalBody.choices[0]?.message.content, EXPECTED);
    assert.equal(finalBody.choices[0]?.message.tool_calls, undefined);
    for (let attempt = 0; attempt < 20 && sidecar.sessions.size > 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(sidecar.sessions.size, 0);
    assert.match(sidecar.prompts[0]!, /read_file/);
    assert.match(sidecar.prompts[1]!, /client executed read_file/);
    assert.match(sidecar.prompts[1]!, /README preview/);
  } finally {
    await hub.app.close();
    await sidecar.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phanthy gateway rejects tools, streaming, non-text messages, and unauthorized callers before creating sessions", async () => {
  const sidecar = await startSidecar();
  const dataDir = mkdtempSync(join(tmpdir(), "phanthy-gateway-test-"));
  const hub = await startHub(sidecar.url, dataDir);
  try {
    assert.equal((await post(hub.url, input({ tools: [{ type: "function", function: { name: "read_file" } }], tool_choice: "required" }))).status, 400);
    assert.equal((await post(hub.url, input({ stream: "yes" }))).status, 400);
    assert.equal((await post(hub.url, input({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid/image.png" } }] }] }))).status, 400);
    assert.equal((await post(hub.url, input(), "invalid-token")).status, 401);
    assert.equal(sidecar.sessions.size, 0);
    assert.equal(sidecar.getCreatedOptions(), null);
  } finally {
    await hub.app.close();
    await sidecar.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phanthy gateway streams a client tool call as OpenAI SSE chunks", async () => {
  const sidecar = await startSidecar({ replies: [TOOL_CALL_TEXT] });
  const dataDir = mkdtempSync(join(tmpdir(), "phanthy-gateway-stream-test-"));
  const hub = await startHub(sidecar.url, dataDir);
  try {
    const response = await post(hub.url, input({ tools: [TOOL], tool_choice: "auto", parallel_tool_calls: false, stream: true }));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const body = await response.text();
    assert.match(body, /"finish_reason":"tool_calls"/);
    assert.match(body, /"name":"read_file"/);
    assert.match(body, /data: \[DONE\]/);
  } finally {
    await hub.app.close();
    await sidecar.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phanthy gateway rejects JSON bodies above its bounded 4 MiB cap", async () => {
  const sidecar = await startSidecar();
  const dataDir = mkdtempSync(join(tmpdir(), "phanthy-gateway-body-cap-"));
  const hub = await startHub(sidecar.url, dataDir);
  try {
    const body = input({ tool_choice: "required", metadata: "x".repeat(4 * 1024 * 1024) });
    const response = await post(hub.url, body);
    assert.equal(response.status, 413);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "request_too_large");
    assert.equal(sidecar.sessions.size, 0);
  } finally {
    await hub.app.close();
    await sidecar.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phanthy gateway accepts large but bounded function schemas above the legacy 64 KiB cap", async () => {
  const sidecar = await startSidecar({ replies: [EXPECTED] });
  const dataDir = mkdtempSync(join(tmpdir(), "phanthy-gateway-large-test-"));
  const hub = await startHub(sidecar.url, dataDir);
  try {
    const largeTools = Array.from({ length: 5 }, (_, toolIndex) => ({ type: "function", function: { name: `large_schema_tool_${toolIndex}`, description: "Large bounded tool schema", parameters: { type: "object", properties: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`field_${index}`, { type: "string", description: `metadata-${index}-${"x".repeat(1300)}` }])) } } }));
    const body = input({ tools: largeTools, tool_choice: "none" });
    assert.ok(Buffer.byteLength(JSON.stringify(body)) > 64 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 1024 * 1024);
    const response = await post(hub.url, body);
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json() as { choices: Array<{ message: { content: string } }> };
    assert.equal(result.choices[0]?.message.content, EXPECTED);
  } finally {
    await hub.app.close();
    await sidecar.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Phanthy gateway only intercepts its explicit virtual model", async () => {
  const sidecar = await startSidecar();
  const dataDir = mkdtempSync(join(tmpdir(), "phanthy-gateway-test-"));
  const hub = await startHub(sidecar.url, dataDir);
  try {
    const response = await post(hub.url, { model: "other-model", messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { fallthrough: true });
    assert.equal(sidecar.sessions.size, 0);
  } finally {
    await hub.app.close();
    await sidecar.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
