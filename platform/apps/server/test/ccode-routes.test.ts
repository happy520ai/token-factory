import assert from "node:assert/strict";
import { test } from "node:test";
import { AddressInfo } from "node:net";
import Fastify from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { WebSocket } from "ws";
import { registerCCodeRoutes, ccodeSameOrigin } from "../src/ccode-routes.js";
import { CCodeError, CCodeManager } from "../src/ccode.js";
import type { CCodeRuntime } from "../src/ccode-runtime.js";

const SIZE = { cols: 80, rows: 24 };
const SECRET = "sk-test-0123456789abcdef";
const PUBLIC_ORIGIN = "http://console.test";
const ORIGIN = PUBLIC_ORIGIN;
const OWNER_A = "owner-a";
const OWNER_B = "owner-b";

class FakeProcess {
  writes: string[] = [];
  resizes: Array<{ cols: number; rows: number }> = [];
  killed = false;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: { exitCode: number }) => void>();
  write(data: string): void { this.writes.push(data); }
  resize(cols: number, rows: number): void { this.resizes.push({ cols, rows }); }
  kill(): void { this.killed = true; }
  onData(listener: (data: string) => void): { dispose(): void } {
    this.dataListeners.add(listener);
    return { dispose: () => { this.dataListeners.delete(listener); } };
  }
  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void } {
    this.exitListeners.add(listener);
    return { dispose: () => { this.exitListeners.delete(listener); } };
  }
  emit(data: string): void { for (const listener of [...this.dataListeners]) listener(data); }
  exit(code: number): void { for (const listener of [...this.exitListeners]) listener({ exitCode: code }); }
}

function createFakeRuntime(options: { secrets?: string[] } = {}) {
  const processes: FakeProcess[] = [];
  const state = { connectCalls: 0, closeCalls: 0, spawnCalls: 0, lastSpawnOptions: null as Record<string, unknown> | null };
  let spawnGate: { promise: Promise<{ process: FakeProcess; secrets: string[] }>; resolve: (value: { process: FakeProcess; secrets: string[] }) => void; reject: (error: unknown) => void } | null = null;
  let spawnError: Error | null = null;
  const secrets = options.secrets ?? [SECRET];
  const runtime = {
    status: async () => ({
      version: "1.2.3", model: "test-model", installed: true, terminalInstalled: true,
      configured: true, managedAccount: "acct-1", ready: true, issues: [] as string[],
      home: "/home/tester", workspace: "/workspace",
    }),
    connect: async () => { state.connectCalls += 1; },
    spawn: async (spawnOptions: { cols: number; rows: number; title: string; mode: string }) => {
      state.spawnCalls += 1;
      state.lastSpawnOptions = { ...spawnOptions };
      if (spawnError) { const error = spawnError; spawnError = null; throw error; }
      if (spawnGate) return spawnGate.promise;
      const process = new FakeProcess();
      processes.push(process);
      return { process, secrets: [...secrets] };
    },
    close: () => { state.closeCalls += 1; },
  } as unknown as CCodeRuntime;
  return {
    runtime, processes, state,
    failNextSpawn(error: Error) { spawnError = error; },
  };
}

type Message = Record<string, unknown> & { type?: string };

