import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AcpConnection, AcpProtocolError } from "../src/acp-protocol.js";
import { AcpError, AcpHost, type AcpChild, type AcpSpawn } from "../src/acp-host.js";

/** 假子进程：stdin/stdout 用 PassThrough，行协议与真进程一致。 */
class FakeChild extends EventEmitter implements AcpChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  constructor(readonly pid = 4242) { super(); }
  send(message: unknown): void { this.stdout.write(`${JSON.stringify(message)}\n`); }
  kill(): boolean { this.killed = true; this.emit("exit", 0, null); return true; }
}

interface FakeAgent {
  child: FakeChild;
  argv: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }>;
  received: Array<Record<string, unknown>>;
  permissionOutcome?: unknown;
  /** 期间模型 Key 被注入时的原文，用来验打码。 */
  modelKey: string;
}

/** 一个最小 ACP Agent：initialize / session/new / session/prompt + 权限请求。 */
function createFakeSpawner(modelKey = "sk-nuwax-secret-abcdef"): { spawner: AcpSpawn; agent: FakeAgent } {
  const agent: FakeAgent = { child: null as unknown as FakeChild, argv: [], received: [], modelKey };
  const spawner: AcpSpawn = (command, args, options) => {
    const child = new FakeChild();
    agent.child = child;
    agent.argv.push({ command, args, env: options.env });
    let buffer = "";
    child.stdin.on("data", (chunk: Buffer | string) => {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) handle(JSON.parse(line));
        index = buffer.indexOf("\n");
      }
    });
    const handle = (message: Record<string, unknown>): void => {
      agent.received.push(message);
      if (message.id === 99) {
        agent.permissionOutcome = message.result;
        child.send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
        return;
      }
      if (message.method === "initialize") {
        child.send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        return;
      }
      if (message.method === "session/new") {
        child.send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "sess-1" } });
        return;
      }
      if (message.method === "session/prompt") {
        promptId = message.id as number;
        child.send({
          jsonrpc: "2.0", id: 99, method: "session/request_permission",
          params: {
            sessionId: "sess-1",
            options: [
              { optionId: "deny-1", kind: "reject_once" },
              { optionId: "allow-1", kind: "allow_once" },
            ],
          },
        });
        return;
      }
    };
    let promptId: number | string = 0;
    return child;
  };
  return { spawner, agent };
}

function tempWorkspace(): { root: string; cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), "acp-host-"));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("AcpConnection 配对请求/响应并分发通知", async () => {
  const written: string[] = [];
  const notifications: Array<{ method: string; params: unknown }> = [];
  const connection = new AcpConnection({
    write: (line) => written.push(line),
    onNotification: (method, params) => notifications.push({ method, params }),
  });
  const promise = connection.request<{ ok: string }>("ping", { n: 1 });
  const sent = JSON.parse(written[0]!);
  assert.equal(sent.method, "ping");
  connection.feed(`${JSON.stringify({ jsonrpc: "2.0", method: "progress", params: { step: 1 } })}\n`);
  connection.feed(`${JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: { ok: "pong" } })}\n`);
  assert.deepEqual(await promise, { ok: "pong" });
  assert.deepEqual(notifications, [{ method: "progress", params: { step: 1 } }]);
  connection.close();
});

test("AcpConnection 错误响应与超时都 reject", async () => {
  const connection = new AcpConnection({ write: () => {}, requestTimeoutMs: 20 });
  const failed = connection.request("boom");
  const id = 1;
  connection.feed(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "no method" } })}\n`);
  await assert.rejects(failed, (error: unknown) => error instanceof AcpProtocolError && error.code === -32601);
  await assert.rejects(connection.request("slow"), (error: unknown) => error instanceof AcpProtocolError && error.code === 408);
  connection.close();
});

test("AcpConnection 对 Agent 反向请求用 onRequest 回包", () => {
  const written: string[] = [];
  const connection = new AcpConnection({
    write: (line) => written.push(line),
    onRequest: (method, params) => ({ method, params }),
  });
  connection.feed(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "fs/read_text_file", params: { path: "a" } })}\n`);
  assert.deepEqual(JSON.parse(written[0]!), {
    jsonrpc: "2.0", id: 7, result: { method: "fs/read_text_file", params: { path: "a" } },
  });
  connection.close();
});

