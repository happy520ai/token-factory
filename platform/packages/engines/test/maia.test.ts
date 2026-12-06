import { test } from "node:test";
import assert from "node:assert/strict";
import { MaiaClient, MaiaClientError, type MaiaQueryInput, type MaiaSession } from "@coding-hub/engines";

const session: MaiaSession = {
  accessToken: "fixture-access-token",
  workspaceId: "0686dc58-7e43-4650-8926-e46ff2ec2d60",
  userId: "00000000-0000-4000-8000-000000000001",
};
const chatId = "0686dc58-7e43-4650-8926-e46ff2ec2d61";
const input: MaiaQueryInput = { chatId, msg: "Say hi.", model: "gpt-6.2-sol", effort: "low" };

/** Handshake response, exactly as the live server sends it. */
const OPEN_PACKET = '0{"sid":"SsLaUHkuBMLmSAyJABdH","upgrades":["websocket"],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}';

/** One macrotask turn, so an awaiting client can advance between frames. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface Frame {
  type: string;
  [key: string]: unknown;
}

/**
 * A Socket.IO test double. It records what the client sends and replays a
 * scripted frame sequence, so the whole query path is exercised offline.
 */
class FakeSocket {
  static instances: FakeSocket[] = [];
  sent: string[] = [];
  readyState = 0;
  binaryType = "";
  closed = false;
  private listeners = new Map<string, Set<(event: unknown) => void>>();
  private script: Frame[];
  private onScripted: ((socket: FakeSocket) => void) | undefined;

  constructor(url: string, script: Frame[] = [], onScripted?: (socket: FakeSocket) => void) {
    this.url = url;
    this.script = [...script];
    this.onScripted = onScripted;
    FakeSocket.instances.push(this);
  }

  readonly url: string;

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(packet: string): void {
    this.sent.push(packet);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  // ── test-side driving ────────────────────────────────────────────────────
  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  /** Deliver one standard Engine.IO message carrying a Socket.IO event. */
  frame(frame: Frame): void {
    this.raw(`2/chat,${JSON.stringify(["message", frame])}`);
  }

  /** Deliver an Engine.IO ping; the client must answer with a pong. */
  ping(): void {
    this.raw("2");
  }

  raw(packet: string): void {
    this.emit("message", { data: packet });
  }

  finish(): void {
    this.readyState = 3;
    this.emit("close", {});
  }

  private emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  private sentMessages(): Array<Record<string, unknown>> {
    return this.sent.filter((packet) => packet.startsWith("2/chat,"))
      .map((packet) => JSON.parse(packet.slice("2/chat,".length))[1] as Record<string, unknown>);
  }

  private async waitForSent(type: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const message = this.sentMessages().find((item) => item.type === type);
      if (message) return message;
      await tick();
    }
    throw new Error(`client did not send ${type}`);
  }

  /** Simulate MAIA's observed auth ack → subscribe ack → generation sequence. */
  async run(): Promise<void> {
    await tick();
    this.open();
    await tick();
    this.raw(OPEN_PACKET);
    await tick();
    this.raw('40/chat,{"sid":"CWhWPsEgyAAlxl34ABb_"}');

    const auth = await this.waitForSent("CHAT_AUTHENTICATE");
    const authFailure = this.script.find((frame) => frame.type === "CHAT_AUTHENTICATION_REQUIRED");
    if (authFailure) {
      await tick();
      this.frame({ ...authFailure, authenticationId: auth.authenticationId });
      await tick();
      this.finish();
      return;
    }

    await tick();
    this.frame({ type: "CHAT_AUTHENTICATED", authenticationId: auth.authenticationId, expiresAt: Date.now() + 60_000 });
    await this.waitForSent("CHAT_SUBSCRIBE");
    await tick();
    this.frame({ type: "CHAT_SUBSCRIBED", chatId: this.sentMessages().find((item) => item.type === "CHAT_SUBSCRIBE")?.chatId, materialized: true, generationStatus: "IDLE", workflowRun: null });

    for (const frame of this.script) {
      if (frame.type === "CHAT_AUTHENTICATION_REQUIRED" || frame.type === "CHAT_SUBSCRIBED") continue;
      await tick();
      if ((frame as { __ping?: boolean }).__ping === true) this.ping();
      else this.frame(frame);
    }
    await tick();
    this.onScripted?.(this);
    await tick();
    this.finish();
  }
}

