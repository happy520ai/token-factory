import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { MaiaClient, MaiaSessionStore } from "@coding-hub/engines";
import { handleMaiaGateway } from "../src/maia-gateway.js";
import type { PlatformService } from "../src/service.js";

/**
 * Integration tests drive the real handler over real HTTP with mocked
 * transport/auth. No network credentials or persisted data are touched.
 */
const WORKSPACE = "0686dc58-7e43-4650-8926-e46ff2ec2d60";
const USER = "00000000-0000-4000-8000-000000000001";
const CHAT = "0686dc58-7e43-4650-8926-e46ff2ec2d61";
const OPEN_PACKET = '0{"sid":"abc","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}';

interface Frame { type: string; [key: string]: unknown }

class FakeSocket {
  sent: string[] = [];
  readyState = 0;
  binaryType = "";
  closed = false;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(readonly url: string, private script: Frame[] = []) {}
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void { this.listeners.get(type)?.delete(listener); }
  send(packet: string): void { this.sent.push(packet); }
  close(): void { this.closed = true; this.readyState = 3; }
  frame(frame: Frame): void { this.raw(`2/chat,${JSON.stringify(["message", frame])}`); }
  raw(packet: string): void { this.emit("message", { data: packet }); }
  finish(): void { this.readyState = 3; this.emit("close", {}); }
  private emit(type: string, event: unknown): void { for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event); }
  private outbound(): Array<Record<string, unknown>> {
    return this.sent.filter((packet) => packet.startsWith("2/chat,"))
      .map((packet) => JSON.parse(packet.slice("2/chat,".length))[1] as Record<string, unknown>);
  }
  private async waitFor(type: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const found = this.outbound().find((item) => item.type === type);
      if (found) return found;
      await tick();
    }
    throw new Error(`client did not send ${type}`);
  }
  async run(): Promise<void> {
    await tick(); this.readyState = 1; this.emit("open", {});
    await tick(); this.raw(OPEN_PACKET);
    await tick(); this.raw('40/chat,{"sid":"ns1"}');
    const auth = await this.waitFor("CHAT_AUTHENTICATE");
    const authFailure = this.script.find((frame) => frame.type === "CHAT_AUTHENTICATION_REQUIRED");
    if (authFailure) {
      await tick(); this.frame({ ...authFailure, authenticationId: auth.authenticationId });
      await tick(); this.finish(); return;
    }
    await tick(); this.frame({ type: "CHAT_AUTHENTICATED", authenticationId: auth.authenticationId, expiresAt: Date.now() + 60_000 });
    const subscribe = await this.waitFor("CHAT_SUBSCRIBE");
    await tick(); this.frame({ type: "CHAT_SUBSCRIBED", chatId: subscribe.chatId, materialized: true, generationStatus: "IDLE", workflowRun: null });
    for (const frame of this.script) {
      if (frame.type === "CHAT_AUTHENTICATION_REQUIRED" || frame.type === "CHAT_SUBSCRIBED") continue;
      await tick(); this.frame({ chatId: CHAT, ...frame });
    }
    await tick(); this.finish();
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
interface HarnessOptions { script?: Frame[]; sessions?: Array<[string, string]>; admin?: boolean }

async function harness(options: HarnessOptions = {}) {
  const sockets: FakeSocket[] = [];
  const sessions = new MaiaSessionStore();
  for (const [id, accessToken] of options.sessions ?? []) {
    sessions.set(id, { accessToken, workspaceId: WORKSPACE, userId: USER }, {
      webSocket: ((url: string) => {
        const socket = new FakeSocket(url, options.script ?? []);
        sockets.push(socket);
        void socket.run();
        return socket as unknown as WebSocket;
      }) as never,
      fetch: (async () => new Response(OPEN_PACKET, { status: 200 })) as never,
    });
  }
  const accounts = new Map<string, Record<string, unknown>>();
  const service = {
    sessionSecret: "test-session-secret",
    store: {
      authenticate: (token: string) => token === "test-token"
        ? { id: options.admin === false ? "client-1" : "admin", kind: options.admin === false ? "client" : "admin", via: "token" }
        : null,
      recordGatewayRequest: () => {},
      kvGetJson: (_key: string, fallback: unknown) => fallback,
      kvSetJson: () => {},
    },
    maiaSessions: sessions,
    maiaAuth: {
      login: async (input: Record<string, unknown>) => {
        const account = { id: "account-1", label: String(input.email), workspaceId: String(input.workspaceId), userId: USER, connected: true, expiresAt: Date.now() + 60_000 };
        accounts.set(account.id, account);
        return account;
      },
      refresh: async (id: string) => accounts.get(id) ?? { id, label: "test", workspaceId: WORKSPACE, userId: USER, connected: true, expiresAt: Date.now() + 60_000 },
      list: () => [...accounts.values()],
      delete: async (id: string) => accounts.delete(id),
    },
  } as unknown as PlatformService;
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.all("/gw/*", async (request, reply) => {
    if (await handleMaiaGateway(request, reply, service)) return;
    reply.code(200).send({ fallthrough: true });
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("hub did not bind");
  return { url: `http://127.0.0.1:${address.port}/gw`, sockets, close: async () => { await app.close(); } };
}

const AUTH = { authorization: "Bearer test-token", "content-type": "application/json" };
function chatBody(model: string, extra: Record<string, unknown> = {}) {
  return { model, messages: [{ role: "user", content: "Say hi." }], chatId: CHAT, ...extra };
}
async function post(url: string, path: string, body: unknown, headers: Record<string, string> = AUTH) {
  const response = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: response.status, text: await response.text() };
}

test("Maia GW: capabilities document the polling login and non-stream interface", async () => {
  const h = await harness();
  try {
    const response = await fetch(`${h.url}/maia/capabilities`, { headers: { authorization: "Bearer test-token" } });
    assert.equal(response.status, 200);
    const caps = await response.json() as Record<string, any>;
    assert.equal(caps.protocol.kind, "maia-socketio-chat");
    assert.equal(caps.auth.oauthAvailable, false);
    assert.match(caps.auth.login, /email\/password/);
    assert.equal(caps.protocol.streaming, false);
  } finally { await h.close(); }
});

test("Maia GW: non-MAIA chat falls through untouched", async () => {
  const h = await harness({ sessions: [["default", "tok"]] });
  try {
    const { status, text } = await post(h.url, "/v1/chat/completions", chatBody("gpt-6.2-sol"));
    assert.equal(status, 200);
    assert.equal(JSON.parse(text).fallthrough, true);
    assert.equal(h.sockets.length, 0);
  } finally { await h.close(); }
});

test("Maia GW: MAIA calls require an authenticated local gateway client", async () => {
  const h = await harness({ sessions: [["default", "upstream-access-token"]] });
  try {
    const response = await fetch(`${h.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(chatBody("maia/gpt-6.2-sol")) });
    assert.equal(response.status, 401);
    assert.equal(h.sockets.length, 0);
  } finally { await h.close(); }
});

test("Maia GW: stream=true is explicitly rejected", async () => {
  const h = await harness({ sessions: [["default", "tok"]] });
  try {
    const { status, text } = await post(h.url, "/v1/chat/completions", chatBody("maia/gpt-6.2-sol", { stream: true }));
    assert.equal(status, 400);
    assert.equal(JSON.parse(text).error.code, "stream_not_supported");
    assert.equal(h.sockets.length, 0);
  } finally { await h.close(); }
});

test("Maia GW: completion uses auth-subscribe-query order and OpenAI response", async () => {
  const h = await harness({ sessions: [["default", "upstream-token"]], script: [
    { type: "MAIA_STREAM", requestId: "foreign", msgId: "m0", msg: "ignore" },
    { type: "MAIA_STREAM", msgId: "m1", msg: "Hello" },
    { type: "MAIA_AUTO_MODEL_SELECTED", msgId: "m1", selectedModel: "gpt-6.2-sol" },
    { type: "MAIA_REQUEST_FINISH" },
  ] });
  try {
    const { status, text } = await post(h.url, "/v1/chat/completions", chatBody("maia/auto"));
    assert.equal(status, 200);
    const body = JSON.parse(text) as Record<string, any>;
    assert.equal(body.object, "chat.completion");
    assert.equal(body.choices[0].message.content, "Hello");
    assert.equal(body.maia.selectedModel, "gpt-6.2-sol");
    const sent = h.sockets[0]!.sent.filter((packet) => packet.startsWith("2/chat,"))
      .map((packet) => JSON.parse(packet.slice("2/chat,".length))[1] as Record<string, unknown>);
    assert.deepEqual(sent.filter((m) => ["CHAT_AUTHENTICATE", "CHAT_SUBSCRIBE", "MAIA_AGENT_QUERY"].includes(String(m.type))).map((m) => m.type), ["CHAT_AUTHENTICATE", "CHAT_SUBSCRIBE", "MAIA_AGENT_QUERY"]);
    assert.ok(sent.filter((m) => m.type === "MAIA_AGENT_QUERY").every((m) => m.token === "upstream-token"));
    assert.ok(!JSON.stringify(body).includes("upstream-token"));
  } finally { await h.close(); }
});

test("Maia GW: empty prompts and absent MAIA account are actionable failures", async () => {
  const h = await harness();
  try {
    const empty = await post(h.url, "/v1/chat/completions", { model: "maia/gpt-6.2-sol", chatId: CHAT, messages: [{ role: "user", content: " " }] });
    assert.equal(empty.status, 400);
    assert.equal(JSON.parse(empty.text).error.code, "invalid_request");
    const absent = await post(h.url, "/v1/chat/completions", chatBody("maia/gpt-6.2-sol"));
    assert.equal(absent.status, 503);
    assert.equal(JSON.parse(absent.text).error.code, "maia_no_session");
  } finally { await h.close(); }
});

test("Maia GW: MAIA email login is admin-only and never returns credentials", async () => {
  const h = await harness({ admin: false });
  try {
    const denied = await post(h.url, "/maia/accounts", { email: "owner@example.com", password: "secret", workspaceId: WORKSPACE });
    assert.equal(denied.status, 403);
  } finally { await h.close(); }
});

test("Maia GW: login validates required fields before calling auth manager", async () => {
  const h = await harness();
  try {
    for (const body of [{ email: "owner@example.com", password: "secret" }, { email: "owner@example.com", password: "secret", workspaceId: "bad" }]) {
      const { status } = await post(h.url, "/maia/accounts", body);
      assert.equal(status, 400);
    }
    const created = await post(h.url, "/maia/accounts", { email: "owner@example.com", password: "secret", workspaceId: WORKSPACE });
    assert.equal(created.status, 201);
    assert.ok(!created.text.includes("secret"));
    assert.ok(!created.text.includes("access_token"));
    const listed = await fetch(`${h.url}/maia/accounts`, { headers: { authorization: "Bearer test-token" } });
    const accounts = await listed.json() as { accounts: Array<Record<string, unknown>> };
    assert.equal(accounts.accounts.length, 1);
  } finally { await h.close(); }
});

test("Maia GW: refresh and delete use account ids and do not expose refresh tokens", async () => {
  const h = await harness();
  try {
    await post(h.url, "/maia/accounts", { email: "owner@example.com", password: "secret", workspaceId: WORKSPACE });
    const refreshed = await fetch(`${h.url}/maia/accounts/account-1/refresh`, { method: "POST", headers: { authorization: "Bearer test-token" } });
    assert.equal(refreshed.status, 200);
    assert.ok(!(await refreshed.text()).includes("refresh_token"));
    const removed = await fetch(`${h.url}/maia/accounts/account-1`, { method: "DELETE", headers: { authorization: "Bearer test-token" } });
    assert.equal(removed.status, 200);
  } finally { await h.close(); }
});