class TerminalClient {
  readonly received: Message[] = [];
  private readonly pending: Array<{ match: (message: Message) => boolean; resolve: (message: Message) => void; timer: NodeJS.Timeout }> = [];
  private readonly closedWaiters: Array<(code: number | null) => void> = [];
  closedCode: number | null = null;
  constructor(readonly ws: WebSocket) {
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(String(data)) as Message;
      const index = this.pending.findIndex((waiter) => waiter.match(message));
      if (index >= 0) {
        const [waiter] = this.pending.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        return;
      }
      this.received.push(message);
    });
    ws.on("close", (code) => {
      this.closedCode = code;
      for (const waiter of this.closedWaiters.splice(0)) waiter(code);
    });
  }
  send(value: unknown): void { this.ws.send(JSON.stringify(value)); }
  waitFor(match: (message: Message) => boolean, timeoutMs = 4000): Promise<Message> {
    const buffered = this.received.find(match);
    if (buffered) return Promise.resolve(buffered);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for terminal message`)), timeoutMs);
      this.pending.push({ match, resolve, timer });
    });
  }
  waitClose(timeoutMs = 5000): Promise<number | null> {
    if (this.closedCode !== null) return Promise.resolve(this.closedCode);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.closedCode), timeoutMs);
      this.closedWaiters.push((code) => { clearTimeout(timer); resolve(code); });
    });
  }
}

async function createHarness() {
  const fake = createFakeRuntime({ secrets: [SECRET] });
  const clock = { now: 1_700_000_000_000 };
  const manager = new CCodeManager(fake.runtime, { now: () => clock.now });
  let loggedIn = true;
  const app = Fastify({ logger: false });
  await app.register(fastifyWebsocket);
  registerCCodeRoutes(app, {
    manager,
    authorize: (request) => (loggedIn && request.headers.authorization ? String(request.headers.authorization) : null),
    publicOrigin: PUBLIC_ORIGIN,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  const wsBase = `ws://127.0.0.1:${address.port}`;
  const auth = (owner: string, extra: Record<string, string> = {}) => ({ authorization: owner, origin: ORIGIN, ...extra });
  const json = (owner: string, body: unknown, extra: Record<string, string> = {}) => ({
    method: "POST" as const,
    headers: { "content-type": "application/json", ...auth(owner, extra) },
    body: JSON.stringify(body),
  });
  const createSession = async (owner = OWNER_A, body: unknown = { ...SIZE }) => {
    const response = await fetch(`${base}/api/ccode/sessions`, json(owner, body));
    assert.equal(response.status, 201, `create session failed: ${response.status}`);
    return (await response.json()) as { id: string; title: string; status: string; cols: number; rows: number };
  };
  const ticketFor = async (id: string, owner = OWNER_A) => {
    const response = await fetch(`${base}/api/ccode/sessions/${id}/ticket`, json(owner, {}));
    assert.equal(response.status, 200, `ticket request failed: ${response.status}`);
    return (await response.json()) as { ticket: string; expiresAt: number };
  };
  const terminalUrl = (id: string, ticket: string) => `${wsBase}/api/ccode/sessions/${id}/terminal?ticket=${ticket}`;
  const openTerminal = async (id: string, ticket: string, owner = OWNER_A) => {
    const ws = new WebSocket(terminalUrl(id, ticket), { headers: { origin: ORIGIN, authorization: owner }, handshakeTimeout: 5000 });
    const client = new TerminalClient(ws);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("terminal handshake timeout")), 5000);
      ws.once("open", () => { clearTimeout(timer); resolve(); });
      ws.once("unexpected-response", (_request, response) => {
        const chunks: Buffer[] = [];
        (response as unknown as { on: (event: string, cb: (chunk: Buffer) => void) => void }).on("data", (chunk) => chunks.push(chunk));
        (response as unknown as { on: (event: string, cb: () => void) => void }).on("end", () => {
          clearTimeout(timer);
          reject(new Error(`terminal handshake rejected ${(response as { statusCode?: number }).statusCode}: ${Buffer.concat(chunks).toString()}`));
        });
      });
      ws.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    return client;
  };
  const expectRejected = (url: string, headers: Record<string, string>, expectedStatus: number) =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { headers, handshakeTimeout: 5000 });
      // terminate() on a CONNECTING socket emits an error; swallow it so it never escapes.
      ws.on("error", () => {});
      let done = false;
      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ws.terminate();
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => finish(new Error(`handshake timeout waiting for ${expectedStatus}`)), 5000);
      ws.on("unexpected-response", (_request, response) => {
        const status = (response as { statusCode?: number }).statusCode;
        finish(status === expectedStatus ? undefined : new Error(`expected ${expectedStatus}, got ${status}`));
      });
      ws.on("error", (error: Error & { statusCode?: number }) => {
        finish(error.statusCode === expectedStatus ? undefined : new Error(`expected ${expectedStatus}, got ${error.statusCode ?? error.message}`));
      });
      ws.on("open", () => finish(new Error("handshake unexpectedly succeeded")));
    });
  return {
    app, manager, fake, base, wsBase, auth, json, createSession, ticketFor, terminalUrl, openTerminal, expectRejected,
    advance(ms: number) { clock.now += ms; },
    setLoggedIn(value: boolean) { loggedIn = value; },
    close: () => app.close(),
  };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function waitUntil(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("same-origin evaluator only accepts clean, matching origins", () => {
  const requestOf = (headers: Record<string, string>, protocol = "http") => ({ headers, protocol });
  assert.equal(ccodeSameOrigin(requestOf({ origin: ORIGIN }), PUBLIC_ORIGIN), true);
  assert.equal(ccodeSameOrigin(requestOf({}), PUBLIC_ORIGIN, false), true);
  assert.equal(ccodeSameOrigin(requestOf({}), PUBLIC_ORIGIN, true), false);
  assert.equal(ccodeSameOrigin(requestOf({ origin: "https://console.test" }), PUBLIC_ORIGIN), false);
  assert.equal(ccodeSameOrigin(requestOf({ origin: "http://user:pass@console.test" }), PUBLIC_ORIGIN), false);
  assert.equal(ccodeSameOrigin(requestOf({ origin: `${ORIGIN}/path` }), PUBLIC_ORIGIN), false);
  assert.equal(ccodeSameOrigin(requestOf({ origin: "null" }), PUBLIC_ORIGIN), false);
  assert.equal(ccodeSameOrigin(requestOf({ origin: "ftp://console.test" }), PUBLIC_ORIGIN), false);
  assert.equal(ccodeSameOrigin(requestOf({ "sec-fetch-site": "cross-site" }), PUBLIC_ORIGIN), false);
  assert.equal(ccodeSameOrigin(requestOf({ "sec-fetch-site": "cross-site", origin: ORIGIN }), PUBLIC_ORIGIN), false);
  assert.equal(ccodeSameOrigin(requestOf({ origin: "http://10.1.2.3:8080", host: "10.1.2.3:8080" }), undefined), true);
  assert.equal(ccodeSameOrigin(requestOf({ origin: "http://10.1.2.3:8080", host: "10.1.2.9:9999" }), undefined), false);
});

test("every ccode endpoint requires a session and replies 401 without one", async () => {
  const harness = await createHarness();
  try {
    const path = "a".repeat(32);
    const attempts: Array<[string, string, RequestInit]> = [
      ["GET", "/api/ccode/status", {}],
      ["POST", "/api/ccode/connect", { headers: { "content-type": "application/json", origin: ORIGIN }, body: "{}" }],
      ["POST", "/api/ccode/sessions", { headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(SIZE) }],
      ["POST", `/api/ccode/sessions/${path}/ticket`, { headers: { "content-type": "application/json", origin: ORIGIN }, body: "{}" }],
      ["DELETE", `/api/ccode/sessions/${path}`, { headers: { origin: ORIGIN } }],
    ];
    for (const [method, url, init] of attempts) {
      const response = await fetch(`${harness.base}${url}`, { method, ...init });
      assert.equal(response.status, 401, `${method} ${url} must require auth`);
    }
    await harness.expectRejected(harness.terminalUrl(path, "b".repeat(43)), { origin: ORIGIN }, 401);
  } finally { await harness.close(); }
});

test("connect/setup and session creation enforce same-origin, JSON-only bodies and no credentials", async () => {
  const harness = await createHarness();
  try {
    const evil = { authorization: OWNER_A, origin: "https://evil.test" };
    assert.equal((await fetch(`${harness.base}/api/ccode/connect`, { method: "POST", headers: evil, body: "{}" })).status, 403);
    assert.equal((await fetch(`${harness.base}/api/ccode/connect`, { method: "POST", headers: { authorization: OWNER_A, "sec-fetch-site": "cross-site" }, body: "{}" })).status, 403);
    assert.equal((await fetch(`${harness.base}/api/ccode/connect`, { method: "POST", headers: { authorization: OWNER_A, origin: `${ORIGIN}/path` }, body: "{}" })).status, 403);
    const connect = await fetch(`${harness.base}/api/ccode/connect`, harness.json(OWNER_A, {}));
    assert.equal(connect.status, 200);
    assert.deepEqual(await connect.json(), { ok: true });
    assert.equal(harness.fake.state.connectCalls, 1);
    // No credential input: wrong content type and any non-empty body are refused.
    assert.equal((await fetch(`${harness.base}/api/ccode/connect`, { method: "POST", headers: { authorization: OWNER_A } })).status, 415);
    const withSecret = await fetch(`${harness.base}/api/ccode/connect`, harness.json(OWNER_A, { apiKey: "sk-evil" }));
    assert.equal(withSecret.status, 400);
    assert.match(((await withSecret.json()) as { error: string }).error, /不接受凭证/);
    // Session creation forwards only sanitized options to the runtime.
    const session = await harness.createSession(OWNER_A, { ...SIZE, mode: "connect", title: "  ops  " });
    assert.match(session.id, /^[A-Za-z0-9_-]{32}$/);
    assert.equal(session.status, "running");
    assert.equal(session.cols, 80);
    assert.deepEqual(harness.fake.state.lastSpawnOptions, { cols: 80, rows: 24, mode: "connect", title: "ops" });
    for (const bad of [{ ...SIZE, cmd: "sh" }, { ...SIZE, cwd: "/tmp" }, { ...SIZE, mode: "shell" }]) {
      assert.equal((await fetch(`${harness.base}/api/ccode/sessions`, harness.json(OWNER_A, bad))).status, 400, JSON.stringify(bad));
    }
    assert.equal((await fetch(`${harness.base}/api/ccode/sessions`, harness.json(OWNER_A, { ...SIZE, pad: "x".repeat(4096) }))).status, 413, "route bodyLimit caps session bodies");
    assert.equal((await fetch(`${harness.base}/api/ccode/sessions`, { method: "POST", headers: { ...harness.auth(OWNER_A), "content-type": "application/json" }, body: "{not json" })).status, 400);
  } finally { await harness.close(); }
});

test("runtime failures are masked: CCodeError passes through, everything else is a generic 500 without secrets", async () => {
  const harness = await createHarness();
  try {
    harness.fake.failNextSpawn(new CCodeError("托管账号未配置", 409));
    const known = await fetch(`${harness.base}/api/ccode/sessions`, harness.json(OWNER_A, { ...SIZE }));
    assert.equal(known.status, 409);
    assert.deepEqual(await known.json(), { error: "托管账号未配置" });
    harness.fake.failNextSpawn(new Error(`spawn failed for token ${SECRET} (ECONNREFUSED)`));
    const unknown = await fetch(`${harness.base}/api/ccode/sessions`, harness.json(OWNER_A, { ...SIZE }));
    assert.equal(unknown.status, 500);
    const body = JSON.stringify(await unknown.json());
    assert.match(body, /CCode 操作未完成/);
    assert.equal(body.includes(SECRET), false);
    assert.equal(body.includes("ECONNREFUSED"), false);
  } finally { await harness.close(); }
});

test("ticket and stop endpoints validate identity, ownership and payload", async () => {
  const harness = await createHarness();
  try {
    const session = await harness.createSession();
    const ticket = await harness.ticketFor(session.id);
    assert.match(ticket.ticket, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(Number.isFinite(ticket.expiresAt) && ticket.expiresAt > 0);
    // Malformed ids and payloads are rejected.
    assert.equal((await fetch(`${harness.base}/api/ccode/sessions/not-an-id/ticket`, harness.json(OWNER_A, {}))).status, 404);
    assert.equal((await fetch(`${harness.base}/api/ccode/sessions/${session.id}/ticket`, harness.json(OWNER_A, { ticket: "pre-baked" }))).status, 400);
    // Ownership isolation over HTTP.
    assert.equal((await fetch(`${harness.base}/api/ccode/sessions/${session.id}/ticket`, harness.json(OWNER_B, {}))).status, 404);
    assert.equal((await fetch(`${harness.base}/api/ccode/sessions/${session.id}`, { method: "DELETE", headers: harness.auth(OWNER_B) })).status, 404);
    // DELETE refuses option bodies.
    assert.equal((await fetch(`${harness.base}/api/ccode/sessions/${session.id}`, { method: "DELETE", headers: { "content-type": "application/json", ...harness.auth(OWNER_A) }, body: JSON.stringify({ force: true }) })).status, 400);
    assert.equal((await fetch(`${harness.base}/api/ccode/sessions/${"z".repeat(32)}`, { method: "DELETE", headers: harness.auth(OWNER_A) })).status, 404);
    // Status endpoint is no-store with hardening headers and per-owner session lists.
    const status = await fetch(`${harness.base}/api/ccode/status`, { headers: harness.auth(OWNER_A) });
    assert.equal(status.headers.get("cache-control"), "no-store, max-age=0");
    assert.equal(status.headers.get("x-content-type-options"), "nosniff");
    assert.equal(status.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(status.headers.get("referrer-policy"), "no-referrer");
    const statusBody = (await status.json()) as { sessions: Array<{ id: string; status: string }>; limits: { maxSessions: number } };
    assert.deepEqual(statusBody.sessions.map((entry) => entry.id), [session.id]);
    assert.deepEqual(statusBody.limits, { maxSessions: 3, idleMinutes: 30 });
    const statusB = (await (await fetch(`${harness.base}/api/ccode/status`, { headers: harness.auth(OWNER_B) })).json()) as { sessions: unknown[] };
    assert.deepEqual(statusB.sessions, []);
    // Stopping works and is reported back as exited.
    assert.equal((await fetch(`${harness.base}/api/ccode/sessions/${session.id}`, { method: "DELETE", headers: harness.auth(OWNER_A) })).status, 200);
    assert.equal(harness.fake.processes[0].killed, true);
    const after = (await (await fetch(`${harness.base}/api/ccode/status`, { headers: harness.auth(OWNER_A) })).json()) as { sessions: Array<{ status: string }> };
    assert.equal(after.sessions[0].status, "exited");
  } finally { await harness.close(); }
});

test("logout invalidates the caller's sessions and outstanding tickets; other owners and cross-origin fakes are unaffected", async () => {
  const harness = await createHarness();
  try {
    const a = await harness.createSession(OWNER_A);
    const b = await harness.createSession(OWNER_B);
    const ticket = await harness.ticketFor(a.id);
    // Cross-origin logout is ignored (CSRF), the ticket still works.
    await fetch(`${harness.base}/api/logout`, { method: "POST", headers: { authorization: OWNER_A, origin: "https://evil.test" } });
    const stillValid = await harness.openTerminal(a.id, ticket.ticket);
    await stillValid.waitFor((message) => message.type === "ready");
    stillValid.ws.close();
    // Same-origin logout stops owner-a's session and burns the ticket; owner-b keeps running.
    await fetch(`${harness.base}/api/logout`, { method: "POST", headers: { authorization: OWNER_A, origin: ORIGIN } });
    assert.equal(harness.fake.processes[0].killed, true, "logout must stop the owner's sessions");
    await harness.expectRejected(harness.terminalUrl(a.id, ticket.ticket), { origin: ORIGIN, authorization: OWNER_A }, 401);
    await harness.expectRejected(harness.terminalUrl(a.id, ticket.ticket), { origin: ORIGIN, authorization: OWNER_B }, 401);
    const statusB = (await (await fetch(`${harness.base}/api/ccode/status`, { headers: harness.auth(OWNER_B) })).json()) as { sessions: Array<{ id: string; status: string }> };
    assert.deepEqual(statusB.sessions.map((entry) => [entry.id, entry.status]), [[b.id, "running"]]);
    // Logout without a session cookie is a harmless no-op.
    await fetch(`${harness.base}/api/logout`, { method: "POST", headers: { origin: ORIGIN } });
    assert.equal(harness.fake.processes[1].killed, false);
  } finally { await harness.close(); }
});

test("terminal websocket streams ready/output/input/resize/exit with redacted replay", async () => {
  const harness = await createHarness();
  try {
    const session = await harness.createSession();
    const { ticket } = await harness.ticketFor(session.id);
    const client = await harness.openTerminal(session.id, ticket);
    const ready = await client.waitFor((message) => message.type === "ready");
    const readySession = ready.session as Record<string, unknown>;
    assert.deepEqual(Object.keys(readySession).sort(), ["cols", "createdAt", "exitCode", "id", "lastActivityAt", "rows", "status", "title"]);
    assert.equal(readySession.status, "running");
    assert.equal(readySession.id, session.id);
    // PTY output is redacted, including when a secret spans two chunks.
    harness.fake.processes[0].emit("token=sk-test-");
    harness.fake.processes[0].emit("0123456789abcdef done\n");
    await client.waitFor((message) => message.type === "output" && message.data === "token=");
    await client.waitFor((message) => message.type === "output" && message.data === "[REDACTED] done\n");
    // Keyboard input and resize are forwarded to the PTY.
    client.send({ type: "input", data: "ls\n" });
    await waitUntil(() => harness.fake.processes[0].writes.includes("ls\n"));
    client.send({ type: "resize", cols: 120, rows: 40 });
    await waitUntil(() => harness.fake.processes[0].resizes.length === 1);
    // Exit closes the terminal cleanly with the exit code.
    harness.fake.processes[0].exit(3);
    const exit = await client.waitFor((message) => message.type === "exit");
    assert.equal(exit.exitCode, 3);
    assert.equal(await client.waitClose(), 1000);
    // A second terminal replays the redacted history and immediately sees the session already exited.
    const again = await harness.ticketFor(session.id);
    const reconnected = await harness.openTerminal(session.id, again.ticket).catch((error) => { console.error("SECOND CONNECT FAILED", error.message); throw error; });
    await reconnected.waitFor((message) => message.type === "ready");
    const replay = await reconnected.waitFor((message) => message.type === "output");
    assert.equal(replay.data, "token=[REDACTED] done\n");
    const exitAgain = await reconnected.waitFor((message) => message.type === "exit");
    assert.equal(exitAgain.exitCode, 3);
    assert.equal(await reconnected.waitClose(), 1000);
  } finally { await harness.close(); }
});

test("terminal websocket tickets are single-use, expiring, and bound to owner and origin", async () => {
  const harness = await createHarness();
  try {
    const session = await harness.createSession();
    const headers = { origin: ORIGIN, authorization: OWNER_A };
    // Origin is mandatory for the upgrade and must match the console.
    const unauthenticated = await harness.ticketFor(session.id);
    await harness.expectRejected(harness.terminalUrl(session.id, unauthenticated.ticket), { authorization: OWNER_A }, 403);
    const crossOrigin = await harness.ticketFor(session.id);
    await harness.expectRejected(harness.terminalUrl(session.id, crossOrigin.ticket), { origin: "https://evil.test", authorization: OWNER_A }, 403);
    // Ticket query is mandatory and exclusive.
    const noTicket = await harness.ticketFor(session.id);
    await harness.expectRejected(`${harness.wsBase}/api/ccode/sessions/${session.id}/terminal`, headers, 401);
    const extraQuery = await harness.ticketFor(session.id);
    await harness.expectRejected(`${harness.terminalUrl(session.id, extraQuery.ticket)}&x=1`, headers, 401);
    const badFormat = await harness.ticketFor(session.id);
    await harness.expectRejected(harness.terminalUrl(session.id, "short"), headers, 401);
    assert.equal(noTicket.ticket.length, 43); // untouched by the failed attempts above
    // Single use: the first connection wins, the replay attempt fails.
    const { ticket } = await harness.ticketFor(session.id);
    const first = await harness.openTerminal(session.id, ticket);
    await first.waitFor((message) => message.type === "ready");
    await harness.expectRejected(harness.terminalUrl(session.id, ticket), headers, 401);
    first.ws.close();
    // Expiry after 30 seconds on the server clock.
    const { ticket: expiring } = await harness.ticketFor(session.id);
    harness.advance(31_000);
    await harness.expectRejected(harness.terminalUrl(session.id, expiring), headers, 401);
    // A wrong owner cannot consume, and does not burn, a legitimate ticket.
    const { ticket: owned } = await harness.ticketFor(session.id);
    await harness.expectRejected(harness.terminalUrl(session.id, owned), { origin: ORIGIN, authorization: OWNER_B }, 401);
    const legit = await harness.openTerminal(session.id, owned);
    await legit.waitFor((message) => message.type === "ready");
    legit.ws.close();
  } finally { await harness.close(); }
});

test("terminal websocket rejects binary, invalid, oversized and rate-limited input with 1008", async () => {
  const harness = await createHarness();
  try {
    const session = await harness.createSession();
    // Binary frames
    const binary = await harness.openTerminal(session.id, (await harness.ticketFor(session.id)).ticket);
    await binary.waitFor((message) => message.type === "ready");
    binary.ws.send(Buffer.from([0xde, 0xad]));
    assert.match(String((await binary.waitFor((message) => message.type === "error")).message), /终端仅接受文本消息/);
    assert.equal(await binary.waitClose(), 1008);
    // Invalid JSON text frames
    const invalid = await harness.openTerminal(session.id, (await harness.ticketFor(session.id)).ticket);
    await invalid.waitFor((message) => message.type === "ready");
    invalid.ws.send("not-json{");
    assert.match(String((await invalid.waitFor((message) => message.type === "error")).message), /无效的终端消息/);
    assert.equal(await invalid.waitClose(), 1008);
    // Oversized payloads (16 KiB cap)
    const oversized = await harness.openTerminal(session.id, (await harness.ticketFor(session.id)).ticket);
    await oversized.waitFor((message) => message.type === "ready");
    oversized.send({ type: "input", data: "x".repeat(17 * 1024) });
    assert.match(String((await oversized.waitFor((message) => message.type === "error")).message), /无效或过大的终端消息/);
    assert.equal(await oversized.waitClose(), 1008);
    // More than 160 messages per second on one socket
    const flood = await harness.openTerminal(session.id, (await harness.ticketFor(session.id)).ticket);
    await flood.waitFor((message) => message.type === "ready");
    for (let i = 0; i < 161; i++) flood.send({ type: "resize", cols: 80, rows: 24 });
    assert.match(String((await flood.waitFor((message) => message.type === "error")).message), /终端消息过于频繁/);
    assert.equal(await flood.waitClose(), 1008);
    // Expired console login kills the socket on the next keystroke.
    const staleAuth = await harness.openTerminal(session.id, (await harness.ticketFor(session.id)).ticket);
    await staleAuth.waitFor((message) => message.type === "ready");
    harness.setLoggedIn(false);
    staleAuth.send({ type: "input", data: "ls\n" });
    assert.match(String((await staleAuth.waitFor((message) => message.type === "error")).message), /登录已失效/);
    assert.equal(await staleAuth.waitClose(), 1008);
    assert.equal(harness.fake.processes[0].writes.length, 0, "no keystroke may reach the PTY after auth loss");
  } finally { await harness.close(); }
});

test("a terminal consumer that stops reading is disconnected with 1008 before unbounded buffering", async () => {
  const harness = await createHarness();
  try {
    const session = await harness.createSession();
    const client = await harness.openTerminal(session.id, (await harness.ticketFor(session.id)).ticket);
    await client.waitFor((message) => message.type === "ready");
    client.ws.pause();
    for (let i = 0; i < 64; i++) harness.fake.processes[0].emit("x".repeat(256 * 1024));
    client.ws.resume();
    assert.equal(await client.waitClose(), 1008);
    // Further PTY traffic after the disconnect must be harmless.
    harness.fake.processes[0].emit("after close\n");
  } finally { await harness.close(); }
});

test("closing the server tears down sessions and the runtime exactly once", async () => {
  const harness = await createHarness();
  const session = await harness.createSession();
  assert.equal(session.status, "running");
  await harness.close();
  assert.equal(harness.fake.processes[0].killed, true);
  assert.equal(harness.fake.state.closeCalls, 1);
});