interface Harness {
  client: MaiaClient;
  /** Resolve the socket *after* `query()`; the factory has not run before that. */
  socket: () => FakeSocket;
  sent: () => Array<Record<string, unknown>>;
}

/**
 * Build a client whose handshake succeeds over HTTP and whose socket plays
 * `script`. `onScripted` runs after the script so a test can react to what the
 * client sent (an approval, for instance) before closing.
 */
function harness(options: {
  script?: Frame[];
  onScripted?: (socket: FakeSocket) => void;
  session?: MaiaSession;
  input?: MaiaQueryInput;
} = {}): Harness {
  const script = options.script ?? [];
  FakeSocket.instances = [];
  let socket: FakeSocket | undefined;
  const fetchImpl: typeof globalThis.fetch = async () =>
    new Response(OPEN_PACKET, { status: 200, headers: { "content-type": "text/plain" } });
  const client = new MaiaClient(options.session ?? session, {
    baseUrl: "https://core.getmaia.ai",
    fetch: fetchImpl,
    webSocket: (url: string) => {
      socket = new FakeSocket(url, script, options.onScripted);
      // Play the script on a macrotask, after the client has resolved its
      // handshake and registered its `open` listener. A microtask would fire
      // while `connect()` is still awaiting, so the frames would arrive before
      // anything was listening for them.
      void socket.run();
      return socket as unknown as WebSocket;
    },
  });
  return {
    client,
    socket: () => socket!,
    sent: () => socket!.sent
      .filter((packet) => packet.startsWith("2/chat,"))
      .map((packet) => JSON.parse(packet.slice("2/chat,".length))[1] as Record<string, unknown>),
  };
}

function chatFrame(frame: Frame): Frame {
  return { chatId, ...frame };
}

test("MaiaClient: completes a query and folds the stream into text", async () => {
  const { client, sent } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "Hello" }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: ", world" }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "!" }),
      chatFrame({ type: "MAIA_STREAM_END", msgId: "m1" }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  const result = await client.query(input);
  assert.equal(result.text, "Hello, world!");
  assert.equal(result.finishReason, "stop");
  assert.equal(result.model, "gpt-6.2-sol");
  assert.equal(result.approvals.length, 0);

  // The query frame must carry the auth envelope and the picker fields.
  const messages = sent();
  const authenticate = messages.find((message) => message.type === "CHAT_AUTHENTICATE");
  assert.equal(authenticate!.token, session.accessToken);
  assert.equal(authenticate!.workspaceId, session.workspaceId);
  assert.equal(authenticate!.userId, session.userId);
  const subscribe = messages.find((message) => message.type === "CHAT_SUBSCRIBE")!;
  assert.equal(subscribe.chatId, chatId);
  assert.equal(subscribe.token, session.accessToken);
  assert.ok(messages.findIndex((message) => message.type === "CHAT_AUTHENTICATE") < messages.findIndex((message) => message.type === "CHAT_SUBSCRIBE"));
  assert.ok(messages.findIndex((message) => message.type === "CHAT_SUBSCRIBE") < messages.findIndex((message) => message.type === "MAIA_AGENT_QUERY"));
  const query = messages.find((message) => message.type === "MAIA_AGENT_QUERY")!;
  assert.equal(query.msg, "Say hi.");
  assert.equal(query.model, "gpt-6.2-sol");
  assert.equal(query.isAutoModelSelection, false);
  assert.equal(query.effort, "low");
  assert.equal(query.hpmEnabled, false);
  assert.equal(query.enableWebSearch, false);
  assert.equal(query.isPrivate, true);
});

test("MaiaClient: reasoning frames are kept apart from the answer", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_REASONING_STREAM", msgId: "m1", msg: "thinking..." }),
      chatFrame({ type: "MAIA_REASONING_STREAM_END", msgId: "m1" }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "answer" }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  const result = await client.query(input);
  assert.equal(result.text, "answer");
  assert.equal(result.reasoning, "thinking...");
});

