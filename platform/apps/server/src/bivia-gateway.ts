import type { FastifyReply, FastifyRequest } from "fastify";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { BIVIA_MAX_REQUEST_BYTES, BiviaClient, BiviaError, resolveBiviaUpstreamPath } from "./bivia.js";
import type { PlatformService } from "./service.js";

/** Bivia uses typed decision endpoints, so it must not fall through chat routing. */
export async function handleBiviaGateway(
  request: FastifyRequest,
  reply: FastifyReply,
  service: PlatformService,
): Promise<boolean> {
  const endpoint = gatewayEndpoint(request);
  if (endpoint !== "/v1/bivia" && !endpoint.startsWith("/v1/bivia/")) return false;

  const principal = authenticateGateway(request, service);
  if (!principal) {
    gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
    return true;
  }

  const started = Date.now();
  const upstreamPath = resolveBiviaUpstreamPath(endpoint, request.method);
  if (!upstreamPath) {
    gatewayError(reply, 404, "Unsupported Bivia decision endpoint", "bivia_not_found");
    service.store.recordGatewayRequest({ ts: started, tokenId: principal.id, engine: "direct", model: `bivia${endpoint}`,
      status: 404, ms: Date.now() - started, stream: false });
    return true;
  }
  let status = 500;
  const requestBody = request.method === "POST" ? rawBody(request) : null;
  if (requestBody && requestBody.byteLength > BIVIA_MAX_REQUEST_BYTES) {
    status = 413;
    gatewayError(reply, status, "Bivia request exceeds the 10 MiB limit", "bivia_request_too_large");
    service.store.recordGatewayRequest({ ts: started, tokenId: principal.id, engine: "direct", model: `bivia${upstreamPath}`,
      status, ms: Date.now() - started, stream: false });
    return true;
  }
  if (request.method === "POST" && String(request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") {
    status = 415;
    gatewayError(reply, status, "Bivia decision endpoints require application/json", "bivia_invalid_request");
    service.store.recordGatewayRequest({ ts: started, tokenId: principal.id, engine: "direct", model: `bivia${upstreamPath}`,
      status, ms: Date.now() - started, stream: false });
    return true;
  }
  if (request.method === "POST") {
    try {
      const parsed: unknown = JSON.parse(requestBody?.toString("utf8") ?? "");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid body");
    } catch {
      status = 400;
      gatewayError(reply, status, "Bivia request body must be a JSON object", "bivia_invalid_request");
      service.store.recordGatewayRequest({ ts: started, tokenId: principal.id, engine: "direct", model: `bivia${upstreamPath}`,
        status, ms: Date.now() - started, stream: false });
      return true;
    }
  }

  const controller = new AbortController();
  const disconnect = () => { if (!reply.raw.writableEnded) controller.abort(); };
  reply.raw.once("close", disconnect);
  try {
    const result = await service.biviaClient().forward(upstreamPath, request.method as "GET" | "POST", requestBody, controller.signal);
    status = result.status;
    reply
      .header("cache-control", "no-store")
      .type(result.contentType)
      .code(result.status)
      .send(result.body);
  } catch (error) {
    const failure = error instanceof BiviaError ? error : new BiviaError("Bivia request failed");
    status = failure.status;
    if (!controller.signal.aborted) gatewayError(reply, failure.status, failure.message, failure.code);
  } finally {
    reply.raw.removeListener("close", disconnect);
    service.store.recordGatewayRequest({ ts: started, tokenId: principal.id, engine: "direct", model: `bivia${upstreamPath}`,
      status, ms: Date.now() - started, stream: false });
  }
  return true;
}
