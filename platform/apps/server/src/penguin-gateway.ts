import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { bearerToken } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { canonicalPenguinModel, PenguinError, type PenguinChatInput } from "./penguin.js";
import type { PlatformService } from "./service.js";

const PENGUIN_NAMESPACE = "/penguin/v1";
const PENGUIN_MAX_REQUEST_BYTES = 16 * 1024 * 1024;

function openAiError(reply: FastifyReply, error: PenguinError): void {
  gatewayError(reply, error.status, error.message, error.code);
}

interface ChunkWriter {
  write(chunk: Record<string, unknown>): void;
  end(finishReason: string, usage: unknown): void;
  fail(error: PenguinError): void;
}

function openStream(reply: FastifyReply, id: string, model: string, created: number): ChunkWriter {
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });
  const frame = (choices: unknown[], extra: Record<string, unknown> = {}): string => `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices,
    ...extra,
  })}\n\n`;
  return {
    write(chunk) {
      reply.raw.write(frame([{ index: 0, delta: chunk, finish_reason: null }]));
    },
    end(finishReason, usage) {
      reply.raw.write(frame([{ index: 0, delta: {}, finish_reason: finishReason }]));
      if (usage) reply.raw.write(frame([], { usage }));
      reply.raw.write("data: [DONE]\n\n");
      reply.raw.end();
    },
    fail(error) {
      reply.raw.write(`data: ${JSON.stringify({ error: { message: error.message, code: error.code } })}\n\n`);
      reply.raw.write("data: [DONE]\n\n");
      reply.raw.end();
    },
  };
}

function openAiUsage(usage: { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens: number } | null): Record<string, unknown> | undefined {
  if (!usage) return undefined;
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
    ...(usage.cachedTokens ? { prompt_tokens_details: { cached_tokens: usage.cachedTokens } } : {}),
  };
}

/** HuggingFace 式路由前缀之外的本地桥接：把 /gw/penguin/v1 暴露成 OpenAI Chat。 */
export async function handlePenguinGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<boolean> {
  const endpoint = gatewayEndpoint(request);
  if (!endpoint.startsWith(PENGUIN_NAMESPACE)) return false;
  const localPath = endpoint.slice(PENGUIN_NAMESPACE.length) || "/";
  if (localPath !== "/models" && localPath !== "/chat/completions") return false;
  if (!service.penguinBridge.authorize(bearerToken(request))) {
    gatewayError(reply, 401, "Missing or invalid Penguin bridge token", "invalid_api_key");
    return true;
  }

  const status = service.penguinBridge.status();
  if (!status.configured) {
    gatewayError(reply, 503, "Penguin Go 桥接尚未配置", "penguin_not_configured");
    return true;
  }

  if (localPath === "/models" && request.method === "GET") {
    reply.header("cache-control", "no-store").send({
      object: "list",
      data: status.models.map((id) => ({ id, object: "model", created: 0, owned_by: "penguin" })),
    });
    return true;
  }  if (localPath !== "/chat/completions" || request.method !== "POST") {
    gatewayError(reply, 405, "Method not allowed", "method_not_allowed");
    return true;
  }

  if (rawBody(request).byteLength > PENGUIN_MAX_REQUEST_BYTES) {
    gatewayError(reply, 413, "Penguin 桥接请求超过 16 MiB 限制", "request_too_large");
    return true;
  }
  let body: PenguinChatInput;
  try {
    body = JSON.parse(rawBody(request).toString("utf8")) as PenguinChatInput;
  } catch {
    gatewayError(reply, 400, "Request body is not valid JSON", "invalid_json");
    return true;
  }
  if (typeof body.model !== "string" || !canonicalPenguinModel(body.model, status.models)) {
    gatewayError(reply, 404, "Requested model is not hosted by Penguin Go", "model_not_found");
    return true;
  }
  if (!Array.isArray(body.messages)) {
    gatewayError(reply, 400, "messages must be an array", "invalid_request");
    return true;
  }

  const started = Date.now();
  let httpStatus = 500;
  const stream = body.stream === true;
  const completionId = `chatcmpl-${randomBytes(12).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  const onClose = (): void => { if (!reply.raw.writableEnded) controller.abort(); };
  reply.raw.on("close", onClose);
  let writer: ChunkWriter | null = null;

  try {
    if (stream) {
      writer = openStream(reply, completionId, body.model, created);
      writer.write({ role: "assistant", content: "" });
    }
    const result = await service.penguinBridge.complete(body, {
      signal: controller.signal,
      onEvent: writer
        ? (event) => {
            if (event.type === "text") writer!.write({ content: event.text });
            else if (event.type === "thinking") writer!.write({ reasoning_content: event.text });
            else if (event.type === "tool_call_start") {
              writer!.write({
                tool_calls: [{
                  index: event.index,
                  id: event.id,
                  type: "function",
                  function: { name: event.name, arguments: "" },
                }],
              });
            } else if (event.type === "tool_call_arguments") {
              writer!.write({
                tool_calls: [{ index: event.index, function: { arguments: event.arguments } }],
              });
            }
          }
        : undefined,
    });
    httpStatus = 200;
    const usage = openAiUsage(result.usage);
    if (writer) {
      writer.end(result.finishReason, usage);
    } else {
      reply.header("cache-control", "no-store").send({
        id: result.id,
        object: "chat.completion",
        created: result.created,
        model: result.model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: result.text || null,
            ...(result.toolCalls.length
              ? {
                  tool_calls: result.toolCalls.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: call.arguments },
                  })),
                }
              : {}),
          },
          finish_reason: result.finishReason,
        }],
        ...(usage ? { usage } : {}),
      });
    }
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: "penguin-mmsp-bridge",
      engine: "direct",
      model: body.model,
      status: httpStatus,
      ms: Date.now() - started,
      stream,
      ...(result.usage
        ? {
            inputTokens: result.usage.promptTokens,
            cacheReadTokens: result.usage.cachedTokens,
            outputTokens: result.usage.completionTokens,
            totalTokens: result.usage.totalTokens,
          }
        : {}),
    });
  } catch (error) {
    const failure = error instanceof PenguinError ? error : new PenguinError("Penguin MMSP 请求失败");
    httpStatus = failure.status;
    if (!controller.signal.aborted) {
      if (writer) writer.fail(failure);
      else if (!reply.sent) openAiError(reply, failure);
    }
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: "penguin-mmsp-bridge",
      engine: "direct",
      model: body.model,
      status: httpStatus,
      ms: Date.now() - started,
      stream,
    });
  } finally {
    reply.raw.removeListener("close", onClose);
  }
  return true;
}
