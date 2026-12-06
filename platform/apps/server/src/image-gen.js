import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export class ImageGenError extends Error {
    statusCode;
    constructor(message, statusCode = 502) {
        super(message);
        this.statusCode = statusCode;
        this.name = "ImageGenError";
    }
}
/** 支持的尺寸白名单：上游实测 1024x1024 / 2048x2048 可用，其余先挡在本地。 */
const ALLOWED_SIZES = new Set(["1024x1024", "2048x2048"]);
export function normaliseSize(size) {
    const value = size?.trim();
    if (!value)
        return "1024x1024";
    if (!ALLOWED_SIZES.has(value)) {
        throw new ImageGenError(`暂不支持尺寸 ${value}（可用：${[...ALLOWED_SIZES].join("、")}）`, 400);
    }
    return value;
}
/** 时间戳 + 随机后缀，避免同名覆盖（同名会让浏览器缓存旧图）。 */
export function buildFileName(model, ext = "png") {
    const safeModel = model.replace(/[^a-zA-Z0-9._-]/g, "-").slice(-40) || "image";
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
    const rand = Math.random().toString(36).slice(2, 8);
    return `${stamp}-${safeModel}-${rand}.${ext}`;
}
/**
 * 调网关生图并落盘。
 *
 * `gatewayBase` 指向本机的 `/gw` 前缀（`http://127.0.0.1:8480/gw`），
 * `gatewayKey` 是网关 Key（`cp_...`）。直接打引擎会被路由/鉴权两层挡住，
 * 所以统一走网关——那条路径已经端到端验证过能出图。
 */
export async function generateImage(options) {
    const { gatewayBase, gatewayKey, dataDir, input } = options;
    const prompt = input.prompt?.trim();
    if (!prompt)
        throw new ImageGenError("提示词不能为空", 400);
    const size = normaliseSize(input.size);
    const n = input.n ?? 1;
    if (n !== 1)
        throw new ImageGenError("上游单次只支持生成 1 张图（n=1）", 400);
    const url = `${gatewayBase.replace(/\/$/, "")}/v1/images/generations`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 180_000);
    let response;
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
    }
    catch (error) {
        const reason = error.name === "AbortError" ? "生图超时" : error.message;
        throw new ImageGenError(`生图请求失败：${reason}`);
    }
    finally {
        clearTimeout(timer);
    }
    const text = await response.text();
    let payload;
    try {
        payload = JSON.parse(text);
    }
    catch {
        throw new ImageGenError(`生图响应不是 JSON（HTTP ${response.status}）`);
    }
    if (!response.ok) {
        throw new ImageGenError(payload.error?.message?.trim() || `生图失败（HTTP ${response.status}）`, response.status === 400 ? 400 : 502);
    }
    const first = payload.data?.[0];
    if (!first)
        throw new ImageGenError("生图响应里没有图片数据");
    if (!first.b64_json) {
        // 理论上不会走到：请求里没有要求 url 形态，上游默认给 b64。
        throw new ImageGenError("生图响应缺少 b64_json（上游返回了 url 形态，无法落盘）");
    }
    const buffer = Buffer.from(first.b64_json, "base64");
    if (!buffer.length)
        throw new ImageGenError("生图结果解码后为空");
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
//# sourceMappingURL=image-gen.js.map