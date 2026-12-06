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
 * 已知的上游边界（实测 2026-11-23，池内三个商汤账号）：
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
export declare class ImageGenError extends Error {
    readonly statusCode: number;
    constructor(message: string, statusCode?: number);
}
export declare function normaliseSize(size: string | undefined): string;
/** 时间戳 + 随机后缀，避免同名覆盖（同名会让浏览器缓存旧图）。 */
export declare function buildFileName(model: string, ext?: string): string;
/**
 * 调网关生图并落盘。
 *
 * `gatewayBase` 指向本机的 `/gw` 前缀（`http://127.0.0.1:8480/gw`），
 * `gatewayKey` 是网关 Key（`cp_...`）。直接打引擎会被路由/鉴权两层挡住，
 * 所以统一走网关——那条路径已经端到端验证过能出图。
 */
export declare function generateImage(options: {
    gatewayBase: string;
    gatewayKey: string;
    dataDir: string;
    input: ImageGenInput;
    timeoutMs?: number;
}): Promise<ImageGenResult>;
