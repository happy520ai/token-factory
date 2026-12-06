import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { test } from "node:test";
import { createSessionToken } from "../src/auth.js";
import { LeakCheck } from "../src/leak-check.js";
import { createLeakCheckRoutes } from "../src/leak-check-routes.js";
import type { PlatformService } from "../src/service.js";

function createDatabase(file: string) {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE source(id INTEGER PRIMARY KEY,source TEXT); CREATE TABLE person(id TEXT,name TEXT,receiver TEXT,nickname TEXT,phone TEXT,address TEXT,car TEXT,email TEXT,qq INTEGER,weibo INTEGER,contact TEXT,company TEXT,source_id INTEGER); CREATE INDEX person_phone_idx ON person(phone); INSERT INTO source VALUES(1,'fixture source'); INSERT INTO person(phone,name,source_id) VALUES('13800138000','张三',1);");
  db.close();
}

async function harness(gatewayEnabled = false) {
  const directory = mkdtempSync(join(tmpdir(), "leak-check-routes-"));
  const file = join(directory, "records.db");
  createDatabase(file);
  const secret = "test-session-secret";
  const service = {
    sessionSecret: secret,
    store: { authenticate(token: string) {
      if (token === "admin-token") return { id: "admin-1", kind: "admin" as const };
      if (token === "client-token") return { id: "client-1", kind: "client" as const };
      return null;
    } },
  } as unknown as PlatformService;
  const tool = new LeakCheck({ dataDir: directory, dbPath: file, gatewayEnabled });
  const routes = createLeakCheckRoutes(service, tool);
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024, disableRequestLogging: true });
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => { (request as any).rawBody = body; done(null, body); });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (request, body, done) => { (request as any).rawBody = body; done(null, body); });
  routes.register(app);
  app.all("/gw/*", async (request, reply) => {
    if (await routes.handleGateway(request, reply)) return;
    reply.code(404).send({ error: "not found" });
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  return { app, base: `http://127.0.0.1:${address.port}`, close: async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); } };
}

const json = { "content-type": "application/json" };
test("management API requires admin auth and never caches status or query responses", async () => {
  const app = await harness();
  try {
    assert.equal((await fetch(`${app.base}/api/leak-check/status`)).status, 401);
    const status = await fetch(`${app.base}/api/leak-check/status`, { headers: { authorization: "Bearer admin-token" } });
    assert.equal(status.status, 200);
    assert.equal(status.headers.get("cache-control"), "no-store");
    assert.equal((await status.json() as any).state, "ready");
    const query = await fetch(`${app.base}/api/leak-check/query`, { method: "POST", headers: { ...json, authorization: "Bearer admin-token" }, body: JSON.stringify({ q: "13800138000", authorized: true }) });
    assert.equal(query.status, 200);
    assert.equal(query.headers.get("cache-control"), "no-store");
    const body = await query.json() as any;
    assert.equal(body.recordCount, 1);
    assert.equal(JSON.stringify(body).includes("13800138000"), false);
  } finally { await app.close(); }
});

test("query requires affirmative authorization, strict POST JSON, and never accepts query strings", async () => {
  const app = await harness();
  try {
    const auth = { ...json, authorization: "Bearer admin-token" };
    assert.equal((await fetch(`${app.base}/api/leak-check/query`, { method: "POST", headers: auth, body: JSON.stringify({ q: "13800138000" }) })).status, 400);
    assert.equal((await fetch(`${app.base}/api/leak-check/query`, { method: "POST", headers: auth, body: JSON.stringify({ q: "13800138000", authorized: true, export: true }) })).status, 400);
    assert.equal((await fetch(`${app.base}/api/leak-check/query?q=13800138000`, { method: "POST", headers: auth, body: JSON.stringify({ q: "13800138000", authorized: true }) })).status, 400);
    assert.equal((await fetch(`${app.base}/api/leak-check/query`, { method: "PUT", headers: auth })).status, 405);
    assert.equal((await fetch(`${app.base}/api/leak-check/query`, { method: "POST", headers: { authorization: "Bearer admin-token", "content-type": "text/plain" }, body: "hi" })).status, 415);
  } finally { await app.close(); }
});

test("gateway access is opt-in, token-only, rate-limited, and responds with upstream masked shape", async () => {
  const disabled = await harness(false);
  try {
    assert.equal((await fetch(`${disabled.base}/gw/leak-check/status`, { headers: { authorization: "Bearer client-token" } })).status, 403);
    const session = createSessionToken("test-session-secret");
    assert.equal((await fetch(`${disabled.base}/gw/leak-check/status`, { headers: { cookie: `hub_session=${session}` } })).status, 401);
  } finally { await disabled.close(); }

  const app = await harness(true);
  try {
    const headers = { ...json, authorization: "Bearer client-token" };
    const query = () => fetch(`${app.base}/gw/leak-check/dig/masking`, { method: "POST", headers, body: JSON.stringify({ q: "13800138000", authorized: true }) });
    const result = await query();
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("x-leak-check-records"), "1");
    const body = await result.json() as any;
    assert.deepEqual(Object.keys(body).sort(), ["address", "car", "company", "contact", "email", "id", "name", "nickname", "phone", "qq", "receiver", "source", "weibo"].sort());
    assert.deepEqual(body.phone, ["13*******00"]);
    assert.equal(JSON.stringify(body).includes("13800138000"), false);
    for (let i = 1; i < 30; i += 1) assert.equal((await query()).status, 200);
    const limited = await query();
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
  } finally { await app.close(); }
});
