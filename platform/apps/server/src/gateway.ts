import type { FastifyReply, FastifyRequest } from "fastify";
import { authenticateGateway } from "./auth.js";
import type { PlatformService } from "./service.js";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "authorization",
  "cookie",
]);

const FORWARD_ONLY_ENDPOINTS: Record<string, "magpie" | "agent2api" | "any"> = {
  "/v1/chat/completions": "any",
  "/v1/responses": "any",
  "/v1/messages": "any",
  "/v1/messages/count_tokens": "any",
  "/v1/images/generations": "any",
  "/v1/images/edits": "any",
  "/v1/embeddings": "magpie",
  "/v1/rerank": "magpie",
  "/v1/audio/transcriptions": "magpie",
  "/v1/audio/translations": "magpie",
  "/v1/audio/speech": "magpie",
};

function isTextual(contentType: string): boolean {
  const value = contentType.toLowerCase();
  return (
    value.includes("json") ||
    value.includes("text/") ||
    value.includes("xml") ||
    value.includes("event-stream") ||
    value.includes("x-www-form-urlencoded")
  );
}

/** Keeps at most `maxBytes` of a textual body and notes the original size. */
class BodyCapture {
  private readonly chunks: Buffer[] = [];
  private stored = 0;
  private total = 0;
  truncated = false;

  constructor(
    private readonly maxBytes: number,
    private readonly contentType: string,
  ) {}

  push(chunk: Buffer | Uint8Array): void {
    const buffer = Buffer.from(chunk);
    this.total += buffer.length;
    if (!isTextual(this.contentType)) return;
    if (this.stored >= this.maxBytes) {
      this.truncated = true;
      return;
    }
    const room = this.maxBytes - this.stored;
    const slice = buffer.subarray(0, room);
    this.chunks.push(slice);
    this.stored += slice.length;
    if (slice.length < buffer.length) this.truncated = true;
  }

  text(): string {
    if (!isTextual(this.contentType)) return `<binary ${this.total} bytes>`;
    const value = Buffer.concat(this.chunks).toString("utf8");
    if (!this.truncated) return value;
    return `${value}\n…[truncated at ${this.maxBytes} bytes; original ${this.total} bytes]`;
  }
}

function requestCapture(body: Buffer, contentType: string, maxBytes: number): { text: string; truncated: boolean } {
  if (!isTextual(contentType)) return { text: `<binary ${body.length} bytes>`, truncated: false };
  if (body.length <= maxBytes) return { text: body.toString("utf8"), truncated: false };
  return {
    text: `${body.subarray(0, maxBytes).toString("utf8")}\n…[truncated at ${maxBytes} bytes; original ${body.length} bytes]`,
    truncated: true,
  };
}

export function rawBody(request: FastifyRequest): Buffer {
  const fromParser = (request as unknown as { rawBody?: Buffer }).rawBody;
  if (Buffer.isBuffer(fromParser)) return fromParser;
  if (Buffer.isBuffer(request.body)) return request.body;
  if (request.body && typeof request.body === "object") return Buffer.from(JSON.stringify(request.body));
  return Buffer.alloc(0);
}

export function gatewayEndpoint(request: FastifyRequest): string {
  const url = request.url;
  const path = url.split("?")[0] ?? "";
  return path.startsWith("/gw") ? path.slice(3) : path;
}

/** OpenAI-format error envelope, used by both gateway and model listing. */
export function gatewayError(reply: FastifyReply, status: number, message: string, code = "gateway_error"): void {
  reply
    .code(status)
    .header("content-type", "application/json; charset=utf-8")
    .send({ error: { message, type: "invalid_request_error", code } });
}

