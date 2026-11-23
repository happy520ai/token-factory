import { spawn } from "node:child_process";
import WebSocket from "ws";
import { resolveVoiceModel, VoiceError, type VoicePool } from "./voice.js";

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

/** Rime 单次流式识别上限 120 秒，留 5 秒余量做连接与收尾。 */
const STT_TIMEOUT_MS = 125_000;
/** 100 ms 的 16 kHz / 16 bit / 单声道 = 3200 字节，与官方示例一致。 */
const STT_CHUNK_BYTES = 3200;

/**
 * 用 ffmpeg 把任意音频转成 Rime 要的无头 PCM16 / 16 kHz / 单声道。
 *
 * 走子进程而不是自己解码头部：客户端会传 mp3/m4a/ogg，纯 JS 无法可靠转码，
 * 而本机已有 ffmpeg（部署方案里也是标配）。
 */
export function toPcm16(audio: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const binary = process.env.FFMPEG_PATH ?? "ffmpeg";
    const child = spawn(binary, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      "-f",
      "s16le",
      "pipe:1",
    ]);
    const out: Buffer[] = [];
    const err: string[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk.toString("utf8")));
    child.on("error", (error) => reject(new VoiceError(`无法启动 ffmpeg：${error.message}`, 500)));
    child.on("close", (code) => {
      if (code === 0) return resolve(Buffer.concat(out));
      const detail = err.join("").trim().slice(0, 300);
      reject(new VoiceError(`音频转码失败（ffmpeg exit ${code}）${detail ? `：${detail}` : ""}`, 400));
    });
    child.stdin.end(audio);
  });
}

interface SttFrame {
  started?: { requestId?: string };
  hypothesis?: { text?: string; revision?: string };
  delta?: { text?: string };
  done?: { text?: string; language?: { tag?: string }; revision?: string };
  error?: { kind?: string; message?: string };
  cancelled?: Record<string, never>;
}

/**
 * 通过 WebSocket 把 PCM 流式送去 Rime 识别，返回最终文本。
 *
 * 用 `rime.v1.json` 子协议（文本帧），不上 protobuf：JSON 帧足够拿到
 * `done.text`，省掉一份 .proto 与生成代码。
 */
export function transcribePcm(
  pcm: Buffer,
  options: {
    baseUrl: string;
    apiKey: string;
    language: string;
    mode: string;
    contextTerms?: string[];
    timeoutMs?: number;
  },
): Promise<{ text: string; language: string }> {
  const timeoutMs = options.timeoutMs ?? STT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(options.baseUrl, {
      headers: { Authorization: `Bearer ${options.apiKey}` },
      protocol: "rime.v1.json",
    });
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* 已经断了 */
      }
      fn();
    };
    const timer = setTimeout(() => {
      try {
        socket.terminate();
      } catch {
        /* ignore */
      }
      finish(() => reject(new VoiceError("语音识别超时", 504)));
    }, timeoutMs);
    timer.unref?.();

    socket.on("open", () => {
      socket.send(
        JSON.stringify({
          start: {
            outputContract: "STREAMING_OUTPUT_CONTRACT_REVISED_HYPOTHESES",
            language: options.language,
            mode: options.mode,
            ...(options.contextTerms?.length ? { contextTerms: options.contextTerms } : {}),
          },
        }),
      );
      // 官方允许 start 之后立即发音频，不必等 started。
      for (let offset = 0; offset < pcm.length; offset += STT_CHUNK_BYTES) {
        const chunk = pcm.subarray(offset, offset + STT_CHUNK_BYTES);
        if (chunk.length % 2 !== 0) break;
        socket.send(JSON.stringify({ audio: chunk.toString("base64") }));
      }
      socket.send(JSON.stringify({ end: {} }));
    });

    socket.on("message", (data: Buffer | string) => {
      let frame: SttFrame;
      try {
        frame = JSON.parse(typeof data === "string" ? data : data.toString("utf8")) as SttFrame;
      } catch {
        return;
      }
      if (frame.error) {
        finish(() =>
          reject(new VoiceError(`Rime STT：${frame.error?.message ?? frame.error?.kind ?? "未知错误"}`, 502)),
        );
        return;
      }
      if (frame.done) {
        finish(() =>
          resolve({ text: frame.done?.text ?? "", language: frame.done?.language?.tag ?? options.language }),
        );
      }
    });

    socket.on("unexpected-response", (_request, response) => {
      finish(() => reject(new VoiceError(`Rime STT 握手失败 HTTP ${response.statusCode}`, 502)));
    });

    socket.on("error", (error) => {
      finish(() => reject(new VoiceError(`Rime STT 连接失败：${error.message}`, 502)));
    });
  });
}

/** 识别一段音频，失败时换下一把 key。 */
export async function transcribe(
  pool: VoicePool,
  providerId: string,
  options: TranscriptionOptions,
): Promise<TranscriptionResult> {
  const resolved = resolveVoiceModel(options.model);
  const protocol = resolved?.protocol;
  const sttBaseUrl = protocol?.sttBaseUrl;
  if (!protocol || !sttBaseUrl) {
    throw new VoiceError(`该模型不支持语音识别：${options.model}`, 400);
  }
  const language = (options.language ?? "en").toLowerCase();
  if (protocol.sttLanguages && !protocol.sttLanguages.includes(language)) {
    throw new VoiceError(`${protocol.label} 语音识别只支持 ${protocol.sttLanguages.join(" / ")}`, 400);
  }
  if (options.audio.length === 0) throw new VoiceError("音频为空", 400);

  const pcm = await toPcm16(options.audio);
  if (pcm.length === 0) throw new VoiceError("音频转码后为空，请检查文件是否损坏", 400);
  const seconds = pcm.length / 2 / 16000;

  const contextTerms = options.prompt
    ?.split(/[,，;；\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 20);

  const keys = pool.keys(providerId);
  if (keys.length === 0) throw new VoiceError("该提供商没有可用密钥，请先在控制台录入", 503);

  let lastMessage = "";
  for (const key of keys) {
    try {
      const result = await transcribePcm(pcm, {
        baseUrl: sttBaseUrl,
        apiKey: pool.decrypt(key),
        language,
        mode: options.mode === "verbatim" ? "TRANSCRIPTION_MODE_VERBATIM" : "TRANSCRIPTION_MODE_WRITTEN",
        contextTerms,
      });
      pool.note(key.id, true);
      return {
        text: result.text,
        language: result.language,
        model: options.model,
        keyId: key.id,
        keyMasked: key.masked,
        seconds,
      };
    } catch (error) {
      lastMessage = (error as Error).message;
      pool.note(key.id, false);
    }
  }
  throw new VoiceError(lastMessage || "没有可用密钥", 503);
}
