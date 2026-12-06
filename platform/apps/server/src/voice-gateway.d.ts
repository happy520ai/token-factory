import type { FastifyReply, FastifyRequest } from "fastify";
import type { PlatformService } from "./service.js";
/**
 * 直连语音提供商的网关入口。
 *
 * 只有当客户端请求的 model 属于某个已注册语音协议时才由这里处理；否则返回
 * `false`，让请求落回引擎转发（`/v1/audio/speech` 目前仍由 Magpie 兜底，
 * 保留旧行为，避免这次改动把别的模型一起吃掉）。
 */
interface MultipartForm {
    fields: Record<string, string>;
    files: Array<{
        field: string;
        filename: string;
        contentType: string;
        data: Buffer;
    }>;
}
/**
 * 解析 `multipart/form-data`（OpenAI Transcriptions 的形态：若干字段 + 一个文件）。
 *
 * 自己解析而不是引 `@fastify/multipart`：网关的 `*` 通配解析器已经把整个 body
 * 留成 Buffer 供引擎原样转发，插件会抢走流的消费权，让 `/gw/v1/audio/*` 的旧
 * 路径（例如 multipart 转发去 Magpie）拿不到原始字节。这里只在需要时解析。
 */
export declare function parseMultipart(body: Buffer, contentType: string): MultipartForm | null;
/**
 * 处理语音请求；返回 `false` 表示「不是语音模型，交回引擎转发」。
 *
 * 体解析两趟（先探 model 再正式处理）是刻意的：rawBody 是 Buffer，重复解析
 * 没有流消费问题，而这样能保证非语音模型完全走原来的路径。
 */
export declare function handleVoiceGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<boolean>;
export {};
