import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretBox } from "@coding-hub/core";
import Fastify from "fastify";
import { handleHordeGateway } from "../src/image-horde-gateway.js";
import { HordeImages, HordeError, hordeOwner, isHordeModel, prepareHordeInput } from "../src/image-horde.js";
import { registerControlRoutes } from "../src/routes.js";
import type { PlatformService } from "../src/service.js";

const key = "fixture-aihorde-key";
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]).toString("base64");
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
const input = { model: "aihorde/auto", prompt: "fixture cat" };
const auth = { authorization: "Bearer fixture-client-token" };
const adminAuth = { authorization: "Bearer fixture-admin-token" };

function fixture(fetchImpl: typeof fetch = async () => json({})) {
  const dataDir = mkdtempSync(join(tmpdir(), "horde-test-"));
  const secrets = new SecretBox("a".repeat(64));
  const values = new Map<string, string>();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const store = {
    kvGet: (slot: string) => values.get(slot) ?? null,
    kvSet: (slot: string, value: string) => { values.set(slot, value); },
    kvGetJson: <T>(slot: string, fallback: T): T => values.has(slot) ? JSON.parse(values.get(slot)!) as T : fallback,
    kvSetJson: (slot: string, value: unknown) => { values.set(slot, JSON.stringify(value)); },
  };
  let now = Date.now();
  const terminalEvents: Array<{ tokenId: string; model: string; status: number }> = [];
  const recreate = () => new HordeImages({ store, secrets, now: () => now,
    onTerminal: (event) => { terminalEvents.push(event); }, dataDir,
    fetchImpl: async (url, init) => { calls.push({ url: String(url), init }); return fetchImpl(url, init); } });
  const images = recreate();
  return { dataDir, store, secrets, images, calls, recreate, terminalEvents,
    configure: () => store.kvSet("secret:aihorde_api_key", secrets.encrypt(key)),
    advance: (ms: number) => { now += ms; }, close: () => rm(dataDir, { recursive: true, force: true }) };
}

function harness(f: ReturnType<typeof fixture>, controls = false) {
  const service = {
    adminToken: "fixture-admin-token", sessionSecret: "fixture-session-secret", hordeImages: f.images,
    config: { host: "127.0.0.1", port: 8480, dataDir: f.dataDir, logsDir: join(f.dataDir, "logs") },
    secrets: f.secrets,
    store: {
      ...f.store,
      authenticate: (value: string) => value === "fixture-client-token" ? { id: "client-1", kind: "client" }
        : value === "fixture-other-token" ? { id: "client-2", kind: "client" }
        : value === "fixture-admin-token" ? { id: "admin", kind: "admin" } : null,
      recordGatewayRequest: () => {}, listAccounts: () => [], listVoiceKeys: () => [],
    },
    adapters: { agent2api: { models: async () => [] } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as PlatformService;
  const app = Fastify({ logger: false });
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, value, done) => {
    (request as unknown as { rawBody: Buffer }).rawBody = value as Buffer;
    done(null, value);
  });
  app.all("/gw/*", async (request, reply) => {
    if (await handleHordeGateway(request, reply, service)) return;
    reply.send({ fallthrough: true });
  });
  if (controls) registerControlRoutes(app, service);
  return app;
}

test("AI Horde validates model, prompt, dimensions, count and privacy flags", () => {
  assert.equal(isHordeModel("aihorde/auto"), true);
  assert.equal(isHordeModel("pool/aihorde"), false);
  const prepared = prepareHordeInput({ ...input, prompt: " cat ", size: "512x768" });
  assert.equal(prepared.payload.prompt, "cat");
  assert.equal(prepared.payload.r2, false);
  assert.equal(prepared.payload.shared, false);
  assert.equal(prepared.payload.nsfw, false);
  assert.equal(prepared.payload.censor_nsfw, true);
  assert.equal("models" in prepared.payload, false);
  assert.deepEqual(prepareHordeInput({ ...input, model: "aihorde/SDXL" }).payload.models, ["SDXL"]);
  assert.equal(prepareHordeInput({ ...input, size: "64x64" }).payload.params.width, 64);
  for (const bad of [
    { ...input, prompt: " " }, { ...input, prompt: "x".repeat(16_001) }, { ...input, size: "500x500" },
    { ...input, n: 2 }, { ...input, model: "other" }, { ...input, model: "aihorde/ " },
    { ...input, response_format: "url" }, { ...input, size: "2048x2048" },
  ]) assert.throws(() => prepareHordeInput(bad), (error) => error instanceof HordeError && error.statusCode === 400);
});

