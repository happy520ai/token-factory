import type { FastifyReply, FastifyRequest } from "fastify";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { GushCodexError } from "./gush-codex.js";
import { callGushResponses, type GushChatCompletion } from "./gush-responses.js";
import type { PlatformService } from "./service.js";

const MAX_BODY_BYTES = 16 * 1024 * 1024;

function writeBufferedStream(
  reply: FastifyReply,
  completion: GushChatCompletion,
  includeUsage: boolean,
): void {
  const choice = completion.choices[0];
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id: completion.id,
    object: "chat.completion.chunk",
    created: completion.created,
    model: completion.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const events: string[] = [];
  if (choice) {
    const delta: Record<string, unknown> = { role: "assistant" };
    if (choice.message.content !== null) delta.content = choice.message.content;
    if (choice.message.tool_calls?.length) {
      delta.tool_calls = choice.message.tool_calls.map((call, index) => ({
        index,
        id: call.id,
        type: call.type,
        function: call.function,
      }));
    }
    events.push(`data: ${JSON.stringify(chunk(delta, null))}\n\n`);
    events.push(`data: ${JSON.stringify(chunk({}, choice.finish_reason))}\n\n`);
  }
  if (includeUsage && completion.usage) {
    events.push(`data: ${JSON.stringify({
      id: completion.id,
      object: "chat.completion.chunk",
      created: completion.created,
      model: completion.model,
      choices: [],
      usage: completion.usage,
    })}\n\n`);
  }
  events.push("data: [DONE]\n\n");
  reply.type("text/event-stream; charset=utf-8").send(events.join(""));
}

export async function handleGushGateway(
  request: FastifyRequest,
  reply: FastifyReply,
  service: PlatformService,
): Promise<boolean> {
  const body = rawBody(request);
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return false; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  const model = typeof record.model === "string" ? record.model : "";
  if (!model.startsWith("gush/")) return false;
  const principal = authenticateGateway(request, service);
  if (!principal) { gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key"); return true; }
  const started = Date.now();
  let status = 500;
  try {
    if (request.method !== "POST" || gatewayEndpoint(request) !== "/v1/chat/completions") {
      throw new GushCodexError("Gush 入口只支持 POST /v1/chat/completions", 400, "gush_unsupported_endpoint");
    }
    if (body.length > MAX_BODY_BYTES) {
      throw new GushCodexError("Gush 请求体上限 16 MiB", 413, "gush_body_too_large");
    }
    if (String(request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new GushCodexError("Gush 入口需要 application/json", 415, "gush_invalid_request");
    }
    if (record.stream !== undefined && typeof record.stream !== "boolean") {
      throw new GushCodexError("stream 必须是布尔值", 400, "gush_invalid_request");
    }
    const gush = service.config.gush;
    if (!gush) throw new GushCodexError("Gush 未配置", 503, "gush_not_configured");
    const completion = await callGushResponses(record, model, {
      authPath: gush.authPath,
      upstreamBaseUrl: gush.upstreamBaseUrl,
    });
    status = 200;
    reply.header("cache-control", "no-store");
    if (record.stream === true) {
      const streamOptions = record.stream_options && typeof record.stream_options === "object"
        ? record.stream_options as Record<string, unknown>
        : null;
      writeBufferedStream(reply, completion, streamOptions?.include_usage === true);
    } else {
      reply.send(completion);
    }
  } catch (error) {
    const failure = error instanceof GushCodexError ? error : new GushCodexError("Gush 请求未完成");
    status = failure.status;
    if (!reply.raw.writableEnded) gatewayError(reply, failure.status, failure.message, failure.code);
  } finally {
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: principal.id,
      engine: "direct",
      model,
      status,
      ms: Date.now() - started,
      stream: record.stream === true,
    });
  }
  return true;
}
