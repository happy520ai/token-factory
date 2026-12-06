import { type VoicePool } from "./voice.js";
/**
 * 直连语音的识别（STT）半边。
 *
 * 上游（Rime）只提供 WebSocket / gRPC，没有 HTTP 端点，而客户端（工作流）期望
 * OpenAI 的 `POST /v1/audio/transcriptions`。所以这里做一层桥：收下整段音频 →
 * ffmpeg 转码 → WebSocket 流式识别 → 汇总最终文本。客户端完全不需要知道
 * WebSocket 的存在，也不用自己准备 PCM。
 */
export interface TranscriptionOptions {
    model: string;
    /** 任意 ffmpeg 能解码的音频容器（wav/mp3/m4a/ogg…）。 */
    audio: Buffer;
    language?: string;
    mode?: "written" | "verbatim";
    /** 传给上游的上下文词（人名/产品名），提高识别准确率。 */
    prompt?: string;
}
export interface TranscriptionResult {
    text: string;
    language: string;
    model: string;
    keyId: string;
    keyMasked: string;
    /** 实际送去识别的 PCM 时长（秒），用于用量核对。 */
    seconds: number;
}
/**
 * 用 ffmpeg 把任意音频转成 Rime 要的无头 PCM16 / 16 kHz / 单声道。
 *
 * 走子进程而不是自己解码头部：客户端会传 mp3/m4a/ogg，纯 JS 无法可靠转码，
 * 而本机已有 ffmpeg（部署方案里也是标配）。
 */
export declare function toPcm16(audio: Buffer): Promise<Buffer>;
/**
 * 通过 WebSocket 把 PCM 流式送去 Rime 识别，返回最终文本。
 *
 * 用 `rime.v1.json` 子协议（文本帧），不上 protobuf：JSON 帧足够拿到
 * `done.text`，省掉一份 .proto 与生成代码。
 */
export declare function transcribePcm(pcm: Buffer, options: {
    baseUrl: string;
    apiKey: string;
    language: string;
    mode: string;
    contextTerms?: string[];
    timeoutMs?: number;
}): Promise<{
    text: string;
    language: string;
}>;
/** 识别一段音频，失败时换下一把 key。 */
export declare function transcribe(pool: VoicePool, providerId: string, options: TranscriptionOptions): Promise<TranscriptionResult>;
