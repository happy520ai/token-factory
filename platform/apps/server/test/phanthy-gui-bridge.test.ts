import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import Fastify from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { WebSocket, WebSocketServer } from "ws";
import { registerPhanthyGuiRoutes } from "../src/phanthy-gui-bridge.js";

const ORIGIN = "http://console.test";

type Json = Record<string, unknown>;

async function startSidecar() {
  let next = 0;
  const sessions = new Map<string, Json>();
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as Json : {};
      if (request.method === "GET" && path === "/health") return send(response, 200, { status: "ok" });
      if (request.method === "GET" && path === "/api/status") return send(response, 200, { status: "ok", version: "2.56.1" });
      if (request.method === "GET" && path === "/api/models") return send(response, 200, { models: [{ id: "phanthy/Phai-A1", recommended: true }] });
      if (request.method === "GET" && path === "/api/sessions") return send(response, 200, { sessions: [...sessions.values()] });
      if (request.method === "POST" && path === "/api/sessions") {
        const id = `ses_test_${++next}`;
        const session = { id, title: "New Session", workDir: body.workDir ?? null, messageCount: 0 };
        sessions.set(id, session);
        return send(response, 201, { sessionId: id, workDir: session.workDir, workspaceKind: body.workspaceKind ?? "space" });
      }
      const match = path.match(/^\/api\/sessions\/([^/]+)(\/messages)?$/);
      if (match && sessions.has(match[1])) {
        if (request.method === "GET" && match[2]) return send(response, 200, { messages: [] });
        if (request.method === "GET") return send(response, 200, sessions.get(match[1]));
        if (request.method === "DELETE") { sessions.delete(match[1]); return send(response, 200, { ok: true }); }
      }
      send(response, 404, { error: "not found" });
    });
  });
  const sockets = new Set<WebSocket>();
  const socketServer = new WebSocketServer({ server });
  socketServer.on("connection", (socket, request) => {
    sockets.add(socket);
    const id = request.url?.match(/^\/ws\/([^?]+)/)?.[1] ?? "";
    socket.send(JSON.stringify({ type: "connected", sessionId: decodeURIComponent(id), latestEventSequence: 0 }));
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Json;
      if (frame.type === "user_message") {
        socket.send(JSON.stringify({ type: "user_message_ack", clientMessageId: frame.clientMessageId, accepted: true }));
        socket.send(JSON.stringify({ type: "message_complete", reason: "completed", scope: frame.clientMessageId }));
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      for (const socket of sockets) socket.terminate();
      socketServer.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function send(response: import("node:http").ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function headers(owner: string, origin = ORIGIN): Record<string, string> {
  return { authorization: owner, origin, "content-type": "application/json" };
}

async function openBridgeSocket(url: string, owner: string): Promise<{ socket: WebSocket; messages: Json[] }> {
  const socket = new WebSocket(url, { headers: { authorization: owner, origin: ORIGIN }, handshakeTimeout: 5000 });
  const messages: Json[] = [];
  socket.on("message", (data, binary) => { if (!binary) messages.push(JSON.parse(data.toString()) as Json); });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("bridge websocket timeout")), 5000);
    socket.once("open", () => { clearTimeout(timer); resolve(); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  return { socket, messages };
}

async function waitFor(messages: Json[], type: string): Promise<Json> {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    const found = messages.find((message) => message.type === type);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`missing bridge event ${type}`);
}

test("Phanthy GUI bridge proxies official REST/WS and isolates owners", async () => {
  const sidecar = await startSidecar();
  const app = Fastify({ logger: false });
  await app.register(fastifyWebsocket);
  registerPhanthyGuiRoutes(app, {
    sidecarUrl: sidecar.url,
    publicOrigin: ORIGIN,
    authorize: (request) => request.headers.authorization ? String(request.headers.authorization) : null,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/api/phanthy/gui`;
  const wsBase = `ws://127.0.0.1:${port}/api/phanthy/gui`;
  try {
    assert.equal((await fetch(`${base}/status`)).status, 401);
    assert.equal((await fetch(`${base}/status`, { headers: headers("owner-a", "http://evil.test") })).status, 403);
    const modelsResponse = await fetch(`${base}/models`, { headers: headers("owner-a") });
    assert.equal(modelsResponse.status, 200);
    assert.deepEqual((await modelsResponse.json() as { models: Array<{ id: string }> }).models.map((model) => model.id), ["phanthy/Phai-A1"]);
    const createdResponse = await fetch(`${base}/sessions`, { method: "POST", headers: headers("owner-a"), body: JSON.stringify({ workDir: "F:/token管理工厂", workspaceKind: "space" }) });
    const createdBody = await createdResponse.clone().text();
    assert.equal(createdResponse.status, 201, createdBody);
    const created = JSON.parse(createdBody) as { id: string; title: string };
    assert.equal(created.title, "New Session");

    const otherStatus = await fetch(`${base}/status`, { headers: headers("owner-b") });
    assert.equal(otherStatus.status, 200);
    assert.deepEqual((await otherStatus.json() as { sessions: unknown[] }).sessions, []);
    assert.equal((await fetch(`${base}/sessions/${created.id}`, { headers: headers("owner-b") })).status, 404);

    const ticketResponse = await fetch(`${base}/sessions/${created.id}/ticket`, { method: "POST", headers: headers("owner-a"), body: "{}" });
    assert.equal(ticketResponse.status, 200);
    const { ticket } = await ticketResponse.json() as { ticket: string };
    const bridge = await openBridgeSocket(`${wsBase}/sessions/${created.id}/stream?ticket=${encodeURIComponent(ticket)}`, "owner-a");
    await waitFor(bridge.messages, "bridge_ready");
    await waitFor(bridge.messages, "connected");
    bridge.socket.send(JSON.stringify({ type: "set_runtime_config", providerId: null, modelId: "phanthy/not-in-catalog" }));
    const rejected = await waitFor(bridge.messages, "error");
    assert.match(String(rejected.message), /模型不在官方目录/);
    bridge.socket.close();

    const ticketForPrompt = await fetch(`${base}/sessions/${created.id}/ticket`, { method: "POST", headers: headers("owner-a"), body: "{}" });
    const promptTicket = (await ticketForPrompt.json() as { ticket: string }).ticket;
    const promptBridge = await openBridgeSocket(`${wsBase}/sessions/${created.id}/stream?ticket=${encodeURIComponent(promptTicket)}`, "owner-a");
    await waitFor(promptBridge.messages, "connected");
    promptBridge.socket.send(JSON.stringify({ type: "set_runtime_config", providerId: null, modelId: "phanthy/Phai-A1" }));
    promptBridge.socket.send(JSON.stringify({ type: "user_message", content: "PHANTHY_BRIDGE_OK", clientMessageId: "msg_test_1" }));
    const ack = await waitFor(promptBridge.messages, "user_message_ack");
    assert.equal(ack.accepted, true);
    assert.equal(ack.clientMessageId, "msg_test_1");
    promptBridge.socket.close();
    bridge.socket.close();

    const secondTicketResponse = await fetch(`${base}/sessions/${created.id}/ticket`, { method: "POST", headers: headers("owner-a"), body: "{}" });
    const secondTicket = (await secondTicketResponse.json() as { ticket: string }).ticket;
    const second = await openBridgeSocket(`${wsBase}/sessions/${created.id}/stream?ticket=${encodeURIComponent(secondTicket)}`, "owner-a");
    second.socket.close();
    await assert.rejects(() => openBridgeSocket(`${wsBase}/sessions/${created.id}/stream?ticket=${encodeURIComponent(secondTicket)}`, "owner-a"));
  } finally {
    if (app.server.listening) await app.close();
    await sidecar.close();
  }
});
