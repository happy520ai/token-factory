import { randomBytes } from "node:crypto";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { prepareVibeRequest, VIBE_MAX_BODY_BYTES, VIBE_MODEL, VibeError } from "./vibe.js";
/** Explicit namespace only: Vibe never participates in engine failover. */
export async function handleVibeGateway(request, reply, service) {
    const body = typeof request.body === "string" ? Buffer.from(request.body, "utf8") : rawBody(request);
    let parsed;
    try {
        parsed = JSON.parse(body.toString("utf8"));
    }
    catch {
        return false;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return false;
    const payload = parsed;
    if (typeof payload.model !== "string" || !payload.model.startsWith("vibe/"))
        return false;
    const principal = authenticateGateway(request, service);
    if (!principal) {
        gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
        return true;
    }
    const started = Date.now();
    let status = 500;
    const controller = new AbortController();
    const disconnect = () => { if (!reply.raw.writableEnded)
        controller.abort(); };
    reply.raw.once("close", disconnect);
    try {
        if (request.method !== "POST" || gatewayEndpoint(request) !== "/v1/chat/completions") {
            throw new VibeError("Vibe supports only POST /v1/chat/completions", 400, "vibe_unsupported_endpoint");
        }
        if (String(request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") {
            throw new VibeError("Vibe requires application/json", 415, "vibe_invalid_request");
        }
        if (body.length > VIBE_MAX_BODY_BYTES) {
            throw new VibeError("Vibe text requests are limited to 64 KiB", 413, "vibe_body_too_large");
        }
        const input = prepareVibeRequest(payload);
        if (!service.vibeClient)
            throw new VibeError("Vibe CLI adapter is not enabled", 503, "vibe_unavailable");
        const content = await service.vibeClient.complete(input, controller.signal);
        if (controller.signal.aborted)
            throw new VibeError("Vibe request cancelled", 499, "vibe_cancelled");
        const id = `chatcmpl-vibe-${randomBytes(12).toString("hex")}`;
        const created = Math.floor(Date.now() / 1000);
        status = 200;
        reply.header("cache-control", "no-store").header("x-vibe-stream-mode", "buffered");
        if (!input.stream) {
            reply.send({ id, object: "chat.completion", created, model: VIBE_MODEL, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] });
        }
        else {
            // The CLI returns completed JSON. Do not advertise token-level streaming.
            const chunk = (delta, finish) => ({
                id, object: "chat.completion.chunk", created, model: VIBE_MODEL,
                choices: [{ index: 0, delta, finish_reason: finish }],
            });
            reply.type("text/event-stream; charset=utf-8").send([
                `data: ${JSON.stringify(chunk({ role: "assistant", content }, null))}\n\n`,
                `data: ${JSON.stringify(chunk({}, "stop"))}\n\n`,
                "data: [DONE]\n\n",
            ].join(""));
        }
    }
    catch (error) {
        const failure = error instanceof VibeError ? error : new VibeError("Official Vibe CLI could not complete the request");
        status = failure.status;
        if (!controller.signal.aborted) {
            if (status === 429)
                reply.header("retry-after", "5");
            gatewayError(reply, status, failure.message, failure.code);
        }
    }
    finally {
        reply.raw.removeListener("close", disconnect);
        service.store.recordGatewayRequest({ ts: started, tokenId: principal.id, engine: "direct", model: payload.model,
            status, ms: Date.now() - started, stream: payload.stream === true });
    }
    return true;
}
//# sourceMappingURL=vibe-gateway.js.map