test("AI Horde validates, encrypts and masks keys; models require configuration", async () => {
  const f = fixture(async () => json({ username: "fixture-user" }));
  try {
    assert.deepEqual(f.images.config(), { configured: false, keyMasked: null });
    assert.deepEqual(f.images.models(), []);
    for (const bad of ["0000000000", "short", "has\nnewline", null]) {
      await assert.rejects(f.images.saveKey(bad), (error) => error instanceof HordeError && error.statusCode === 400);
    }
    assert.equal(f.calls.length, 0);
    assert.deepEqual(await f.images.saveKey(key), { configured: true, keyMasked: "••••-key" });
    const envelope = f.store.kvGet("secret:aihorde_api_key")!;
    assert.ok(envelope.startsWith("v1:"));
    assert.equal(f.secrets.decrypt(envelope), key);
    assert.equal(envelope.includes(key), false);
    assert.equal(f.calls[0]?.url, "https://aihorde.net/api/v2/find_user");
    assert.equal(new Headers(f.calls[0]?.init?.headers).get("apikey"), key);
    assert.deepEqual(f.images.models().map(({ id }) => id), ["aihorde/auto"]);
  } finally { await f.close(); }
});

test("AI Horde upstream errors never echo credentials or replace the configured key", async () => {
  const f = fixture(async () => json({ message: `${key} private prompt` }, 401));
  try {
    f.configure();
    const before = f.store.kvGet("secret:aihorde_api_key");
    await assert.rejects(f.images.saveKey("fixture-replacement-key"), (error) => {
      assert.ok(error instanceof HordeError);
      assert.equal(error.statusCode, 401);
      assert.doesNotMatch(error.message, /fixture|private prompt/);
      return true;
    });
    assert.equal(f.store.kvGet("secret:aihorde_api_key"), before);
  } finally { await f.close(); }
});

test("AI Horde jobs survive service recreation, throttle polls and enforce owner isolation", async () => {
  let checks = 0;
  const f = fixture(async (url) => {
    if (String(url).endsWith("/generate/async")) return json({ id: "upstream-1" });
    if (String(url).endsWith("/generate/check/upstream-1")) return json(++checks === 1
      ? { done: false, processing: 0, queue_position: 3 } : { done: true });
    if (String(url).endsWith("/generate/status/upstream-1")) return json({ generations: [{ img: png, censored: false }] });
    throw new Error("unexpected fixture call");
  });
  try {
    f.configure();
    const job = await f.images.submit(input, "token:client-1", "client-1");
    assert.equal(JSON.stringify(job).includes("upstream-1"), false);
    await assert.rejects(f.images.get(job.id, "token:client-2"), (error) => error instanceof HordeError && error.statusCode === 404);
    assert.equal((await f.images.get(job.id, "token:client-1")).queue_position, 3);
    assert.equal((await f.images.get(job.id, "token:client-1")).state, "queued");
    assert.equal(checks, 1);
    f.advance(5_000);
    const restored = f.recreate();
    const completed = await restored.get(job.id, "token:client-1");
    assert.equal(completed.state, "completed");
    assert.equal(completed.result?.fileName, `${job.id}.png`);
    assert.deepEqual(await readFile(completed.result!.path), Buffer.from(png, "base64"));
    assert.equal(JSON.stringify(f.store.kvGetJson("image:horde:jobs", [])).includes(key), false);
    await restored.get(job.id, "token:client-1");
    assert.equal(f.terminalEvents.length, 1);
    assert.equal(f.terminalEvents[0]?.status, 200);
    assert.equal(f.calls.filter(({ url }) => url.endsWith("/generate/async")).length, 1);
  } finally { await f.close(); }
});

