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
export function maskKey(value: string): string {
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

export class VoiceError extends Error {
  constructor(
    message: string,
    /** 上游 HTTP 状态码（有则透传给客户端，便于区分鉴权/参数/额度问题）。 */
    readonly status?: number,
  ) {
    super(message);
    this.name = "VoiceError";
  }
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
export const VOICE_PROTOCOLS: Record<string, VoiceProtocolSpec> = {
  rime: {
    id: "rime",
    label: "Rime",
    sttBaseUrl: "wss://stt.api.rime.ai/ws",
    sttLanguages: ["en", "es"],
    models: [
      {
        id: "rime/coda",
        label: "Rime Coda",
        ttsBaseUrl: "https://coda.api.rime.ai/",
        languages: ["en", "es", "fr", "pt", "de", "ja", "ar", "hi", "it", "nl"],
        maxChars: 1000,
      },
      {
        id: "rime/mistv3",
        label: "Rime Mist v3",
        ttsBaseUrl: "https://mist.api.rime.ai/",
        languages: ["en", "fr", "de", "es"],
        maxChars: 1000,
      },
    ],
  },
  elevenlabs: {
    id: "elevenlabs",
    label: "ElevenLabs",
    kind: "elevenlabs",
    models: [
      {
        id: "elevenlabs/v3",
        label: "ElevenLabs v3",
        ttsBaseUrl: "https://api.elevenlabs.io/v1/text-to-speech/",
        upstreamId: "eleven_v3",
        languages: [
          "en", "zh", "ja", "ko", "es", "fr", "de", "it", "pt", "ru", "ar", "hi", "tr",
          "pl", "nl", "sv", "vi", "th", "id", "uk", "cs", "el", "he", "fa", "ms", "da",
          "fi", "no", "ro", "hu", "bg", "hr", "sk", "fil",
        ],
        maxChars: 2500,
      },
      {
        id: "elevenlabs/flash-v2.5",
        label: "ElevenLabs Flash v2.5",
        ttsBaseUrl: "https://api.elevenlabs.io/v1/text-to-speech/",
        upstreamId: "eleven_flash_v2_5",
        languages: [
          "en", "zh", "ja", "ko", "es", "fr", "de", "it", "pt", "nl", "pl", "ru", "ar",
          "tr", "sv", "bg", "ro", "cs", "el", "fi", "hr", "ms", "sk", "da", "ta", "uk",
          "fil", "hu", "no", "vi",
        ],
        maxChars: 5000,
      },
      {
        id: "elevenlabs/multilingual-v2",
        label: "ElevenLabs Multilingual v2",
        ttsBaseUrl: "https://api.elevenlabs.io/v1/text-to-speech/",
        upstreamId: "eleven_multilingual_v2",
        languages: [
          "en", "zh", "ja", "ko", "es", "fr", "de", "it", "pt", "nl", "pl", "ru", "ar",
          "tr", "sv", "bg", "ro", "cs", "el", "fi", "hr", "ms", "sk", "da", "ta", "uk",
          "fil", "hu", "no", "vi",
        ],
        maxChars: 5000,
      },
    ],
  },
};

/**
 * ElevenLabs 预置音色兜底：Sarah（premade，账号 /v1/voices 实测在列）。
 * 注意别用老教程里的 Rachel（21m00Tcm4TlvDq8ikWAM）——2026-11 实测它已被
 * 收进付费语音库，免费账号调用直接 402 空 body，且所有模型一样报错，极具迷惑性。
 */
export const ELEVENLABS_DEFAULT_VOICE = "EXAVITQu4vr4xnSDxMaL";

/**
 * OpenAI `response_format` → ElevenLabs 的 `output_format` query 值。
 * 上游只认 `mp3_*` / `pcm_*` / `ulaw_*`；wav/opus 没有对应通道，回落 MP3。
 */
export function elevenOutputFormat(format: string | undefined): string {
  switch (format) {
    case "pcm":
      return "pcm_24000";
    case "mp3":
    case "pcmp3":
    case "wav":
    case "opus":
    default:
      return "mp3_44100_128";
  }
}

/** 把客户端传来的 model 名解析成协议 + 具体模型。 */
export function resolveVoiceModel(model: string | undefined): {
  protocol: VoiceProtocolSpec;
  model?: VoiceModelSpec;
} | null {
  if (!model) return null;
  const protocolId = model.split("/")[0] ?? "";
  const protocol = VOICE_PROTOCOLS[protocolId];
  if (!protocol) return null;
  const spec = protocol.models.find((item) => item.id === model);
  return { protocol, model: spec };
}

/** OpenAI `response_format` → Rime `Accept`。Rime 不支持的格式回落到 MP3。 */
export function acceptForFormat(format: string | undefined): string {
  switch (format) {
    case "wav":
      return "audio/wav";
    case "opus":
      return "audio/webm;codecs=opus";
    case "pcm":
      return "audio/L16";
    case "mp3":
    case "pcmp3":
      return "audio/mpeg";
    default:
      // aac / flac 上游没有对应通道，回落到最稳的 MP3，避免 400。
      return "audio/mpeg";
  }
}

/** Rime 响应的 content-type 归一成 OpenAI 客户端认识的格式名。 */
export function formatFromContentType(contentType: string | null): string {
  const value = (contentType ?? "").toLowerCase();
  if (value.includes("wav")) return "wav";
  if (value.includes("mpeg") || value.includes("mp3")) return "mp3";
  if (value.includes("webm") || value.includes("ogg")) return "opus";
  if (value.includes("l16") || value.includes("pcm")) return "pcm";
  return "mp3";
}

/**
 * 密钥池。排序与落库都在 Store 里，这里只负责解密与把结果记回去。
 *
 * 每次调用都加 `uses`（无论成败），所以持续失败的 key 会沉底而不是被反复
 * 重试；不需要内存里的熔断器，重启后行为一致。
 */
export class VoicePool {
  constructor(
    private readonly store: Store,
    private readonly secrets: SecretBox,
  ) {}

  /** 可用密钥，用得最少的在前。 */
  keys(providerId: string): VoiceKeyRecord[] {
    return this.store
      .listVoiceKeys(providerId)
      .filter((key) => key.enabled)
      .sort((left, right) => left.uses - right.uses || (left.lastUsedAt ?? 0) - (right.lastUsedAt ?? 0));
  }

  decrypt(key: VoiceKeyRecord): string {
    return this.secrets.decrypt(key.envelope);
  }

  note(keyId: string, ok: boolean): void {
    this.store.noteVoiceKeyUse(keyId, ok);
  }
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** 上游返回 401/403/429/5xx 时才值得换一把 key 重试；参数错误重试也一样。 */
function worthFailover(status: number | undefined): boolean {
  if (status == null) return true;
  return status === 401 || status === 403 || status === 429 || status >= 500;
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

function rimeSpeechRequest(spec: VoiceModelSpec, options: SpeechOptions, accept: string): PreparedSpeechRequest {
  const body: Record<string, unknown> = {
    text: options.input,
    samplingRate: options.samplingRate ?? 24000,
  };
  if (options.voice) body.speaker = options.voice;
  if (options.language) body.lang = options.language;
  if (typeof options.speed === "number" && Number.isFinite(options.speed) && options.speed !== 1) {
    body.timeScaleFactor = clamp(options.speed, 0.4, 2.5);
  }
  return {
    url: spec.ttsBaseUrl,
    headers: { "content-type": "application/json", accept },
    body: JSON.stringify(body),
  };
}

export function elevenlabsSpeechRequest(spec: VoiceModelSpec, options: SpeechOptions): PreparedSpeechRequest {
  // `voice` 就是预置音色的 voice_id；没传用 Rachel 兜底（多语种模型会自动切语言）。
  const voiceId = options.voice?.trim() || ELEVENLABS_DEFAULT_VOICE;
  const params = new URLSearchParams({ output_format: elevenOutputFormat(options.format) });
  const body: Record<string, unknown> = { text: options.input, model_id: spec.upstreamId ?? spec.id };
  if (typeof options.speed === "number" && Number.isFinite(options.speed) && options.speed !== 1) {
    // ElevenLabs voice_settings.speed 只认 0.7–1.2，超出会被 422。
    body.voice_settings = { speed: clamp(options.speed, 0.7, 1.2) };
  }
  return {
    url: `${spec.ttsBaseUrl}${encodeURIComponent(voiceId)}?${params.toString()}`,
    headers: { "content-type": "application/json", accept: "audio/mpeg" },
    body: JSON.stringify(body),
  };
}

/**
 * 合成一段语音。
 *
 * OpenAI Speech 的 `voice` 在 Rime 里是 `speaker`（speaker 名与 `lang` 必须
 * 语言一致，没给 lang 按上游默认 en 走）；在 ElevenLabs 里是 URL 路径上的
 * `voice_id`，语言由多语种模型自动检测，不用传。
 */
export async function synthesize(
  pool: VoicePool,
  providerId: string,
  options: SpeechOptions,
): Promise<SpeechResult> {
  const resolved = resolveVoiceModel(options.model);
  if (!resolved || !resolved.model) {
    throw new VoiceError(`未知语音模型：${options.model}`, 400);
  }
  const protocol = resolved.protocol;
  const spec = resolved.model;
  const text = (options.input ?? "").trim();
  if (!text) throw new VoiceError("input 不能为空", 400);
  if (text.length > spec.maxChars) {
    throw new VoiceError(`文本 ${text.length} 字，超过 ${spec.label} 单次上限 ${spec.maxChars} 字`, 400);
  }

  const kind = protocol.kind ?? "rime";
  // 上游 body 用 trim 过的文本（与重构前行为一致）。
  const normalized: SpeechOptions = { ...options, input: text };
  const prepared =
    kind === "elevenlabs"
      ? elevenlabsSpeechRequest(spec, normalized)
      : rimeSpeechRequest(spec, normalized, acceptForFormat(options.format));

  const keys = pool.keys(providerId);
  if (keys.length === 0) throw new VoiceError("该提供商没有可用密钥，请先在控制台录入", 503);

  let lastMessage = "";
  let lastStatus: number | undefined;
  for (const key of keys) {
    let failover = false;
    try {
      const response = await fetch(prepared.url, {
        method: "POST",
        headers:
          kind === "elevenlabs"
            ? { ...prepared.headers, "xi-api-key": pool.decrypt(key) }
            : { ...prepared.headers, Authorization: `Bearer ${pool.decrypt(key)}` },
        body: prepared.body,
        signal: AbortSignal.timeout(60_000),
      });
      if (response.ok) {
        const audio = Buffer.from(await response.arrayBuffer());
        pool.note(key.id, true);
        return {
          audio,
          contentType: response.headers.get("content-type") ?? "application/octet-stream",
          format: formatFromContentType(response.headers.get("content-type")),
          model: spec.id,
          keyId: key.id,
          keyMasked: key.masked,
        };
      }
      const detail = (await response.text()).slice(0, 300);
      lastMessage = `${protocol.label} TTS HTTP ${response.status}: ${detail}`;
      lastStatus = response.status;
      pool.note(key.id, false);
      failover = worthFailover(response.status);
    } catch (error) {
      lastMessage = (error as Error).message;
      lastStatus = undefined;
      pool.note(key.id, false);
      failover = true;
    }
    if (!failover) break;
  }
  throw new VoiceError(lastMessage || "没有可用密钥", lastStatus ?? 503);
}


/** 用一把明文密钥做最小合成自测，供控制台「测试」按钮使用。 */
export async function testVoiceKey(
  pool: VoicePool,
  providerId: string,
  plaintextKey: string,
  model: string,
): Promise<{ ok: boolean; error?: string; format?: string; bytes?: number }> {
  const resolved = resolveVoiceModel(model);
  if (!resolved || !resolved.model) return { ok: false, error: `未知语音模型：${model}` };
  const protocol = resolved.protocol;
  const spec = resolved.model;
  const prepared =
    protocol.kind === "elevenlabs"
      ? elevenlabsSpeechRequest(spec, { model, input: "ok" })
      : rimeSpeechRequest(spec, { model, input: "ok" }, "audio/mpeg");
  try {
    const response = await fetch(prepared.url, {
      method: "POST",
      headers:
        protocol.kind === "elevenlabs"
          ? { ...prepared.headers, "xi-api-key": plaintextKey }
          : { ...prepared.headers, Authorization: `Bearer ${plaintextKey}` },
      body: prepared.body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}` };
    }
    const audio = Buffer.from(await response.arrayBuffer());
    return { ok: true, format: formatFromContentType(response.headers.get("content-type")), bytes: audio.length };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

export interface VoiceCatalog {
  models: number;
  voices: number;
  languages: string[];
}

let catalogCache: { at: number; value: VoiceCatalog } | null = null;

/**
 * 公开语音目录（`https://users.rime.ai/data/voices/all-v2.json`）的当日缓存，
 * 只用于控制台展示音色规模，失败不影响主流程。
 */
export async function rimeVoiceCatalog(force = false): Promise<VoiceCatalog | null> {
  if (!force && catalogCache && Date.now() - catalogCache.at < 24 * 60 * 60 * 1000) {
    return catalogCache.value;
  }
  try {
    const response = await fetch("https://users.rime.ai/data/voices/all-v2.json", {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as Record<string, Record<string, string[]>>;
    const models = Object.keys(data).length;
    const voices = Object.values(data).reduce(
      (total, languages) => total + Object.values(languages).reduce((sum, list) => sum + list.length, 0),
      0,
    );
    const languages = [...new Set(Object.values(data).flatMap((item) => Object.keys(item)))].sort();
    const value = { models, voices, languages };
    catalogCache = { at: Date.now(), value };
    return value;
  } catch {
    return catalogCache?.value ?? null;
  }
}
