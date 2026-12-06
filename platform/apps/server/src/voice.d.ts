import { SecretBox, type Store, type VoiceKeyRecord } from "@coding-hub/core";
/**
 * 直连语音提供商。
 *
 * 为什么不复用两个引擎：Agent2API 的自定义提供商只有 chat_completions /
 * responses / anthropic 三种 LLM 协议（见其 `core/custom_providers.rs` 的
 * `PROTOCOLS`），根本没有音频端点；Magpie 的上游目录里虽有 tts 模型，但不在
 * `/v1/models` 里、请求直接 404。所以 Rime 只能由控制面自己托管：密钥加密
 * 落在本地 SQLite，网关把 OpenAI 音频协议翻译成 Rime 的协议后直打上游。
 *
 * 新增一家提供商 = 在 `VOICE_PROTOCOLS` 里加一条 spec + 实现它的翻译函数。
 */
/**
 * 展示用掩码：只保留首尾各 4 位。
 *
 * 分隔符用 ASCII `...` 而不是 `…`：这个掩码还会被放进 `x-voice-key` 响应头，
 * 非 ASCII 字符在 Node 的 header 校验里会直接抛 ERR_INVALID_CHAR。
 */
export declare function maskKey(value: string): string;
export declare class VoiceError extends Error {
    /** 上游 HTTP 状态码（有则透传给客户端，便于区分鉴权/参数/额度问题）。 */
    readonly status?: number | undefined;
    constructor(message: string, 
    /** 上游 HTTP 状态码（有则透传给客户端，便于区分鉴权/参数/额度问题）。 */
    status?: number | undefined);
}
export interface VoiceModelSpec {
    id: string;
    label: string;
    /** TTS 上游地址（Rime 每个模型系列一个域名；ElevenLabs 统一走 text-to-speech 入口）。 */
    ttsBaseUrl: string;
    /** 调上游时真正要传的模型名（ElevenLabs 是 `eleven_v3` 这类）；缺省时上游用 spec.id。 */
    upstreamId?: string;
    languages: string[];
    /** 上游单次文本上限（字符）。 */
    maxChars: number;
}
export interface VoiceProtocolSpec {
    id: string;
    label: string;
    /** 上游请求形态；缺省 "rime"（Bearer 鉴权、扁平 body）。 */
    kind?: "rime" | "elevenlabs";
    models: VoiceModelSpec[];
    /** STT 地址；没有则该协议不支持语音识别。 */
    sttBaseUrl?: string;
    /** STT 支持的语言（Rime 目前只有 en / es）。 */
    sttLanguages?: string[];
}
/**
 * 协议注册表。数据来自 2026-11-19 的实测与官方文档：
 * - TTS：`POST https://{coda|mist}.api.rime.ai/`，`Authorization: Bearer`，
 *   body `{text, speaker, lang, samplingRate, timeScaleFactor}`，`Accept` 决定格式；
 * - STT：`wss://stt.api.rime.ai/ws`，子协议 `rime.v1.json`，16 kHz 单声道 PCM16。
 *
 * ElevenLabs（2026-11-22 实测接入）：TTS `POST /v1/text-to-speech/{voice_id}`，
 * 鉴权走 `xi-api-key` 头，`model_id` 在 body、`output_format` 在 query（`mp3_44100_128`
 * 这类），语言自动检测不用传。free 套餐 10,000 字符/月，全模型可用。
 */
export declare const VOICE_PROTOCOLS: Record<string, VoiceProtocolSpec>;
/**
 * ElevenLabs 预置音色兜底：Sarah（premade，账号 /v1/voices 实测在列）。
 * 注意别用老教程里的 Rachel（21m00Tcm4TlvDq8ikWAM）——2026-11 实测它已被
 * 收进付费语音库，免费账号调用直接 402 空 body，且所有模型一样报错，极具迷惑性。
 */
export declare const ELEVENLABS_DEFAULT_VOICE = "EXAVITQu4vr4xnSDxMaL";
/**
 * OpenAI `response_format` → ElevenLabs 的 `output_format` query 值。
 * 上游只认 `mp3_*` / `pcm_*` / `ulaw_*`；wav/opus 没有对应通道，回落 MP3。
 */
export declare function elevenOutputFormat(format: string | undefined): string;
/** 把客户端传来的 model 名解析成协议 + 具体模型。 */
export declare function resolveVoiceModel(model: string | undefined): {
    protocol: VoiceProtocolSpec;
    model?: VoiceModelSpec;
} | null;
/** OpenAI `response_format` → Rime `Accept`。Rime 不支持的格式回落到 MP3。 */
export declare function acceptForFormat(format: string | undefined): string;
/** Rime 响应的 content-type 归一成 OpenAI 客户端认识的格式名。 */
export declare function formatFromContentType(contentType: string | null): string;
/**
 * 密钥池。排序与落库都在 Store 里，这里只负责解密与把结果记回去。
 *
 * 每次调用都加 `uses`（无论成败），所以持续失败的 key 会沉底而不是被反复
 * 重试；不需要内存里的熔断器，重启后行为一致。
 */
export declare class VoicePool {
    private readonly store;
    private readonly secrets;
    constructor(store: Store, secrets: SecretBox);
    /** 可用密钥，用得最少的在前。 */
    keys(providerId: string): VoiceKeyRecord[];
    decrypt(key: VoiceKeyRecord): string;
    note(keyId: string, ok: boolean): void;
}
export interface SpeechOptions {
    model: string;
    input: string;
    voice?: string;
    language?: string;
    /** OpenAI 的 speed，1.0 为原速，映射到 Rime 的 timeScaleFactor。 */
    speed?: number;
    format?: string;
    samplingRate?: number;
}
export interface SpeechResult {
    audio: Buffer;
    contentType: string;
    format: string;
    model: string;
    keyId: string;
    keyMasked: string;
}
/** 预构造的上游请求；密钥在轮换循环里按把注入，避免每把 key 重复序列化 body。 */
interface PreparedSpeechRequest {
    url: string;
    headers: Record<string, string>;
    body: string;
}
export declare function elevenlabsSpeechRequest(spec: VoiceModelSpec, options: SpeechOptions): PreparedSpeechRequest;
/**
 * 合成一段语音。
 *
 * OpenAI Speech 的 `voice` 在 Rime 里是 `speaker`（speaker 名与 `lang` 必须
 * 语言一致，没给 lang 按上游默认 en 走）；在 ElevenLabs 里是 URL 路径上的
 * `voice_id`，语言由多语种模型自动检测，不用传。
 */
export declare function synthesize(pool: VoicePool, providerId: string, options: SpeechOptions): Promise<SpeechResult>;
/** 用一把明文密钥做最小合成自测，供控制台「测试」按钮使用。 */
export declare function testVoiceKey(pool: VoicePool, providerId: string, plaintextKey: string, model: string): Promise<{
    ok: boolean;
    error?: string;
    format?: string;
    bytes?: number;
}>;
export interface VoiceCatalog {
    models: number;
    voices: number;
    languages: string[];
}
/**
 * 公开语音目录（`https://users.rime.ai/data/voices/all-v2.json`）的当日缓存，
 * 只用于控制台展示音色规模，失败不影响主流程。
 */
export declare function rimeVoiceCatalog(force?: boolean): Promise<VoiceCatalog | null>;
export {};
