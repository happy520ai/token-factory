import type { FastifyReply, FastifyRequest } from "fastify";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import type { PlatformService } from "./service.js";
import { resolveVoiceModel, synthesize, VoiceError } from "./voice.js";
import { transcribe } from "./voice-stt.js";

/**
 * 直连语音提供商的网关入口。
 *
 * 只有当客户端请求的 model 属于某个已注册语音协议时才由这里处理；否则返回
 * `false`，让请求落回引擎转发（`/v1/audio/speech` 目前仍由 Magpie 兜底，
 * 保留旧行为，避免这次改动把别的模型一起吃掉）。
 */

interface MultipartForm {
  fields: Record<string, string>;
  files: Array<{ field: string; filename: string; contentType: string; data: Buffer }>;
}

function splitBuffer(buffer: Buffer, delimiter: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let cursor = 0;
  for (;;) {
    const index = buffer.indexOf(delimiter, cursor);
    if (index === -1) {
      parts.push(buffer.subarray(cursor));
      return parts;
    }
    parts.push(buffer.subarray(cursor, index));
    cursor = index + delimiter.length;
  }
}

/**
 * 解析 `multipart/form-data`（OpenAI Transcriptions 的形态：若干字段 + 一个文件）。
 *
 * 自己解析而不是引 `@fastify/multipart`：网关的 `*` 通配解析器已经把整个 body
 * 留成 Buffer 供引擎原样转发，插件会抢走流的消费权，让 `/gw/v1/audio/*` 的旧
 * 路径（例如 multipart 转发去 Magpie）拿不到原始字节。这里只在需要时解析。
 */
export function parseMultipart(body: Buffer, contentType: string): MultipartForm | null {
  const match = /boundary="?([^";]+)"?/i.exec(contentType);
  if (!match) return null;
  const delimiter = Buffer.from(`--${(match[1] ?? "").trim()}`);
  const segments = splitBuffer(body, delimiter);
  const fields: Record<string, string> = {};
  const files: MultipartForm["files"] = [];

  for (const segment of segments) {
    if (segment.length === 0) continue;
    // 第一段是起始边界前（空），最后一段是 `--` 结束标记。
    const part = segment.subarray(0, 2).toString("latin1") === "--" ? null : segment;
    if (!part) continue;
    const bodyStart = part.indexOf("\r\n\r\n");
    const headerText = bodyStart === -1 ? part.toString("utf8") : part.subarray(0, bodyStart).toString("utf8");
    const data = bodyStart === -1 ? Buffer.alloc(0) : part.subarray(bodyStart + 4);
    const trimmed = data.length >= 2 && data.subarray(data.length - 2).toString("latin1") === "\r\n"
      ? data.subarray(0, data.length - 2)
      : data;
    const disposition = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headerText)?.[1] ?? "";
    const name = /name="([^"]*)"/i.exec(disposition)?.[1];
    if (!name) continue;
    const filename = /filename="([^"]*)"/i.exec(disposition)?.[1];
    if (filename != null) {
      const partType = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim() ?? "application/octet-stream";
      files.push({ field: name, filename, contentType: partType, data: trimmed });
    } else {
      fields[name] = trimmed.toString("utf8");
    }
  }
  return { fields, files };
}

function record(
  service: PlatformService,
  principal: { id: string },
  model: string,
  status: number,
  ms: number,
): void {
  service.store.recordGatewayRequest({
    ts: Date.now(),
    tokenId: principal.id,
    engine: "direct",
    model,
    status,
    ms,
    stream: false,
  });
}

function sendError(reply: FastifyReply, error: unknown): void {
  if (error instanceof VoiceError) {
    gatewayError(reply, error.status ?? 502, error.message, "voice_error");
    return;
  }
  gatewayError(reply, 502, (error as Error).message, "voice_error");
}

/**
 * 处理语音请求；返回 `false` 表示「不是语音模型，交回引擎转发」。
 *
 * 体解析两趟（先探 model 再正式处理）是刻意的：rawBody 是 Buffer，重复解析
 * 没有流消费问题，而这样能保证非语音模型完全走原来的路径。
 */