test("AcpHost 建会话、跑一轮 prompt、事件打码", async () => {
  const workspace = tempWorkspace();
  const { spawner, agent } = createFakeSpawner();
  const host = new AcpHost({
    workspaceRoot: workspace.root,
    spawn: spawner,
    idleMinutes: 60,
    promptTimeoutMs: 2_000,
    launch: () => ({
      command: "node",
      args: ["agent.js"],
      cwd: workspace.root,
      env: { NUWAX_API_KEY: "sk-nuwax-secret-abcdef", NUWAX_MODEL: "DeepSeek-V4.1-Flash-ali" },
    }),
  });
  try {
    await host.createSession("owner-a", { title: "首轮", approval: "deny" });
    assert.equal(agent.argv.length, 1);
    assert.equal(agent.argv[0]!.env.NUWAX_MODEL, "DeepSeek-V4.1-Flash-ali");
    const result = await host.prompt("owner-a", "sess-1", "你好");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(agent.received.find((m) => m.method === "session/prompt")!.params !== undefined, true);
    // 权限请求按 deny 策略回 cancelled
    assert.deepEqual(agent.permissionOutcome, { outcome: { outcome: "cancelled" } });
    const redacted = host.events("owner-a", "sess-1").events.find((event) => event.type === "permission");
    assert.ok(redacted, "应有权限事件");
    assert.equal(JSON.stringify(host.status()).includes("sk-nuwax-secret-abcdef"), false);
  } finally {
    await host.close();
    workspace.cleanup();
  }
});

test("AcpHost 审批 allow 时自动选 allow 类选项", async () => {
  const workspace = tempWorkspace();
  const { spawner, agent } = createFakeSpawner();
  const host = new AcpHost({
    workspaceRoot: workspace.root,
    spawn: spawner,
    idleMinutes: 60,
    promptTimeoutMs: 2_000,
    launch: () => ({ command: "node", args: ["agent.js"], cwd: workspace.root, env: { NUWAX_API_KEY: "sk-nuwax-secret-abcdef" } }),
  });
  try {
    await host.createSession("owner-a", { approval: "allow" });
    await host.prompt("owner-a", "sess-1", "跑一下");
    assert.deepEqual(agent.permissionOutcome, { outcome: { outcome: "selected", optionId: "allow-1" } });
  } finally {
    await host.close();
    workspace.cleanup();
  }
});

test("AcpHost 拒绝越界工作目录、隔离 owner、限制会话数", async () => {
  const workspace = tempWorkspace();
  const { spawner } = createFakeSpawner();
  const host = new AcpHost({
    workspaceRoot: workspace.root,
    spawn: spawner,
    idleMinutes: 60,
    maxSessionsPerOwner: 1,
    promptTimeoutMs: 2_000,
    launch: () => ({ command: "node", args: ["agent.js"], cwd: workspace.root, env: {} }),
  });
  try {
    await assert.rejects(host.createSession("owner-a", { cwd: "../evil" }), (error: unknown) =>
      error instanceof AcpError && error.status === 400);
    await host.createSession("owner-a", {});
    await assert.rejects(host.createSession("owner-a", {}), (error: unknown) =>
      error instanceof AcpError && error.status === 409);
    assert.throws(() => host.getSession("owner-b", "sess-1"), (error: unknown) =>
      error instanceof AcpError && error.status === 404);
  } finally {
    await host.close();
    workspace.cleanup();
  }
});

test("AcpHost ownerWorkspace 为不同管理员分配独立根目录", async () => {
  const workspace = tempWorkspace();
  const { spawner, agent } = createFakeSpawner();
  const host = new AcpHost({
    workspaceRoot: workspace.root,
    ownerWorkspace: true,
    spawn: spawner,
    launch: (_owner, input) => ({ command: "node", args: ["agent.js"], cwd: input.workspace, env: {} }),
  });
  try {
    const first = await host.createSession("owner-a", {});
    const second = await host.createSession("owner-b", {});
    assert.notEqual(first.cwd, second.cwd);
    assert.ok(first.cwd.startsWith(workspace.root));
    assert.ok(second.cwd.startsWith(workspace.root));
    assert.equal(agent.argv.length, 2);
  } finally {
    await host.close();
    workspace.cleanup();
  }
});

test("AcpHost 可用环境白名单避免把服务端秘密传给 Agent", async () => {
  const workspace = tempWorkspace();
  const { spawner, agent } = createFakeSpawner();
  const previous = process.env.CODING_HUB_TEST_SECRET;
  process.env.CODING_HUB_TEST_SECRET = "secret-that-must-stay-server-side";
  try {
    const host = new AcpHost({
      workspaceRoot: workspace.root,
      spawn: spawner,
      envAllowlist: ["PATH"],
      launch: () => ({ command: "node", args: ["agent.js"], cwd: workspace.root, env: {} }),
    });
    try {
      await host.createSession("owner-a", {});
      assert.equal(agent.argv[0]!.env.PATH, process.env.PATH);
      assert.equal(agent.argv[0]!.env.CODING_HUB_TEST_SECRET, undefined);
      assert.equal(agent.argv[0]!.env.PLATFORM_ADMIN_TOKEN, undefined);
    } finally {
      await host.close();
    }
  } finally {
    if (previous === undefined) delete process.env.CODING_HUB_TEST_SECRET;
    else process.env.CODING_HUB_TEST_SECRET = previous;
    workspace.cleanup();
  }
});