test("MaiaClient: auto model selection is adopted from the server frame", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_AUTO_MODEL_SELECTED", msgId: "m1", selectedModel: "claude-opus-5-5-thinking" }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "picked" }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  const result = await client.query({ ...input, model: "auto" });
  assert.equal(result.model, "claude-opus-5-5-thinking");
  const query = harness().sent;
  assert.ok(query);
});

test("MaiaClient: ignores frames belonging to another request", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_STREAM", requestId: "0686dc58-7e43-4650-8926-e46ff2ec2d99", msgId: "m9", msg: "not mine" }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "mine" }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  const result = await client.query(input);
  assert.equal(result.text, "mine");
});

test("MaiaClient: an expired session is a 401, not a silent empty answer", async () => {
  const { client } = harness({
    script: [chatFrame({ type: "CHAT_AUTHENTICATION_REQUIRED", reason: "expired" })],
  });
  await assert.rejects(client.query(input), (error: unknown) => {
    assert.ok(error instanceof MaiaClientError);
    assert.equal(error.code, "unauthorized");
    assert.equal(error.status, 401);
    assert.match(error.message, /expired/);
    return true;
  });
});

test("MaiaClient: a quota refusal maps to 429 with its own code", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "partial" }),
      chatFrame({ type: "MAIA_STREAM_ERROR", msgId: "m1", code: 531, msg: "Monthly allowance used up", usageLimitAllowance: "PREMIUM" }),
    ],
  });
  await assert.rejects(client.query(input), (error: unknown) => {
    assert.ok(error instanceof MaiaClientError);
    assert.equal(error.code, "quota_exhausted");
    assert.equal(error.status, 429);
    return true;
  });
});

test("MaiaClient: a non-quota stream error is an upstream failure", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_STREAM_ERROR", msgId: "m1", code: 526, msg: "Model overloaded" }),
    ],
  });
  await assert.rejects(client.query(input), (error: unknown) => {
    assert.ok(error instanceof MaiaClientError);
    assert.equal(error.code, "upstream_error");
    assert.equal(error.status, 502);
    return true;
  });
});

test("MaiaClient: an interrupted request finishes with a reason, not an error", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "partial" }),
      chatFrame({ type: "MAIA_MESSAGE_INTERRUPTED", msgId: "m1", reason: "rate_limit" }),
    ],
  });
  const result = await client.query(input);
  assert.equal(result.text, "partial");
  assert.equal(result.finishReason, "interrupted");
});

test("MaiaClient: a socket that closes without finishing is an invalid stream", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "cut off" }),
    ],
  });
  await assert.rejects(client.query(input), (error: unknown) => {
    assert.ok(error instanceof MaiaClientError);
    assert.equal(error.code, "invalid_stream");
    return true;
  });
});

test("MaiaClient: write tools are declined by default and the answer still completes", async () => {
  const { client, socket: getSocket, sent } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "Let me write that file." }),
      chatFrame({
        type: "MAIA_PENDING_ACTION",
        action: { id: "act-1", name: "write_file", revision: 3, args: { path: "notes.md" } },
      }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: " (declined)" }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  const result = await client.query(input);
  assert.equal(result.text, "Let me write that file. (declined)");
  assert.deepEqual(result.approvals, [{ id: "act-1", name: "write_file", decision: "decline" }]);
  const continued = sent().find((message) => message.type === "MAIA_AGENT_CONTINUE")!;
  assert.equal(continued.decision, "decline");
  assert.equal(continued.pendingActionId, "act-1");
  assert.equal(continued.expectedRevision, 3);
  assert.equal(continued.alwaysAllow, false);
  assert.ok(getSocket().closed);
});

test("MaiaClient: an explicit approval callback can allow a tool, and never auto-allows", async () => {
  const seen: string[] = [];
  const { client, sent } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_PENDING_ACTION", action: { id: "act-1", name: "write_file", revision: 1 } }),
      chatFrame({ type: "MAIA_PENDING_ACTION", action: { id: "act-2", name: "delete_file", revision: 2 } }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  const result = await client.query(input, {
    approveTools: (call) => { seen.push(call.name); return call.name === "write_file"; },
  });
  assert.deepEqual(seen, ["write_file", "delete_file"]);
  assert.deepEqual(result.approvals, [
    { id: "act-1", name: "write_file", decision: "approve" },
    { id: "act-2", name: "delete_file", decision: "decline" },
  ]);
  const continued = sent().filter((message) => message.type === "MAIA_AGENT_CONTINUE");
  assert.deepEqual(continued.map((message) => message.decision), ["approve", "decline"]);
});

test("MaiaClient: a throwing approval callback declines instead of crashing", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_PENDING_ACTION", action: { id: "act-1", name: "write_file", revision: 1 } }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  const result = await client.query(input, {
    approveTools: () => { throw new Error("policy service down"); },
  });
  assert.deepEqual(result.approvals, [{ id: "act-1", name: "write_file", decision: "decline" }]);
});

