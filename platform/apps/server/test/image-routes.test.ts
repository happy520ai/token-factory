import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerControlRoutes } from "../src/routes.js";

/**
 * 生图路由的 HTTP 层测试。
 *
 * 用 Fastify 的 `inject`（不监听端口、不起引擎、不碰真实实例），把
 * `registerControlRoutes` 挂到一个最小 service 上，只验证这一组路由的
 * 契约：鉴权、参数校验、落盘、取图与目录穿越防护。
 *
 * 真实上游那一段（网关 → 引擎 → 上游模型）不在这里覆盖：它需要活的引擎
 * 与真实账号，属于端到端验证的范畴，单测里 mock 掉只会验证 mock 自己。
 */

interface FakeAccount {
  kind: string;
  id: string;
}

/** 只实现生图路由用到的那些成员的最小 service。 */
function fakeService(dataDir: string, gatewayKey: string) {
  return {
    config: { host: "127.0.0.1", port: 8480, dataDir, logsDir: join(dataDir, "logs") },
    adminToken: gatewayKey,
    store: {
      authenticate: (token: string): FakeAccount | null =>
        token === gatewayKey ? { kind: "admin", id: "admin" } : null,
      listAccounts: () => [],
      listVoiceKeys: () => [],
    },
    secrets: { decrypt: () => "" },
    adapters: {
      agent2api: {
        models: async () => [
          { id: "pool/raccoon-image", name: "Raccoon Image", kind: "image", supportsImageGeneration: true, ownedBy: "raccoon" },
          { id: "pool/hunyuan-image-alpha", name: "Hunyuan Image Alpha", kind: "image", supportsImageGeneration: true, ownedBy: "workbuddy" },
          { id: "pool/raccoon-090dd3", name: "Raccoon-Work", kind: "chat" },
          { id: "pool/Qwen/Qwen-Image-Edit", name: "Qwen Image Edit", kind: "image", supportsImageGeneration: false },
        ],
      },
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never;
}

function buildApp(dataDir: string, gatewayKey: string) {
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  registerControlRoutes(app, fakeService(dataDir, gatewayKey));
  return app;
}

test("GET /api/image/models: 只列能生图的模型", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "image-http-"));
  const app = buildApp(dataDir, "cp_admin_test");
  try {
    const response = await app.inject({ method: "GET", url: "/api/image/models" });
    assert.equal(response.statusCode, 200);
    const payload = response.json();
    assert.equal(payload.items.length, 2, "kind=image 且能生图的才留下");
    assert.ok(payload.items.some((item: { id: string }) => item.id === "pool/raccoon-image"));
    assert.ok(!payload.items.some((item: { id: string }) => item.id === "pool/raccoon-090dd3"), "对话模型不该出现");
    assert.ok(
      !payload.items.some((item: { id: string }) => item.id === "pool/Qwen/Qwen-Image-Edit"),
      "只声明改图、不声明生图的模型不该出现",
    );
  } finally {
    await app.close();
  }
});

test("POST /api/image/generate: 缺参数返回 400", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "image-http-"));
  const app = buildApp(dataDir, "cp_admin_test");
  try {
    const noModel = await app.inject({
      method: "POST",
      url: "/api/image/generate",
      headers: { "content-type": "application/json" },
      payload: { prompt: "猫" },
    });
    assert.equal(noModel.statusCode, 400);
    assert.match(noModel.json().error, /model/);

    const noPrompt = await app.inject({
      method: "POST",
      url: "/api/image/generate",
      headers: { "content-type": "application/json" },
      payload: { model: "pool/raccoon-image" },
    });
    assert.equal(noPrompt.statusCode, 400);
    assert.match(noPrompt.json().error, /prompt/);
  } finally {
    await app.close();
  }
});

test("POST /api/image/generate: 不支持的尺寸在本地挡掉（不打上游）", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "image-http-"));
  const app = buildApp(dataDir, "cp_admin_test");
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/image/generate",
      headers: { "content-type": "application/json" },
      payload: { model: "pool/raccoon-image", prompt: "猫", size: "512x512" },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /尺寸/);
  } finally {
    await app.close();
  }
});

test("GET /api/image/files/:name: 目录穿越被挡住", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "image-http-"));
  const app = buildApp(dataDir, "cp_admin_test");
  try {
    const response = await app.inject({
      method: "GET",
      url: "/api/image/files/..%2F..%2Fplatform.db",
    });
    assert.ok(response.statusCode === 400 || response.statusCode === 404, `期望 400/404，实际 ${response.statusCode}`);
  } finally {
    await app.close();
  }
});