test("AcpHost 未配置凭证时 status 给出原因而不是崩溃", async () => {
  const workspace = tempWorkspace();
  const host = new AcpHost({
    workspaceRoot: workspace.root,
    spawn: createFakeSpawner().spawner,
    launch: () => { throw new Error("尚未完成 Nuwax 模型授权"); },
  });
  try {
    const status = host.status();
    assert.equal(status.configured, false);
    assert.match(status.issues[0]!, /尚未完成 Nuwax 模型授权/);
  } finally {
    await host.close();
    workspace.cleanup();
  }
});

test("ACP HTTP/WS 路由：鉴权、会话、事件流、owner 隔离", async () => {
  const Fastify = (await import("fastify")).default;
  const fastifyWebsocket = (await import("@fastify/websocket")).default;
  const { WebSocket } = await import("ws");
  const { registerAcpRoutes } = await import("../src/acp-routes.js");
  const workspace = tempWorkspace();
  const { spawner } = createFakeSpawner();
  const host = new AcpHost({
    workspaceRoot: workspace.root,
    spawn: spawner,
    idleMinutes: 60,
    promptTimeoutMs: 2_000,
    maxSessionsPerOwner: 2,
    launch: () => ({ command: "node", args: ["agent.js"], cwd: workspace.root, env: { NUWAX_API_KEY: "sk-nuwax-secret-abcdef" } }),
  });
  const app = Fastify({ logger: false });
  await app.register(fastifyWebsocket);
  const ORIGIN = "http://console.test";
  registerAcpRoutes(app, {
    host,
    publicOrigin: ORIGIN,
    authorize: (request) => (request.headers.authorization ? String(request.headers.authorization) : null),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const headers = (owner: string) => ({ authorization: owner, origin: ORIGIN });
  try {
    const anon = await fetch(`${base}/api/acp/status`);
    assert.equal(anon.status, 401);

    const status = await fetch(`${base}/api/acp/status`, { headers: headers("owner-a") });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).configured, true);

    const bad = await fetch(`${base}/api/acp/sessions`, {
      method: "POST", headers: { ...headers("owner-a"), "content-type": "text/plain" }, body: "{}",
    });
    assert.equal(bad.status, 415);

    const created = await fetch(`${base}/api/acp/sessions`, {
      method: "POST",
      headers: { ...headers("owner-a"), "content-type": "application/json" },
      body: JSON.stringify({ title: "路由会话" }),
    });
    assert.equal(created.status, 201);
    const session = await created.json();
    assert.equal(session.id, "sess-1");

    // 事件流：先连 WS，再发 prompt，断言收到 chunk 与权限事件
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/acp/sessions/sess-1/stream`, { headers: headers("owner-a") });
    const messages: Array<Record<string, unknown>> = [];
    ws.on("message", (data: Buffer) => messages.push(JSON.parse(String(data))));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws handshake timeout")), 5_000);
      ws.once("open", () => { clearTimeout(timer); resolve(); });
      ws.once("error", reject);
    });

    const prompt = await fetch(`${base}/api/acp/sessions/sess-1/prompt`, {
      method: "POST",
      headers: { ...headers("owner-a"), "content-type": "application/json" },
      body: JSON.stringify({ text: "你好" }),
    });
    assert.equal(prompt.status, 200);
    assert.equal((await prompt.json()).stopReason, "end_turn");

    const events = await fetch(`${base}/api/acp/sessions/sess-1/events?after=0`, { headers: headers("owner-a") });
    const payload = await events.json();
    assert.ok(payload.events.some((event: { type: string }) => event.type === "permission"));

    for (let i = 0; i < 100 && !messages.some((m) => m.type === "event"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(messages.some((m) => m.type === "ready"), "WS 应收到 ready");
    assert.ok(messages.some((m) => m.type === "event"), "WS 应收到事件");
    ws.close();

    // 别的 owner 看不到
    const foreign = await fetch(`${base}/api/acp/sessions/sess-1`, { headers: headers("owner-b") });
    assert.equal(foreign.status, 404);

    const closed = await fetch(`${base}/api/acp/sessions/sess-1`, { method: "DELETE", headers: headers("owner-a") });
    assert.equal(closed.status, 200);
  } finally {
    await app.close();
    await host.close();
    workspace.cleanup();
  }
});
