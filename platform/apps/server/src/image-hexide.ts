import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SecretBox } from "@coding-hub/core";
import type { EngineModel } from "@coding-hub/engines";
import type { ImageGenResult } from "./image-gen.js";

/**
 * Hexide 网关的生图通路。
 *
 * 为什么单独一条而不是复用网关 `/gw/v1/images/generations`：
 *   - 网关只认引擎目录里的模型，Hexide 是**直连外部站点**，不是引擎账号池；
 *   - ZCode 客户端的 `api.type` 只有三种对话协议，没有 image-generation，
 *     自定义供应商挂不了生图模型，所以生图只能从平台自己的入口走。
 *
 * 上游实测边界（2026-12-04，gateway.hexide.fun）：
 *   - 只认 `POST /v1/images/generations`；对话端点会回 `unsupported_endpoint`。
 *   - **size / quality / n 全部被忽略**：传 1024x1024、1536x1024、2048x2048、
 *     不传，以及 n=2、quality=high，返回的都是同一张 1536x1024 的 PNG。
 *     所以这里把尺寸固定成上游唯一会给的 1536x1024，别再假装能选。
 *   - 返回形态是 `data[0].b64_json`（没有 url）。
 *   - 单次耗时约 12–14 秒。
 */

const API_BASE = "https://gateway.hexide.fun/v1";
const KEY_SLOT = "secret:hexide_api_key";
/** 上游唯一会返回的尺寸；请求里传别的也一样，所以直接固定。 */
export const HEXIDE_IMAGE_SIZE = "1536x1024";
/** 上游把所有 size 都当 1536x1024，所以本地只认这一个值。 */
export const HEXIDE_IMAGE_SIZES = [HEXIDE_IMAGE_SIZE];
const DEFAULT_TIMEOUT_MS = 180_000;

/** 上游的生图模型（2026-12-04 GET /v1/models 实测，五个全部出图成功）。 */
export const HEXIDE_IMAGE_MODELS: Array<{ id: string; label: string }> = [
  { id: "gpt-image-2.6-flare", label: "Hexide · gpt-image-2.6-flare" },
  { id: "gpt-image-2.6-sunburst", label: "Hexide · gpt-image-2.6-sunburst" },
  { id: "gpt-image-2.5-flare", label: "Hexide · gpt-image-2.5-flare" },
  { id: "gpt-image-2.5-sunburst", label: "Hexide · gpt-image-2.5-sunburst" },
  { id: "gpt-image-2", label: "Hexide · gpt-image-2" },
];

export class HexideImageError extends Error {
  constructor(
    message: string,
    readonly statusCode = 502,
  ) {
    super(message);
    this.name = "HexideImageError";
  }
}

export function isHexideImageModel(model: unknown): model is string {
  return typeof model === "string" && model.startsWith("hexide/");
}

/** `hexide/gpt-image-2.5-flare` → `gpt-image-2.5-flare`。 */
export function hexideUpstreamModel(model: string): string {
  return model.slice("hexide/".length).trim();
}

interface HexideStore {
  kvGet(key: string): string | null;
  kvSet(key: string, value: string): void;
}

/** 上游只认这五个模型，别让它给别的名字发请求。 */
export function assertHexideModel(model: string): string {
  const upstream = hexideUpstreamModel(model);
  if (!HEXIDE_IMAGE_MODELS.some((item) => item.id === upstream)) {
    throw new HexideImageError(
      `未知 Hexide 生图模型：${model}（可用：${HEXIDE_IMAGE_MODELS.map((item) => `hexide/${item.id}`).join("、")}）`,
      400,
    );
  }
  return upstream;
}

export class HexideImages {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: {
    store: HexideStore;
    secrets: Pick<SecretBox, "encrypt" | "decrypt">;
    dataDir: string;
    fetchImpl?: typeof fetch;
  }) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  config(): { configured: boolean; keyMasked: string | null } {
    const stored = this.options.store.kvGet(KEY_SLOT);
    if (!stored) return { configured: false, keyMasked: null };
    const key = this.options.secrets.decrypt(stored);
    return { configured: true, keyMasked: `••••${key.slice(-4)}` };
  }

  saveKey(input: unknown): { configured: boolean; keyMasked: string | null } {
    const key = typeof input === "string" ? input.trim() : "";
    if (!/^sk-hex-[A-Za-z0-9]{16,128}$/.test(key)) {
      throw new HexideImageError("请提供有效的 Hexide API Key（形如 sk-hex-…）", 400);
    }
    this.options.store.kvSet(KEY_SLOT, this.options.secrets.encrypt(key));
    return this.config();
  }

  /** 没托管密钥时不列模型：空池的目录项看起来能调，实际会 401。 */
  models(): EngineModel[] {
    if (!this.config().configured) return [];
    return HEXIDE_IMAGE_MODELS.map((model) => ({
      id: `hexide/${model.id}`,
      name: model.label,
      ownedBy: "hexide",
      kind: "image",
      inputModalities: ["text"],
      outputModalities: ["image"],
      supportsImageGeneration: true,
    }));
  }

  async generate(input: {
    model: string;
    prompt: string;
    timeoutMs?: number;
  }): Promise<ImageGenResult> {
    const prompt = input.prompt?.trim();
    if (!prompt) throw new HexideImageError("提示词不能为空", 400);
    const upstream = assertHexideModel(input.model);
    const stored = this.options.store.kvGet(KEY_SLOT);
    if (!stored) throw new HexideImageError("请先托管 Hexide API Key", 503);
    const key = this.options.secrets.decrypt(stored);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.fetchImpl(`${API_BASE}/images/generations`, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        // size/quality/n 上游都会忽略，这里只给上游认得的字段。
        body: JSON.stringify({ model: upstream, prompt, n: 1 }),
        signal: controller.signal,
      });
    } catch (error) {
      const reason = (error as Error).name === "AbortError" ? "生图超时" : (error as Error).message;
      throw new HexideImageError(`Hexide 生图请求失败：${reason}`);
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let payload: { data?: Array<{ b64_json?: string }>; model?: string; error?: { message?: string } };
    try {
      payload = JSON.parse(text) as typeof payload;
    } catch {
      throw new HexideImageError(`Hexide 生图响应不是 JSON（HTTP ${response.status}）`);
    }
    if (!response.ok) {
      throw new HexideImageError(
        payload.error?.message?.trim() || `Hexide 生图失败（HTTP ${response.status}）`,
        response.status === 400 ? 400 : 502,
      );
    }

    const first = payload.data?.[0];
    if (!first?.b64_json) throw new HexideImageError("Hexide 生图响应里没有图片数据");
    const buffer = Buffer.from(first.b64_json, "base64");
    if (!buffer.length) throw new HexideImageError("Hexide 生图结果解码后为空");

    const imagesDir = join(this.options.dataDir, "images");
    mkdirSync(imagesDir, { recursive: true });
    const fileName = `hexide-${upstream}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`;
    const path = join(imagesDir, fileName);
    writeFileSync(path, buffer);
    return {
      path,
      fileName,
      bytes: buffer.length,
      size: HEXIDE_IMAGE_SIZE,
      model: upstream,
    };
  }
}
