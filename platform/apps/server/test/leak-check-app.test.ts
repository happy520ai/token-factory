import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import { startServer, type RunningServer } from "../src/app.js";
import { PlatformService } from "../src/service.js";
import { bindWitnessStore, handleGatewayForward } from "../src/gateway.js";
import { createLeakCheckRoutes } from "../src/leak-check-routes.js";
import { LeakCheck } from "../src/leak-check.js";
import { createSessionToken } from "../src/auth.js";

/**
 * Regression for real-app gateway isolation: app.ts must answer every
 * /gw/leak-check/* request (valid query, rejected body, unknown endpoint)
 * inside leakCheckRoutes.handleGateway — never reaching handleGatewayForward
 * (app.ts:87 must stay above app.ts:88).
 *
 * Strategy: real startServer with the real route pipeline and real SQLite
 * store; only PlatformService.prototype.start is mocked (no background jobs,
 * no engines, no external network — the engines dir is absent). A throwing
 * sentinel replaces service.store.resolveRoute, the first store member owned
 * exclusively by the forwarding pipeline (gateway.ts:1232, reached right after
 * gateway auth + body parse, before any upstream I/O). Every leak-check case
 * asserts the sentinel stayed at zero with the exact leak-check response; if
 * leakCheckRoutes.handleGateway were moved below forwarding, those requests
 * would hit the sentinel (proven by the two control tests below) and the
 * assertions would fail.
 *
 * All rows in the fixture database are synthetic placeholders (张三/李四,
 * example numbers); every request stays on 127.0.0.1.
 */

const PHONE = "13800138000";
const PERSON_NAME = "张三";
const EMAIL = "fixture-user@example.com";
const NONCE = "leakprobe-nonce-8f2k";
const JSON_HEADERS = { "content-type": "application/json" } as const;
const VALID_QUERY = JSON.stringify({ q: PHONE, authorized: true });

function writeSyntheticDatabase(file: string): void {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE source(id INTEGER PRIMARY KEY, source TEXT);
    CREATE TABLE person(
      id TEXT, name TEXT, receiver TEXT, nickname TEXT, phone TEXT, address TEXT,
      car TEXT, email TEXT, qq INTEGER, weibo INTEGER, contact TEXT, company TEXT, source_id INTEGER
    );
    CREATE INDEX person_phone_idx ON person(phone);
    CREATE INDEX person_email_idx ON person(email);
    INSERT INTO source(id, source) VALUES (1, 'synthetic regression fixture; not real data');
    INSERT INTO person(phone, name, address, source_id) VALUES ('${PHONE}', '${PERSON_NAME}', '测试市样例区占位路0号', 1);
    INSERT INTO person(email, name, qq, source_id) VALUES ('${EMAIL}', '李四', 123456789, 1);
  `);
  db.close();
}

interface Harness {
  running: RunningServer;
  service: PlatformService;
  base: string;
  token: string;
  adminToken: string;
  sessionCookie: string;
  dataDir: string;
  dbFile: string;
  sentinel: { resolveRouteCalls: number; authenticateCalls: number };
}

async function harness(t: TestContext, ui: "absent" | "present" = "absent", xonPersonalUse?: string): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), "leak-check-app-"));
  const dbFile = join(dataDir, "leak-check-fixture.db");
  writeSyntheticDatabase(dbFile);
  const uiDist = join(dataDir, "ui-dist");
  if (ui === "present") {
    mkdirSync(uiDist, { recursive: true });
    writeFileSync(join(uiDist, "index.html"), "<!doctype html><html><body>fixture ui bundle</body></html>");
  }
  let running: RunningServer | undefined;
  t.after(async () => {
    bindWitnessStore(null);
    try {
      await running?.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  // Real bootstrap and routes; only the background lifecycle is disabled.
  t.mock.method(PlatformService.prototype, "start", async () => {});
  running = await startServer({
    PLATFORM_DATA_DIR: dataDir,
    PLATFORM_ENGINES_DIR: join(dataDir, "absent-engines"),
    PLATFORM_UI_DIR: ui === "present" ? uiDist : join(dataDir, "absent-ui"),
    PLATFORM_HOST: "127.0.0.1",
    PLATFORM_PORT: "0",
    CODING_HUB_LEAK_CHECK_DB: dbFile,
    CODING_HUB_LEAK_CHECK_GATEWAY: "1",
    CODING_HUB_XON_PERSONAL_USE: xonPersonalUse,
  });
  const { service, address } = running;
  const sentinel = { resolveRouteCalls: 0, authenticateCalls: 0 };
  const patched = service.store as unknown as {
    authenticate(token: string): unknown;
    resolveRoute(model: string): unknown;
  };
  const realAuthenticate = service.store.authenticate.bind(service.store);
  patched.authenticate = (token: string) => {
    sentinel.authenticateCalls += 1;
    return realAuthenticate(token);
  };
  // Sentinel: first store member reached exclusively inside
  // handleGatewayForward (gateway.ts:1232), before any upstream request.
  patched.resolveRoute = (model: string) => {
    sentinel.resolveRouteCalls += 1;
    throw new Error(`sentinel: handleGatewayForward reached resolveRoute(${model})`);
  };
  const token = service.store.createToken("leak-check-app-fixture").token;
  const adminToken = service.store.createToken("leak-check-app-admin", "admin").token;
  return {
    running,
    service,
    base: address,
    token,
    adminToken,
    sessionCookie: `hub_session=${createSessionToken(service.sessionSecret)}`,
    dataDir,
    dbFile,
    sentinel,
  };
}

function gatewayPost(harness: Harness, path: string, body: string, token?: string): Promise<Response> {
  const headers: Record<string, string> = { ...JSON_HEADERS };
  const useToken = token === undefined ? harness.token : token;
  if (useToken) headers.authorization = `Bearer ${useToken}`;
  return fetch(`${harness.base}/gw${path}`, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(15_000),
  });
}

function gatewayGet(harness: Harness, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${harness.base}/gw${path}`, { headers, signal: AbortSignal.timeout(15_000) });
}