export async function handleVoiceGateway(
  request: FastifyRequest,
  reply: FastifyReply,
  service: PlatformService,
): Promise<boolean> {
  const endpoint = gatewayEndpoint(request);
  if (request.method !== "POST") return false;
  if (endpoint !== "/v1/audio/speech" && endpoint !== "/v1/audio/transcriptions") return false;

  const contentType = String(request.headers["content-type"] ?? "");
  const body = rawBody(request);
  const query = request.query as Record<string, string | undefined>;

  if (endpoint === "/v1/audio/speech") {
    if (!contentType.includes("json")) return false;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    } catch {
      gatewayError(reply, 400, "Request body is not valid JSON", "invalid_json");
      return true;
    }
    const model = typeof parsed.model === "string" ? parsed.model : "";
    if (!resolveVoiceModel(model)) return false;

    const principal = authenticateGateway(request, service);
    if (!principal) {
      gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
      return true;
    }
    const started = Date.now();
    const protocolId = resolveVoiceModel(model)!.protocol.id;
    const provider = service.voiceProvider(protocolId);
    if (!provider) {
      record(service, principal, model, 503, Date.now() - started);
      gatewayError(reply, 503, `没有启用的「${protocolId}」语音提供商`, "voice_unavailable");
      return true;
    }
    try {
      const result = await synthesize(service.voicePool(), provider.id, {
        model,
        input: typeof parsed.input === "string" ? parsed.input : "",
        voice: typeof parsed.voice === "string" ? parsed.voice : undefined,
        language: typeof parsed.language === "string" ? parsed.language : undefined,
        speed: typeof parsed.speed === "number" ? parsed.speed : undefined,
        format: typeof parsed.response_format === "string" ? parsed.response_format : undefined,
        samplingRate: typeof parsed.sampling_rate === "number" ? parsed.sampling_rate : undefined,
      });
      record(service, principal, model, 200, Date.now() - started);
      reply
        .header("content-type", result.contentType)
        .header("x-voice-model", result.model)
        .header("x-voice-key", result.keyMasked)
        .send(result.audio);
    } catch (error) {
      record(service, principal, model, error instanceof VoiceError ? error.status ?? 502 : 502, Date.now() - started);
      sendError(reply, error);
    }
    return true;
  }

  // ── /v1/audio/transcriptions ──────────────────────────────────────────
  let model = "";
  let audio: Buffer | null = null;
  const fields: Record<string, string> = {};

  if (contentType.includes("multipart/form-data")) {
    const form = parseMultipart(body, contentType);
    if (!form) {
      gatewayError(reply, 400, "无法解析 multipart 请求体", "invalid_multipart");
      return true;
    }
    Object.assign(fields, form.fields);
    model = form.fields.model ?? "";
    const file = form.files.find((item) => item.field === "file") ?? form.files[0];
    if (file) audio = file.data;
  } else {
    // 原始音频：model / language 走 query 或请求头，方便 curl 直接打。
    model = String(query.model ?? "") || String(request.headers["x-model"] ?? "");
    audio = body;
  }

  if (!resolveVoiceModel(model)) return false;

  const principal = authenticateGateway(request, service);
  if (!principal) {
    gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
    return true;
  }
  const started = Date.now();
  const protocolId = resolveVoiceModel(model)!.protocol.id;
  const provider = service.voiceProvider(protocolId);
  if (!provider) {
    record(service, principal, model, 503, Date.now() - started);
    gatewayError(reply, 503, `没有启用的「${protocolId}」语音提供商`, "voice_unavailable");
    return true;
  }
  if (!audio || audio.length === 0) {
    record(service, principal, model, 400, Date.now() - started);
    gatewayError(reply, 400, "请求里没有音频文件", "missing_file");
    return true;
  }

  try {
    const result = await transcribe(service.voicePool(), provider.id, {
      model,
      audio,
      language: fields.language ?? query.language ?? undefined,
      mode: fields.mode === "verbatim" ? "verbatim" : "written",
      prompt: fields.prompt ?? query.prompt ?? undefined,
    });
    record(service, principal, model, 200, Date.now() - started);
    const format = (fields.response_format ?? query.response_format ?? "json").toLowerCase();
    if (format === "text" || format === "txt" || format === "srt" || format === "vtt") {
      reply.header("content-type", "text/plain; charset=utf-8").send(result.text);
    } else {
      reply.send({ text: result.text, language: result.language, model: result.model, seconds: result.seconds });
    }
  } catch (error) {
    record(service, principal, model, error instanceof VoiceError ? error.status ?? 502 : 502, Date.now() - started);
    sendError(reply, error);
  }
  return true;
}
