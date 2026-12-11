import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { bearerToken } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { DumateError, type DumateCompletionInput } from "./dumate.js";
import type { PlatformService } from "./service.js";

const DUMATE_NAMESPACE = "/dumate/v1";
const DUMATE_MAX_REQUEST_BYTES = 2 * 1024 * 1024;

function selectedModel(model: string, agentId: string): boolean {
  return model === agentId || model === `baidu-dumate/${agentId}`;
}

function openAiError(reply: FastifyReply, error: DumateError): void {
  gatewayError(reply, error.status, error.message, error.code);
}

interface ChunkWriter {
  write(text: string): void;
  end(): void;
  fail(error: DumateError): void;
}

/**
 * OpenAI SSE writer that emits each DuMate agent.message as it arrives, so the
 * client sees the first token without waiting for the whole turn.
 */
function openStream(reply: FastifyReply, id: string, model: string, created: number): ChunkWriter {
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });
  const frame = (delta: Record<string, unknown>, finish: string | null): string => `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
  return {
    write(text) {
      if (text) reply.raw.write(frame({ content: text }, null));
    },
    end() {
      reply.raw.write(frame({}, "stop"));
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

/** Handles Magpie's requests to the private local DuMate Chat Completions bridge. */
export async function handleDumateGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<boolean> {
  const endpoint = gatewayEndpoint(request);
  if (!endpoint.startsWith(DUMATE_NAMESPACE)) return false;
  const localPath = endpoint.slice(DUMATE_NAMESPACE.length) || "/";
  if (localPath !== "/models" && localPath !== "/chat/completions") return false;
  if (!service.dumateBridge.authorize(bearerToken(request))) {
    gatewayError(reply, 401, "Missing or invalid DuMate bridge token", "invalid_api_key");
    return true;
  }

  const config = service.dumateBridge.status();
  if (!config.configured || !config.agentId) {
    gatewayError(reply, 503, "百度搭子桥接尚未配置", "dumate_not_configured");
    return true;
  }

  if (localPath === "/models" && request.method === "GET") {
    reply.header("cache-control", "no-store").send({
      object: "list",
      data: [{ id: config.agentId, object: "model", created: 0, owned_by: "baidu-dumate" }],
    });
    return true;
  }
  if (localPath !== "/chat/completions" || request.method !== "POST") {
    gatewayError(reply, 405, "Method not allowed", "method_not_allowed");
    return true;
  }

  if (rawBody(request).byteLength > DUMATE_MAX_REQUEST_BYTES) {
    gatewayError(reply, 413, "百度搭子桥接请求超过 2 MiB 限制", "request_too_large");
    return true;
  }
  let body: DumateCompletionInput & Record<string, unknown>;
  try {
    body = JSON.parse(rawBody(request).toString("utf8")) as typeof body;
  } catch {
    gatewayError(reply, 400, "Request body is not valid JSON", "invalid_json");
    return true;
  }
  if (typeof body.model !== "string" || !selectedModel(body.model, config.agentId)) {
    gatewayError(reply, 404, "Requested model is not the configured 百度搭子 Agent", "model_not_found");
    return true;
  }
  if (!Array.isArray(body.messages)) {
    gatewayError(reply, 400, "messages must be an array", "invalid_request");
    return true;
  }

  const started = Date.now();
  let status = 500;
  const stream = body.stream === true;
  const completionId = `chatcmpl-${randomBytes(12).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  const onClose = (): void => { if (!reply.raw.writableEnded) controller.abort(); };
  reply.raw.on("close", onClose);
  const writer = stream ? openStream(reply, completionId, body.model, created) : null;
  try {
    const completion = await service.dumateBridge.complete(
      body,
      controller.signal,
      writer ? (text) => writer.write(text) : undefined,
    );
    status = 200;
    if (writer) writer.end();
    else reply.header("cache-control", "no-store").send({
      id: completion.id,
      object: "chat.completion",
      created: completion.created,
      model: completion.model,
      choices: [{ index: 0, message: { role: "assistant", content: completion.text }, finish_reason: "stop" }],
    });
  } catch (error) {
    const failure = error instanceof DumateError ? error : new DumateError("百度搭子桥接请求失败");
    status = failure.status;
    if (!controller.signal.aborted) {
      if (writer) writer.fail(failure);
      else if (!reply.sent) openAiError(reply, failure);
    }
  } finally {
    reply.raw.removeListener("close", onClose);
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: "dumate-magpie-bridge",
      engine: "direct",
      model: body.model,
      status,
      ms: Date.now() - started,
      stream,
    });
  }
  return true;
}
