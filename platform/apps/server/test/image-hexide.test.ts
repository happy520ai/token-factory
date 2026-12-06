import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertHexideModel,
  HEXIDE_IMAGE_SIZE,
  HEXIDE_IMAGE_MODELS,
  HexideImageError,
  HexideImages,
  hexideUpstreamModel,
  isHexideImageModel,
} from "../src/image-hexide.js";

/**
 * 假密钥盒：不做真加密，只做可逆的 base64 变换。
 * 目的是验证「落库的是密文、读出来能还原」这条链路，密钥的强度由真实的
 * SecretBox 负责（平台启动时从环境变量加载）。
 */
function fakeSecrets() {
  return {
    encrypt: (value: string) => Buffer.from(value, "utf8").toString("base64"),
    decrypt: (value: string) => Buffer.from(value, "base64").toString("utf8"),
  };
}
function fakeStore() {
  const kv = new Map<string, string>();
  return {
    kvGet: (key: string) => kv.get(key) ?? null,
    kvSet: (key: string, value: string) => void kv.set(key, value),
  };
}

test("模型前缀识别：只有 hexide/ 前缀才算 Hexide 生图模型", () => {
  assert.equal(isHexideImageModel("hexide/gpt-image-2.5-flare"), true);
  assert.equal(isHexideImageModel("pool/raccoon-image"), false);
  assert.equal(isHexideImageModel("aihorde/auto"), false);
  assert.equal(isHexideImageModel(undefined), false);
});

test("hexideUpstreamModel: 去掉前缀拿到上游裸名", () => {
  assert.equal(hexideUpstreamModel("hexide/gpt-image-2.5-flare"), "gpt-image-2.5-flare");
});

test("assertHexideModel: 未知模型在本地就拒掉，不去打上游", () => {
  assert.equal(assertHexideModel("hexide/gpt-image-2.5-flare"), "gpt-image-2.5-flare");
  assert.throws(() => assertHexideModel("hexide/gpt-image-9"), (error: unknown) => {
    assert.ok(error instanceof HexideImageError);
    assert.equal(error.statusCode, 400);
    return true;
  });
});

test("没托管 Key 时不列模型（空池目录项看起来能调，实际会 401）", () => {
  const images = new HexideImages({
    store: fakeStore(),
    secrets: fakeSecrets() as never,
    dataDir: mkdtempSync(join(tmpdir(), "hexide-")),
  });
  assert.deepEqual(images.models(), []);
  assert.equal(images.config().configured, false);
});

test("托管 Key 后列出全部生图模型，且都是 image kind", () => {
  const store = fakeStore();
  const images = new HexideImages({
    store,
    secrets: fakeSecrets() as never,
    dataDir: mkdtempSync(join(tmpdir(), "hexide-")),
  });
  const config = images.saveKey("sk-hex-309d7da80e51ddf9b4d4e5ea74620c3b2e158242");
  assert.equal(config.configured, true);
  assert.ok(config.keyMasked?.endsWith("8242"), "掩码只留末四位");

  const models = images.models();
  assert.equal(models.length, HEXIDE_IMAGE_MODELS.length);
  for (const model of models) {
    assert.equal(model.kind, "image");
    assert.equal(model.supportsImageGeneration, true);
    assert.deepEqual(model.outputModalities, ["image"]);
    assert.ok(model.id.startsWith("hexide/"));
  }
});

test("saveKey: 非法 Key 被拒，密钥以加密形态落库", () => {
  const store = fakeStore();
  const images = new HexideImages({
    store,
    secrets: fakeSecrets() as never,
    dataDir: mkdtempSync(join(tmpdir(), "hexide-")),
  });
  assert.throws(() => images.saveKey("not-a-hex-key"), (error: unknown) => {
    assert.ok(error instanceof HexideImageError);
    assert.equal(error.statusCode, 400);
    return true;
  });
  images.saveKey("sk-hex-309d7da80e51ddf9b4d4e5ea74620c3b2e158242");
  const raw = store.kvGet("secret:hexide_api_key");
  assert.ok(raw, "密钥要落到 kv 里");
  assert.ok(!raw.includes("sk-hex-"), "落库的是密文，不是明文");
});

test("generate: 上游返回 b64 时落盘，尺寸固定为上游唯一会给的 1536x1024", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hexide-"));
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  let sentBody: Record<string, unknown> | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const images = new HexideImages({
      store: fakeStore(),
      secrets: fakeSecrets() as never,
      dataDir,
    });
    images.saveKey("sk-hex-309d7da80e51ddf9b4d4e5ea74620c3b2e158242");
    const result = await images.generate({ model: "hexide/gpt-image-2.5-flare", prompt: "一只猫" });
    assert.equal(result.bytes, png.length);
    assert.equal(result.size, HEXIDE_IMAGE_SIZE);
    assert.equal(result.model, "gpt-image-2.5-flare");
    assert.ok(existsSync(result.path), "图片要真的落盘");
    assert.equal(readFileSync(result.path).length, png.length);
    // 请求体里发的是上游裸名，且不传上游会忽略的 size/quality。
    assert.equal(sentBody?.model, "gpt-image-2.5-flare");
    assert.equal(sentBody?.size, undefined);
    assert.equal(sentBody?.quality, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generate: 未托管 Key 与空提示词都在本地被拒", async () => {
  const images = new HexideImages({
    store: fakeStore(),
    secrets: fakeSecrets() as never,
    dataDir: mkdtempSync(join(tmpdir(), "hexide-")),
  });
  await assert.rejects(
    () => images.generate({ model: "hexide/gpt-image-2.5-flare", prompt: "猫" }),
    (error: unknown) => error instanceof HexideImageError && error.statusCode === 503,
  );
  images.saveKey("sk-hex-309d7da80e51ddf9b4d4e5ea74620c3b2e158242");
  await assert.rejects(
    () => images.generate({ model: "hexide/gpt-image-2.5-flare", prompt: "  " }),
    (error: unknown) => error instanceof HexideImageError && error.statusCode === 400,
  );
});

test("generate: 上游报错时把消息带出来（不吞错）", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "Rate limit exceeded (RPM)." } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  try {
    const images = new HexideImages({
      store: fakeStore(),
      secrets: fakeSecrets() as never,
      dataDir: mkdtempSync(join(tmpdir(), "hexide-")),
    });
    images.saveKey("sk-hex-309d7da80e51ddf9b4d4e5ea74620c3b2e158242");
    await assert.rejects(
      () => images.generate({ model: "hexide/gpt-image-2.5-flare", prompt: "猫" }),
      (error: unknown) => {
        assert.ok(error instanceof HexideImageError);
        assert.match(error.message, /Rate limit/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
