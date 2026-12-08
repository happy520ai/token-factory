import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 生图入口：把网关的图片端点包成「一次调用 → 一张落盘的图」。
 *
 * 为什么服务端再转一手，而不是让前端直连网关：
 *   - 网关的 `/gw/*` 走的是**网关 Key**（`authenticateGateway`），浏览器前端
 *     不该拿这个凭据；控制台的 `/api/*` 走 admin 鉴权，前端本来就有。
 *   - 落盘是平台的职责：图片属于「产物」，应该跟日志、数据目录放在一起，
 *     而不是散在浏览器下载目录。
 *
 * 路径与协议都按 OpenAI 的 `POST /v1/images/generations`：
 *   body `{ model, prompt, size?, n?, response_format? }`
 *   响应 `{ data: [{ b64_json } | { url }], ... }`
 *
 * 已知的上游边界（实测 2026-11-23）：
 *   - `n` 只能 1（上游报「单次仅支持 n=1」）；
 *   - `quality:"high"` 不支持；
 *   - `response_format:"url"` 给的是引擎本地地址，**生成后要立刻取**，稍后即 404，
 *     所以这里一律用 b64 形态自己落盘，不依赖那个短命 URL。
 */

/** 一次生图请求的输入。 */
export interface ImageGenInput {
  model: string;
  prompt: string;
  size?: string;
  /** 上游目前只支持 1，传别的值直接报错而不是静默截断。 */
  n?: number;
}

export interface ImageGenResult {
  /** 落盘后的绝对路径。 */
  path: string;
  /** 控制台用的文件名（配合 `/api/image/files/:name` 取图）。 */
  fileName: string;
  /** 图片字节数。 */
  bytes: number;
  /** 上游回传的尺寸（形如 1024x1024）。 */
  size?: string;
  /** 上游回传的模型名。 */
  model?: string;
}

export class ImageGenError extends Error {
  constructor(
    message: string,
    readonly statusCode = 502,
  ) {
    super(message);
    this.name = "ImageGenError";
  }
}

/** 支持的尺寸白名单：上游实测 1024x1024 / 2048x2048 可用，其余先挡在本地。 */
const ALLOWED_SIZES = new Set(["1024x1024", "2048x2048"]);

export function normaliseSize(size: string | undefined): string {
  const value = size?.trim();
  if (!value) return "1024x1024";
  if (!ALLOWED_SIZES.has(value)) {
    throw new ImageGenError(
      `暂不支持尺寸 ${value}（可用：${[...ALLOWED_SIZES].join("、")}）`,
      400,
    );
  }
  return value;
}

/** 时间戳 + 随机后缀，避免同名覆盖（同名会让浏览器缓存旧图）。 */
export function buildFileName(model: string, ext = "png"): string {
  const safeModel = model.replace(/[^a-zA-Z0-9._-]/g, "-").slice(-40) || "image";
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
  const rand = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${safeModel}-${rand}.${ext}`;
}

interface ImagesResponse {
  data?: Array<{ b64_json?: string; url?: string }>;
  size?: string;
  model?: string;
  error?: { message?: string };
}

/**
 * 调网关生图并落盘。
 *
 * `gatewayBase` 指向本机的 `/gw` 前缀（`http://127.0.0.1:8480/gw`），
 * `gatewayKey` 是网关 Key（`cp_...`）。直接打引擎会被路由/鉴权两层挡住，
 * 所以统一走网关——那条路径已经端到端验证过能出图。
 */
export async function generateImage(options: {
  gatewayBase: string;
  gatewayKey: string;
  dataDir: string;
  input: ImageGenInput;
  timeoutMs?: number;
}): Promise<ImageGenResult> {
  const { gatewayBase, gatewayKey, dataDir, input } = options;
  const prompt = input.prompt?.trim();
  if (!prompt) throw new ImageGenError("提示词不能为空", 400);
  const size = normaliseSize(input.size);
  const n = input.n ?? 1;
  if (n !== 1) throw new ImageGenError("上游单次只支持生成 1 张图（n=1）", 400);

  const url = `${gatewayBase.replace(/\/$/, "")}/v1/images/generations`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 180_000);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${gatewayKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: input.model, prompt, size, n }),
      signal: controller.signal,
    });
  } catch (error) {
    const reason = (error as Error).name === "AbortError" ? "生图超时" : (error as Error).message;
    throw new ImageGenError(`生图请求失败：${reason}`);
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let payload: ImagesResponse;
  try {
    payload = JSON.parse(text) as ImagesResponse;
  } catch {
    throw new ImageGenError(`生图响应不是 JSON（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    throw new ImageGenError(
      payload.error?.message?.trim() || `生图失败（HTTP ${response.status}）`,
      response.status === 400 ? 400 : 502,
    );
  }

  const first = payload.data?.[0];
  if (!first) throw new ImageGenError("生图响应里没有图片数据");
  if (!first.b64_json) {
    // 理论上不会走到：请求里没有要求 url 形态，上游默认给 b64。
    throw new ImageGenError("生图响应缺少 b64_json（上游返回了 url 形态，无法落盘）");
  }

  const buffer = Buffer.from(first.b64_json, "base64");
  if (!buffer.length) throw new ImageGenError("生图结果解码后为空");

  const imagesDir = join(dataDir, "images");
  mkdirSync(imagesDir, { recursive: true });
  const fileName = buildFileName(input.model);
  const target = join(imagesDir, fileName);
  writeFileSync(target, buffer);
  return {
    path: target,
    fileName,
    bytes: buffer.length,
    size: payload.size,
    model: payload.model,
  };
}