test("AI Horde refuses worker-supplied URLs without fetching them", async () => {
  const f = fixture(async (url) => {
    if (String(url).endsWith("/generate/async")) return json({ id: "upstream-unsafe" });
    if (String(url).endsWith("/generate/check/upstream-unsafe")) return json({ done: true });
    return json({ generations: [{ img: "https://127.0.0.1/private" }] });
  });
  try {
    f.configure();
    const job = await f.images.submit(input, "admin", "admin");
    await assert.rejects(f.images.get(job.id, "admin"), (error) => error instanceof HordeError && /图片/.test(error.message));
    assert.ok(f.calls.every(({ url }) => url.startsWith("https://aihorde.net/api/v2/")));
  } finally { await f.close(); }
});

test("AI Horde censorship and expired upstream jobs become terminal failures", async () => {
  for (const expired of [false, true]) {
    const f = fixture(async (url) => {
      if (String(url).endsWith("/generate/async")) return json({ id: "upstream-failed" });
      if (String(url).endsWith("/generate/check/upstream-failed")) return expired ? json({}, 404) : json({ done: true });
      return json({ generations: [{ img: png, censored: true }] });
    });
    try {
      f.configure();
      const job = await f.images.submit(input, "admin", "admin");
      const failed = await f.images.get(job.id, "admin");
      assert.equal(failed.state, "failed");
      assert.match(failed.error!, expired ? /过期/ : /拦截/);
      assert.equal(failed.result, undefined);
      assert.equal(f.terminalEvents.length, 1);
    } finally { await f.close(); }
  }
});

test("AI Horde serializes concurrent polls and cancellation; terminal cancellation is idempotent", async () => {
  let checks = 0;
  let deletes = 0;
  const f = fixture(async (url, init) => {
    if (String(url).endsWith("/generate/async")) return json({ id: "upstream-cancel" });
    if (init?.method === "DELETE") { deletes++; return json({}); }
    checks++;
    return json({ done: false, processing: 1 });
  });
  try {
    f.configure();
    const job = await f.images.submit(input, "admin", "admin");
    await Promise.all([f.images.get(job.id, "admin"), f.images.get(job.id, "admin"), f.images.cancel(job.id, "admin")]);
    assert.equal((await f.images.get(job.id, "admin")).state, "cancelled");
    assert.equal((await f.images.cancel(job.id, "admin")).state, "cancelled");
    assert.equal(checks, 1);
    assert.equal(deletes, 1);
    assert.equal(f.terminalEvents.length, 1);
    assert.equal(f.terminalEvents[0]?.status, 499);
  } finally { await f.close(); }
});

test("AI Horde reserves per-owner capacity during concurrent submissions", async () => {
  let count = 0;
  const f = fixture(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return json({ id: `upstream-${++count}` }); });
  try {
    f.configure();
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => f.images.submit(input, "admin", "admin")));
    assert.equal(results.filter(({ status }) => status === "fulfilled").length, 3);
    const rejected = results.find(({ status }) => status === "rejected") as PromiseRejectedResult;
    assert.equal(rejected.reason.statusCode, 429);
    assert.equal(count, 3);
  } finally { await f.close(); }
});

test("AI Horde expired jobs are not exposed and synchronous wait expiry preserves pending work", async () => {
  const f = fixture(async (url) => String(url).endsWith("/generate/async") ? json({ id: "upstream-pending" }) : json({ done: false }));
  try {
    f.configure();
    const job = await f.images.submit(input, "admin", "admin");
    await assert.rejects(f.images.wait(job.id, "admin", undefined, 10), (error) => error instanceof HordeError && error.code === "horde_pending");
    assert.equal((await f.images.get(job.id, "admin")).state, "queued");
    assert.equal(f.calls.some(({ init }) => init?.method === "DELETE"), false);
    f.advance(24 * 60 * 60 * 1000);
    await assert.rejects(f.images.get(job.id, "admin"), (error) => error instanceof HordeError && error.statusCode === 404);
  } finally { await f.close(); }
});