test("real app: XON starts enabled by default and supports explicit environment disablement", { timeout: 20_000 }, async (t) => {
  for (const [setting, enabled] of [[undefined, true], ["1", true], ["0", false]] as const) {
    await t.test(`CODING_HUB_XON_PERSONAL_USE=${setting ?? "unset"}`, async (subtest) => {
      const h = await harness(subtest, "absent", setting);
      const response = await fetch(`${h.base}/api/leak-check/online/status`, {
        headers: { authorization: `Bearer ${h.adminToken}` }, signal: AbortSignal.timeout(15_000),
      });
      assert.equal(response.status, 200);
      const body = await response.json() as { providers: Array<{ id: string; enabled: boolean }> };
      assert.equal(body.providers.find((provider) => provider.id === "xposedornot")?.enabled, enabled);
      assert.equal(body.providers.find((provider) => provider.id === "leakcheck")?.enabled, true);
      assert.equal(h.sentinel.resolveRouteCalls, 0);
    });
  }
});

test("real app: /gw/leak-check valid queries are answered locally and never enter model forwarding", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const phone = await gatewayPost(h, "/leak-check/query", VALID_QUERY);
  assert.equal(phone.status, 200);
  assert.equal(phone.headers.get("cache-control"), "no-store");
  const phoneBody = await phone.json() as { type: string; matched: boolean; recordCount: number; truncated: boolean };
  assert.equal(phoneBody.type, "phone");
  assert.equal(phoneBody.matched, true);
  assert.equal(phoneBody.recordCount, 1);
  assert.equal(phoneBody.truncated, false);
  const phoneText = JSON.stringify(phoneBody);
  assert.equal(phoneText.includes(PHONE), false, "query result leaked the raw phone number");
  assert.equal(phoneText.includes(PERSON_NAME), false, "query result leaked the raw name");
  assert.ok(h.sentinel.authenticateCalls >= 1, "gateway token authentication spy did not fire");
  assert.equal(h.sentinel.resolveRouteCalls, 0, "valid leak-check query reached the forwarding pipeline");

  const email = await gatewayPost(h, "/leak-check/query", JSON.stringify({ q: EMAIL, authorized: true }));
  assert.equal(email.status, 200);
  const emailBody = await email.json() as { type: string; matched: boolean; recordCount: number };
  assert.equal(emailBody.type, "email");
  assert.equal(emailBody.matched, true);
  assert.equal(emailBody.recordCount, 1);

  const status = await gatewayGet(h, "/leak-check/status", { authorization: `Bearer ${h.token}` });
  assert.equal(status.status, 200);
  const statusBody = await status.json() as { state: string; gatewayEnabled: boolean };
  assert.equal(statusBody.state, "ready");
  assert.equal(statusBody.gatewayEnabled, true);
  assert.equal(h.sentinel.resolveRouteCalls, 0, "status request reached the forwarding pipeline");
});