test("MaiaClient: an unreadable action payload is declined", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_PENDING_ACTION", action: "not-an-object" }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  const result = await client.query(input, { approveTools: () => true });
  assert.deepEqual(result.approvals, [{ id: "", name: "unknown", decision: "decline" }]);
});

test("MaiaClient: the socket is closed after every query", async () => {
  const { client, socket: getSocket } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "hi" }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  await client.query(input);
  assert.equal(getSocket().closed, true);
  // The injected fake bypasses Engine.IO polling and receives Socket.IO
  // messages directly; production uses MaiaPollingSocket to wrap them.
  const outboundTypes = getSocket().sent
    .filter((packet) => packet.startsWith("2/chat,"))
    .map((packet) => (JSON.parse(packet.slice("2/chat,".length))[1] as Record<string, unknown>).type);
  assert.ok(outboundTypes.includes("CHAT_AUTHENTICATE"));
  assert.ok(outboundTypes.includes("CHAT_SUBSCRIBE"));
  assert.ok(outboundTypes.includes("MAIA_AGENT_QUERY"));
});

test("MaiaClient: unknown frames are kept as events, not folded into the answer", async () => {
  const { client } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_WEB_SEARCH_RESULTS", msgId: "m1", results: [{ title: "x" }] }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "hi" }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  const result = await client.query(input);
  assert.equal(result.text, "hi");
  assert.deepEqual(result.events.map((event) => event.type), ["MAIA_WEB_SEARCH_RESULTS"]);
});

test("MaiaClient: validates the query before opening a socket", async () => {
  let created = false;
  const client = new MaiaClient(session, {
    baseUrl: "https://core.getmaia.ai",
    fetch: async () => new Response(OPEN_PACKET, { status: 200 }),
    webSocket: ((url: string) => { created = true; return new FakeSocket(url) as unknown as WebSocket; }) as never,
  });
  for (const bad of [
    { ...input, chatId: "not-a-uuid" },
    { ...input, msg: "   " },
    { ...input, msg: "x".repeat(100_001) },
    { ...input, effort: "extreme" as never },
  ]) {
    await assert.rejects(client.query(bad), (error: unknown) => {
      assert.ok(error instanceof MaiaClientError);
      assert.equal(error.code, "invalid_request");
      return true;
    });
  }
  assert.equal(created, false);
});

test("MaiaClient: an unavailable socket transport is reported as an upstream error", async () => {
  const client = new MaiaClient(session, {
    baseUrl: "https://core.getmaia.ai",
    fetch: async () => new Response("nope", { status: 503 }),
  });
  await assert.rejects(client.query(input), (error: unknown) => {
    assert.ok(error instanceof MaiaClientError);
    assert.equal(error.code, "upstream_error");
    assert.equal(error.status, 502);
    return true;
  });
  assert.equal(await client.ping(), false);
});

test("MaiaClient: ping reports ok when the handshake opens", async () => {
  const { client } = harness();
  assert.equal(await client.ping(), true);
});

test("MaiaClient: web search and hpm flags are forwarded when set", async () => {
  const { client, sent } = harness({
    script: [
      chatFrame({ type: "CHAT_SUBSCRIBED", materialized: true }),
      chatFrame({ type: "MAIA_STREAM", msgId: "m1", msg: "ok" }),
      chatFrame({ type: "MAIA_REQUEST_FINISH" }),
    ],
  });
  await client.query({ ...input, enableWebSearch: true, hpmEnabled: true, effort: "maximum" });
  const query = sent().find((message) => message.type === "MAIA_AGENT_QUERY")!;
  assert.equal(query.enableWebSearch, true);
  assert.equal(query.hpmEnabled, true);
  assert.equal(query.effort, "maximum");
});