test("AI Horde gateway preserves other providers, requires authentication and supports owned async jobs", async () => {
  const f = fixture(async (url) => String(url).endsWith("/generate/async") ? json({ id: "upstream-gateway" }) : json({ done: false }));
  const app = harness(f);
  try {
    f.configure();
    const unrelated = await app.inject({ method: "POST", url: "/gw/v1/images/generations", payload: { ...input, model: "pool/image" } });
    assert.deepEqual(unrelated.json(), { fallthrough: true });
    const unauthorized = await app.inject({ method: "POST", url: "/gw/v1/images/generations", payload: input });
    assert.equal(unauthorized.statusCode, 401);
    const submitted = await app.inject({ method: "POST", url: "/gw/v1/images/generations", headers: { ...auth, prefer: "respond-async" }, payload: input });
    assert.equal(submitted.statusCode, 202);
    const id = submitted.json().id as string;
    assert.equal(submitted.headers["x-image-job-id"], id);
    assert.equal(submitted.headers["cache-control"], "no-store");
    const unknown = await app.inject({ method: "GET", url: `/gw/v1/images/jobs/${id}`, headers: { authorization: "Bearer unknown" } });
    assert.equal(unknown.statusCode, 401);
    for (const method of ["GET", "DELETE"] as const) {
      const other = await app.inject({ method, url: `/gw/v1/images/jobs/${id}`, headers: { authorization: "Bearer fixture-other-token" } });
      assert.equal(other.statusCode, 404);
    }
    const pending = await app.inject({ method: "GET", url: `/gw/v1/images/jobs/${id}`, headers: auth });
    assert.equal(pending.json().job.state, "queued");
    const cancelled = await app.inject({ method: "DELETE", url: `/gw/v1/images/jobs/${id}`, headers: auth });
    assert.equal(cancelled.json().job.state, "cancelled");
    assert.equal(hordeOwner({ kind: "admin", id: "admin" }), "admin");
    assert.equal(hordeOwner({ kind: "client", id: "client-1" }), "token:client-1");
  } finally { await app.close(); await f.close(); }
});

test("AI Horde synchronous gateway returns OpenAI image bytes, never a local filesystem path", async () => {
  const f = fixture(async (url) => String(url).endsWith("/generate/async") ? json({ id: "upstream-sync" })
    : String(url).includes("/generate/check/") ? json({ done: true }) : json({ generations: [{ img: png }] }));
  const app = harness(f);
  try {
    f.configure();
    const response = await app.inject({ method: "POST", url: "/gw/v1/images/generations", headers: auth, payload: input });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().data[0].b64_json, png);
    assert.equal(response.body.includes(f.dataDir), false);
    const id = response.headers["x-image-job-id"];
    const polled = await app.inject({ method: "GET", url: `/gw/v1/images/jobs/${id}`, headers: auth });
    assert.equal(polled.json().job.result.b64_json, png);
    assert.equal(polled.json().job.result.path, undefined);
    assert.equal(polled.json().job.result.url, undefined);
  } finally { await app.close(); await f.close(); }
});

test("AI Horde console configuration and job endpoints require admin authorization", async () => {
  const f = fixture(async (url) => String(url).endsWith("/generate/async") ? json({ id: "upstream-console" }) : json({}));
  const app = harness(f, true);
  try {
    for (const headers of [{}, auth]) {
      const response = await app.inject({ method: "GET", url: "/api/image/horde/config", headers });
      assert.equal(response.statusCode, 401);
      const write = await app.inject({ method: "POST", url: "/api/image/horde/config", headers, payload: { apiKey: key } });
      assert.equal(write.statusCode, 401);
    }
    const saved = await app.inject({ method: "POST", url: "/api/image/horde/config", headers: adminAuth, payload: { apiKey: key } });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().keyMasked, "••••-key");
    assert.equal(saved.body.includes(key), false);
    const models = await app.inject({ method: "GET", url: "/api/image/models" });
    assert.equal(models.json().items[0].id, "aihorde/auto");
    const submitted = await app.inject({ method: "POST", url: "/api/image/generate", headers: adminAuth, payload: input });
    assert.equal(submitted.statusCode, 202);
    const id = submitted.json().job.id as string;
    const denied = await app.inject({ method: "GET", url: `/api/image/jobs/${id}`, headers: auth });
    assert.equal(denied.statusCode, 401);
    const cancelled = await app.inject({ method: "DELETE", url: `/api/image/jobs/${id}`, headers: adminAuth });
    assert.equal(cancelled.json().job.state, "cancelled");
  } finally { await app.close(); await f.close(); }
});
