import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { SecretBox, Store } from "@coding-hub/core";
import { authenticateAdmin } from "../src/auth.js";
import { BiviaClient, resolveBiviaUpstreamPath } from "../src/bivia.js";
import { handleBiviaGateway } from "../src/bivia-gateway.js";
import { registerBiviaControlRoutes } from "../src/bivia-routes.js";
import type { PlatformService } from "../src/service.js";

const KEY_ONE = "fixture-bivia-key-one";
const KEY_TWO = "fixture-bivia-key-two";

function fixtureStore() {
  const dir = mkdtempSync(join(tmpdir(), "hub-bivia-test-"));
  const store = new Store(join(dir, "platform.db"));
  const secrets = new SecretBox("1".repeat(64));
  const addKey = (token: string, label: string) => store.addBiviaKey({
    label,
    masked: `${token.slice(0, 4)}...${token.slice(-4)}`,
    envelope: secrets.encrypt(token),
  });
  return { dir, store, secrets, addKey, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function fakeResponse(status: number, body: string, contentType = "application/json") {
  return new Response(body, { status, headers: { "content-type": contentType } });
}

test("Bivia path allowlist maps only documented decision endpoints", () => {
  for (const endpoint of ["boolean", "choice", "decide", "score", "set", "span", "extract", "ground", "ds", "v1/systemone"]) {
    assert.ok(resolveBiviaUpstreamPath(`/v1/bivia/${endpoint}`, "POST"));
  }
  assert.equal(resolveBiviaUpstreamPath("/v1/bivia/models", "GET"), "/v1/models");
  assert.equal(resolveBiviaUpstreamPath("/v1/bivia/capabilities", "GET"), "/capabilities");
  assert.equal(resolveBiviaUpstreamPath("/v1/bivia/../../admin", "POST"), null);
  assert.equal(resolveBiviaUpstreamPath("/v1/bivia/boolean", "GET"), null);
  assert.equal(resolveBiviaUpstreamPath("/v1/bivia/models", "POST"), null);
});

test("Bivia key pool encrypts at rest, hides envelopes, and fails over on 401", async () => {
  const f = fixtureStore();
  try {
    const first = f.addKey(KEY_ONE, "Bivia #1");
    const second = f.addKey(KEY_TWO, "Bivia #2");
    assert.notEqual(first.envelope, KEY_ONE);
    assert.notEqual(second.envelope, KEY_TWO);
    assert.equal(f.secrets.decrypt(first.envelope), KEY_ONE);

    const requests: Array<{ url: string; authorization: string; body: string | null }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        authorization: String(new Headers(init?.headers).get("authorization")),
        body: init?.body == null ? null : String(init.body),
      });
      if (requests.length === 1) return fakeResponse(401, '{"message":"invalid key"}');
      return fakeResponse(200, JSON.stringify({ type: "boolean", value: "yes", keyEcho: KEY_TWO }));
    };
    const client = new BiviaClient(f.store, f.secrets, fetcher);
    const result = await client.forward("/boolean", "POST", Buffer.from('{"question":"Is this true?","state":"fixture"}'));
    assert.equal(result.status, 200);
    assert.equal(result.keyId, second.id);
    assert.doesNotMatch(result.body, new RegExp(KEY_TWO));
    assert.equal(requests[0]?.url, "https://api.articul8.ai/bivia/boolean");
    assert.equal(requests[0]?.authorization, `Bearer ${KEY_ONE}`);
    assert.equal(requests[1]?.authorization, `Bearer ${KEY_TWO}`);
    assert.match(requests[1]?.body ?? "", /Is this true/);
    assert.deepEqual(f.store.listBiviaKeys().map((key) => key.failures), [1, 0]);
  } finally { f.close(); }
});