export async function handleGatewayModels(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<void> {
  const principal = authenticateGateway(request, service);
  if (!principal) return gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
  const data = await service.mergedModels();
  reply.send({ object: "list", data });
}

export async function handleGatewayForward(
  request: FastifyRequest,
  reply: FastifyReply,
  service: PlatformService,
): Promise<void> {
  const principal = authenticateGateway(request, service);
  if (!principal) return gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");

  const started = Date.now();
  let endpoint = gatewayEndpoint(request);
  const body = rawBody(request);
  const contentType = String(request.headers["content-type"] ?? "");
  let parsed: Record<string, unknown> | null = null;
  let requestedModel = "";

  if (body.length > 0 && contentType.includes("json")) {
    try {
      parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      if (typeof parsed.model === "string") requestedModel = parsed.model;
    } catch {
      return gatewayError(reply, 400, "Request body is not valid JSON", "invalid_json");
    }
  }

  const gemini = endpoint.match(/^\/v1beta\/models\/([^:]+?)(:.*)?$/);
  if (!requestedModel && gemini?.[1]) requestedModel = decodeURIComponent(gemini[1]);

  const resolved = service.store.resolveRoute(requestedModel || "default");
  // Gemini names the model in the path, so the namespace prefix has to be
  // stripped there too; rewriting only the JSON body would send the upstream
  // a model it has never heard of.
  if (gemini?.[1] && requestedModel) {
    const modelPath = resolved.model.split("/").map(encodeURIComponent).join("/");
    endpoint = `/v1beta/models/${modelPath}${gemini[2] ?? ""}`;
  }
  const allowed = FORWARD_ONLY_ENDPOINTS[endpoint];
  if (allowed && allowed !== "any" && allowed !== resolved.engine) {
    return gatewayError(
      reply,
      400,
      `Endpoint ${endpoint} is only served by ${allowed}; model ${requestedModel || "(none)"} resolved to ${resolved.engine}`,
      "endpoint_engine_mismatch",
    );
  }
  if (resolved.engine === "agent2api" && !isAgent2ApiEndpoint(endpoint)) {
    return gatewayError(
      reply,
      400,
      `Agent2API does not expose ${endpoint}. Route this model to Magpie instead (pool/ prefix means Agent2API).`,
      "unsupported_endpoint",
    );
  }

  if (parsed && requestedModel) {
    parsed.model = resolved.model;
  }
  const upstreamBody =
    parsed && requestedModel ? Buffer.from(JSON.stringify(parsed)) : body;

  // Body capture is opt-in and bounded. It records prompts/responses verbatim,
  // so it stays off unless an admin explicitly enables it in Settings.
  const debugSettings = service.store.gatewayDebugSettings();
  const debugRequest = debugSettings.enabled
    ? requestCapture(upstreamBody, contentType, debugSettings.maxBytes)
    : null;

  const base =
    resolved.engine === "magpie"
      ? service.adapters.magpie.gatewayBase
      : service.adapters.agent2api.gatewayBase;
  const upstreamUrl = `${base}${endpoint}${request.url.includes("?") ? "?" + request.url.split("?")[1] : ""}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value == null || HOP_BY_HOP.has(key.toLowerCase())) continue;
    if (key.toLowerCase() === "accept-encoding") continue;
    if (Array.isArray(value)) headers.set(key, value.join(", "));
    else headers.set(key, String(value));
  }
  if (resolved.engine === "agent2api") {
    headers.set("authorization", `Bearer ${service.engineKeys.agent2apiApiKey}`);
    headers.set("x-api-key", service.engineKeys.agent2apiApiKey);
  }
  // Magpie trusts loopback callers without a gateway key and only forwards
  // client credentials to upstream providers itself. Sending a made-up bearer
  // here would make Magpie treat the request as a named-key call if it ever
  // learns that name, so leave both auth headers off.

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : new Uint8Array(upstreamBody),
      signal: AbortSignal.timeout(15 * 60 * 1000),
    });
  } catch (error) {
    const message = (error as Error).message;
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: principal.id,
      engine: resolved.engine,
      model: resolved.model,
      status: 502,
      ms: Date.now() - started,
      stream: false,
    });
    if (debugRequest) {
      service.store.recordGatewayDebug({
        ts: started,
        requestId: String(request.id),
        tokenId: principal.id,
        engine: resolved.engine,
        model: resolved.model,
        status: 502,
        ms: Date.now() - started,
        stream: false,
        requestBody: debugRequest.text,
        responseBody: `Upstream ${resolved.engine} unavailable: ${message}`,
        truncated: debugRequest.truncated,
      });
    }
    return gatewayError(reply, 502, `Upstream ${resolved.engine} unavailable: ${message}`, "upstream_unavailable");
  }

  reply.hijack();
  const responseHeaders: Record<string, string> = {};
  upstream.headers.forEach((value, key) => {
    if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(key.toLowerCase())) return;
    responseHeaders[key] = value;
  });
  responseHeaders["access-control-allow-origin"] = "*";
  reply.raw.writeHead(upstream.status, responseHeaders);

  const isStream = (upstream.headers.get("content-type") ?? "").includes("text/event-stream") || parsed?.stream === true;
  const debugResponse = debugRequest
    ? new BodyCapture(debugSettings.maxBytes, upstream.headers.get("content-type") ?? "")
    : null;
  let debugRecorded = false;
  const recordDebug = () => {
    if (debugRecorded || !debugRequest || !debugResponse) return;
    debugRecorded = true;
    service.store.recordGatewayDebug({
      ts: started,
      requestId: String(request.id),
      tokenId: principal.id,
      engine: resolved.engine,
      model: resolved.model,
      status: upstream.status,
      ms: Date.now() - started,
      stream: isStream,
      requestBody: debugRequest.text,
      responseBody: debugResponse.text(),
      truncated: debugRequest.truncated || debugResponse.truncated,
    });
  };

  // One record per request, written when the response has actually finished (or
  // the client went away). Recording at dispatch time made `ms` a time-to-first-
  // byte reading for streams, which hid the real duration from the console.
  let recorded = false;
  const recordOnce = (status: number): void => {
    if (recorded) return;
    recorded = true;
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: principal.id,
      engine: resolved.engine,
      model: resolved.model,
      status,
      ms: Date.now() - started,
      stream: isStream,
    });
  };

  if (upstream.body) {
    // Write the upstream bytes straight through instead of wrapping them in a
    // Readable: that wrapper adds a second buffer between upstream and client,
    // which coalesces SSE chunks (measured 91 chunks in, 27 out) and holds
    // tokens back. On a token stream that is exactly the "feels laggy" symptom.
    // Manual backpressure keeps memory bounded the same way pipe() did.
    reply.raw.socket?.setNoDelay(true);
    const reader = upstream.body.getReader();
    const abort = new AbortController();
    // Release the upstream body as soon as the client is gone. Stopping only
    // our own loop left the engine working for nobody (observed as an endless
    // stream of billing calls) and kept this pump from ever reaching its finally
    // block, so the request went unrecorded.
    const onClose = (): void => {
      abort.abort();
      void reader.cancel().catch(() => {});
    };
    reply.raw.on("close", onClose);
    // Some clients vanish without ever emitting "close" on a hijacked response.
    // Poll the socket so the pump always terminates instead of hanging forever.
    const watchdog = setInterval(() => {
      if (reply.raw.destroyed) onClose();
    }, 500);
    watchdog.unref?.();
    void (async () => {
      // Set when the client hangs up first: the stream never completes, so the
      // row is booked as 499 instead of the upstream's 200 — otherwise drops are
      // invisible in the usage board.
      let clientAborted = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (abort.signal.aborted || reply.raw.destroyed) {
            clientAborted = true;
            break;
          }
          if (done) break;
          if (!value) continue;
          debugResponse?.push(value);
          if (!reply.raw.write(value)) {
            await new Promise<void>((resolve) => {
              const finish = (): void => {
                reply.raw.off("drain", finish);
                reply.raw.off("close", finish);
                resolve();
              };
              reply.raw.once("drain", finish);
              reply.raw.once("close", finish);
            });
          }
        }
      } catch {
        // Upstream aborted (client disconnect or the 15-minute cap). Dropping
        // the socket is the correct outcome; no retry is possible mid-stream.
        reply.raw.destroy();
      } finally {
        clearInterval(watchdog);
        reply.raw.off("close", onClose);
        recordDebug();
        if (clientAborted) {
          service.logger.warn(
            "gateway",
            `stream cut by client after ${Date.now() - started}ms · ${resolved.engine}/${resolved.model}`,
          );
        }
        recordOnce(clientAborted ? 499 : upstream.status);
        if (!reply.raw.destroyed) reply.raw.end();
      }
    })();
  } else {
    reply.raw.end();
    recordDebug();
    recordOnce(upstream.status);
  }
}

function isAgent2ApiEndpoint(endpoint: string): boolean {
  return (
    endpoint === "/v1/chat/completions" ||
    endpoint === "/v1/responses" ||
    endpoint === "/v1/messages" ||
    endpoint === "/v1/messages/count_tokens" ||
    endpoint.startsWith("/v1/images/")
  );
}