test("real app: leak-check rejections (query string, malformed JSON, >2KB, wrong method) never forward", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);

  const withQueryString = await gatewayPost(h, `/leak-check/query?client=${NONCE}`, VALID_QUERY);
  assert.equal(withQueryString.status, 400);
  const qsBody = await withQueryString.json() as { error: string };
  assert.equal(qsBody.error, "请勿将个人信息放入 URL；查询仅接受 POST JSON 请求体");
  assert.equal(JSON.stringify(qsBody).includes(NONCE), false, "rejection echoed the query-string nonce");

  const statusQueryString = await gatewayGet(h, `/leak-check/status?token=${NONCE}`, { authorization: `Bearer ${h.token}` });
  assert.equal(statusQueryString.status, 400);
  assert.equal((await statusQueryString.json() as { error: string }).error, "请勿将个人信息放入 URL；查询仅接受 POST JSON 请求体");

  const malformed = await gatewayPost(h, "/leak-check/query", '{"q": not-json');
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json() as { error: string }).error, "请求体必须是有效的 JSON 对象");

  const oversized = await gatewayPost(h, "/leak-check/query", JSON.stringify({ q: PHONE, authorized: true, padding: "占".repeat(2200) }));
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json() as { error: string }).error, "只支持单条查询，请求体不得超过 2 KB");

  const getQuery = await gatewayGet(h, "/leak-check/query", { authorization: `Bearer ${h.token}` });
  assert.equal(getQuery.status, 405);
  assert.equal(getQuery.headers.get("allow"), "POST");
  const postStatus = await gatewayPost(h, "/leak-check/status", "");
  assert.equal(postStatus.status, 405);
  assert.equal(postStatus.headers.get("allow"), "GET");

  assert.equal(h.sentinel.resolveRouteCalls, 0, "a rejected leak-check request reached the forwarding pipeline");
});

test("real app: unknown leak-check endpoints and non-token credentials never forward", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  for (const path of ["/leak-check", "/leak-check/other", "/leak-check/dig"]) {
    const response = await gatewayPost(h, path, VALID_QUERY);
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: "unknown leak-check endpoint" }, path);
  }

  const invalidToken = await gatewayPost(h, "/leak-check/query", VALID_QUERY, "cp_not-a-real-token");
  assert.equal(invalidToken.status, 401);
  assert.equal(
    (await invalidToken.json() as { error: string }).error,
    "网关工具需要有效的网关 Token，不接受管理员会话 Cookie",
  );

  const anonymous = await gatewayPost(h, "/leak-check/query", VALID_QUERY, "");
  assert.equal(anonymous.status, 401);
  assert.equal(
    (await anonymous.json() as { error: string }).error,
    "网关工具需要有效的网关 Token，不接受管理员会话 Cookie",
  );

  const sessionOnly = await gatewayGet(h, "/leak-check/status", { cookie: h.sessionCookie });
  assert.equal(sessionOnly.status, 401, "admin session cookie must not unlock the gateway tool");
  assert.equal(
    (await sessionOnly.json() as { error: string }).error,
    "网关工具需要有效的网关 Token，不接受管理员会话 Cookie",
  );

  assert.equal(h.sentinel.resolveRouteCalls, 0, "an unknown or rejected leak-check request reached the forwarding pipeline");
});