test("Bivia key pool fails over after a transient upstream failure without logging tokens", async () => {
  const f = fixtureStore();
  try {
    f.addKey(KEY_ONE, "Bivia #1");
    f.addKey(KEY_TWO, "Bivia #2");
    let attempts = 0;
    const client = new BiviaClient(f.store, f.secrets, async () => {
      attempts++;
      if (attempts === 1) throw new Error("socket reset with private credential text");
      return fakeResponse(200, '{"type":"boolean","value":"yes"}');
    });
    const result = await client.forward("/boolean", "POST", Buffer.from('{"question":"fixture?"}'));
    assert.equal(result.status, 200);
    assert.equal(attempts, 2);
    assert.deepEqual(f.store.listBiviaKeys().map((key) => key.failures), [1, 0]);
    assert.doesNotMatch(JSON.stringify(f.store.listBiviaKeys()), new RegExp(`${KEY_ONE}|${KEY_TWO}`));
  } finally { f.close(); }
});

test("Bivia management API encrypts credentials and never returns plaintext", async () => {
  const f = fixtureStore();
  const admin = f.store.createToken("admin-fixture", "admin");
  const service = {
    store: f.store,
    secrets: f.secrets,
    logger: { info() {} },
  } as unknown as PlatformService;
  (service.store as unknown as { addEvent: () => void }).addEvent = () => {};
  const app = Fastify({ logger: false });
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.addHook("preHandler", async (request, reply) => {
    if (!authenticateAdmin(request, service)) reply.code(401).send({ error: "unauthorized" });
  });
  registerBiviaControlRoutes(app, service);
  try {
    const payload = { keys: [KEY_ONE, KEY_TWO] };
    const added = await app.inject({ method: "POST", url: "/api/bivia/keys", headers: { authorization: `Bearer ${admin.token}` }, payload });
    assert.equal(added.statusCode, 200);
    assert.equal(added.json().added.length, 2);
    assert.doesNotMatch(added.body, new RegExp(`${KEY_ONE}|${KEY_TWO}`));
    assert.equal(f.store.listBiviaKeys().length, 2);

    const duplicate = await app.inject({ method: "POST", url: "/api/bivia/keys", headers: { authorization: `Bearer ${admin.token}` }, payload });
    assert.deepEqual(duplicate.json(), { added: [], duplicates: 2 });
    assert.equal(f.store.listBiviaKeys().length, 2);

    const listed = await app.inject({ method: "GET", url: "/api/bivia/keys", headers: { authorization: `Bearer ${admin.token}` } });
    assert.equal(listed.statusCode, 200);
    assert.doesNotMatch(listed.body, new RegExp(`${KEY_ONE}|${KEY_TWO}|envelope`));
    assert.equal(listed.json().endpoints.includes("boolean"), true);
    assert.equal((await app.inject({ method: "POST", url: "/api/bivia/keys", payload })).statusCode, 401);
  } finally { await app.close(); f.close(); }
});

test("Bivia gateway authenticates platform clients, records usage, and proxies decision JSON", async () => {
  const f = fixtureStore();
  try {
    f.addKey(KEY_ONE, "Bivia #1");
    const clientToken = f.store.createToken("client-fixture").token;
    const upstreamRequests: string[] = [];
    const bivia = new BiviaClient(f.store, f.secrets, async (input) => {
      upstreamRequests.push(String(input));
      return fakeResponse(200, '{"type":"boolean","value":"yes"}');
    });
    const service = {
      sessionSecret: "fixture-session-secret",
      store: f.store,
      biviaClient: () => bivia,
    } as unknown as PlatformService;
    const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
    app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
      (request as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
      done(null, body);
    });
    app.all("/gw/*", async (request, reply) => {
      if (await handleBiviaGateway(request, reply, service)) return;
      reply.code(404).send({ error: "fallthrough" });
    });
    try {
      const payload = { question: "Does water contain oxygen?", state: "Water contains oxygen." };
      const unauthorized = await app.inject({ method: "POST", url: "/gw/v1/bivia/boolean", payload });
      assert.equal(unauthorized.statusCode, 401);
      assert.equal(upstreamRequests.length, 0);

      const response = await app.inject({ method: "POST", url: "/gw/v1/bivia/boolean", headers: {
        authorization: `Bearer ${clientToken}`, "content-type": "application/json",
      }, payload });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { type: "boolean", value: "yes" });
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(upstreamRequests[0], "https://api.articul8.ai/bivia/boolean");
      assert.equal(f.store.gatewaySummary().requests, 1, "only authenticated gateway requests are recorded");
    } finally { await app.close(); }
  } finally { f.close(); }
});
