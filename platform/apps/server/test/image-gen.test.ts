import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFileName,
  generateImage,
  ImageGenError,
  normaliseSize,
} from "../src/image-gen.js";
import { resolveImageFile } from "../src/routes.js";

test("normaliseSize: 默认 1024x1024，白名单内原样返回", () => {
  assert.equal(normaliseSize(undefined), "1024x1024");
  assert.equal(normaliseSize("  "), "1024x1024");
  assert.equal(normaliseSize("2048x2048"), "2048x2048");
});

test("normaliseSize: 不支持的尺寸在本地就挡掉，不去打上游", () => {
  // 上游只实测过 1024/2048；让错误在本地发生，省一次上游往返。
  assert.throws(() => normaliseSize("512x512"), (error: unknown) => {
    assert.ok(error instanceof ImageGenError);
    assert.equal(error.statusCode, 400);
    return true;
  });
});

test("buildFileName: 文件名安全且带随机后缀（避免同名覆盖导致缓存串图）", () => {
  const name = buildFileName("pool/raccoon-image");
  assert.match(name, /\.png$/);
  assert.ok(!name.includes("/"), "文件名里不能有路径分隔符");
  const other = buildFileName("pool/raccoon-image");
  assert.notEqual(name, other, "同一模型两次生成的文件名必须不同");
});

test("resolveImageFile: 目录穿越被挡住", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "image-gen-"));
  assert.equal(resolveImageFile(dataDir, "../../secret.txt"), null);
  assert.equal(resolveImageFile(dataDir, "..\\..\\secret.txt"), null);
  assert.equal(resolveImageFile(dataDir, "sub/dir.png"), null);
  assert.equal(resolveImageFile(dataDir, ""), null);
});

test("resolveImageFile: 正常文件名落在 images 目录里", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "image-gen-"));
  const target = resolveImageFile(dataDir, "20260101-pool-raccoon-image-ab12cd.png");
  assert.ok(target);
  assert.ok(target.includes("images"));
  assert.ok(target.endsWith("20260101-pool-raccoon-image-ab12cd.png"));
});

test("generateImage: 上游返回 b64 时落盘并返回预览地址", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "image-gen-"));
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ data: [{ b64_json: png.toString("base64") }], size: "1024x1024", model: "raccoon-image" }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  try {
    const result = await generateImage({
      gatewayBase: "http://127.0.0.1:8480/gw",
      gatewayKey: "cp_test",
      dataDir,
      input: { model: "pool/raccoon-image", prompt: "一只猫" },
    });
    assert.equal(result.bytes, png.length);
    assert.equal(result.size, "1024x1024");
    assert.ok(existsSync(result.path), "图片要真的落盘");
    assert.equal(readFileSync(result.path).length, png.length);
    assert.ok(result.path.includes("images"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generateImage: 空提示词与 n>1 在本地就被拒绝", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "image-gen-"));
  await assert.rejects(
    () => generateImage({ gatewayBase: "x", gatewayKey: "k", dataDir, input: { model: "m", prompt: "  " } }),
    (error: unknown) => error instanceof ImageGenError && error.statusCode === 400,
  );
  await assert.rejects(
    () => generateImage({ gatewayBase: "x", gatewayKey: "k", dataDir, input: { model: "m", prompt: "猫", n: 2 } }),
    (error: unknown) => error instanceof ImageGenError && error.statusCode === 400,
  );
});

test("generateImage: 上游报错时把消息带出来（不吞错）", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "image-gen-"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "小浣熊图片接口单次仅支持 n=1" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  try {
    await assert.rejects(
      () =>
        generateImage({
          gatewayBase: "http://127.0.0.1:8480/gw",
          gatewayKey: "cp_test",
          dataDir,
          input: { model: "pool/raccoon-image", prompt: "猫" },
        }),
      (error: unknown) => {
        assert.ok(error instanceof ImageGenError);
        assert.equal(error.statusCode, 400);
        assert.match(error.message, /n=1/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