test("control: an ordinary /gw forwarding request on the real app does reach the resolveRoute sentinel", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const response = await gatewayPost(h, "/v1/embeddings", JSON.stringify({ model: "sentinel-control-model", input: "probe" }));
  assert.equal(response.status, 500);
  const body = await response.json() as { error: string };
  assert.match(body.error, /sentinel: handleGatewayForward reached resolveRoute/);
  assert.equal(h.sentinel.resolveRouteCalls, 1);
  assert.ok(h.sentinel.authenticateCalls >= 1, "forwarding authenticated the token before the sentinel");
});

test("mutation control: with forwarding above leak-check the query hits the sentinel and the isolation assertions would fail", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const tool = new LeakCheck({ dataDir: h.dataDir, dbPath: h.dbFile, gatewayEnabled: true });
  const routes = createLeakCheckRoutes(h.service, tool);
  const broken = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024, disableRequestLogging: true });
  broken.setErrorHandler((error: FastifyError, _request, reply: FastifyReply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    reply.code(status).send({ error: error.message });
  });
  broken.addContentTypeParser("application/json", { parseAs: "buffer" }, (request: FastifyRequest, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  broken.addContentTypeParser("*", { parseAs: "buffer" }, (request: FastifyRequest, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  // app.ts regression simulation: the leak-check guard moved BELOW forwarding.
  broken.all("/gw/*", async (request, reply) => {
    await handleGatewayForward(request, reply, h.service);
    if (await routes.handleGateway(request, reply)) return;
  });
  t.after(async () => {
    await broken.close();
    await tool.close();
  });
  await broken.listen({ host: "127.0.0.1", port: 0 });
  const address = broken.server.address();
  if (!address || typeof address === "string") throw new Error("broken-order app did not bind");
  const response = await fetch(`http://127.0.0.1:${address.port}/gw/leak-check/query`, {
    method: "POST",
    headers: { ...JSON_HEADERS, authorization: `Bearer ${h.token}` },
    body: VALID_QUERY,
    signal: AbortSignal.timeout(15_000),
  });
  // This is exactly the observable the tests above forbid: the query bypassed
  // the leak-check guard and entered handleGatewayForward (sentinel fired).
  assert.equal(response.status, 500);
  const body = await response.json() as { error: string };
  assert.match(body.error, /sentinel: handleGatewayForward reached resolveRoute/);
  assert.equal(h.sentinel.resolveRouteCalls, 1);
});

test("unknown /api/ route with a query-string personal marker returns a generic 404 without echo (UI bundle present)", { timeout: 20_000 }, async (t) => {
  const h = await harness(t, "present");
  const home = await fetch(`${h.base}/`, { signal: AbortSignal.timeout(15_000) });
  assert.equal(home.status, 200);
  assert.match(await home.text(), /fixture ui bundle/);
  const response = await fetch(`${h.base}/api/definitely-not-a-route?phone=${PHONE}&nonce=${NONCE}`, {
    headers: { authorization: `Bearer ${h.adminToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 404);
  const text = await response.text();
  assert.equal(text.includes(PHONE), false, `404 echoed the personal marker: ${text}`);
  assert.equal(text.includes(NONCE), false, `404 echoed the query string: ${text}`);
  assert.deepEqual(JSON.parse(text), { error: "not found" });
});

test("unknown /api/ route with a query-string personal marker returns a generic 404 without echo (UI bundle absent)", { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const home = await fetch(`${h.base}/`, { signal: AbortSignal.timeout(15_000) });
  assert.equal(home.status, 200);
  assert.match(await home.text(), /UI bundle is missing/);
  const response = await fetch(`${h.base}/api/definitely-not-a-route?phone=${PHONE}&nonce=${NONCE}`, {
    headers: { authorization: `Bearer ${h.adminToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 404);
  const text = await response.text();
  assert.equal(text.includes(PHONE), false, `404 echoed the personal marker: ${text}`);
  assert.equal(text.includes(NONCE), false, `404 echoed the query string: ${text}`);
});
