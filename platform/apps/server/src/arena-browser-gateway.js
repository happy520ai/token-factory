import { ArenaClientError, ArenaStreamError, parseArenaStream, } from "@coding-hub/engines";
import { authenticateGateway, bearerToken } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { ArenaBrowserRelay, ArenaBrowserRelayError } from "./arena-browser-relay.js";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const relays = new WeakMap();
/** Each live service owns its own ephemeral connections; nothing is persisted. */
export function arenaBrowserRelay(service) {
    let relay = relays.get(service);
    if (!relay) {
        relay = new ArenaBrowserRelay();
        relays.set(service, relay);
    }
    return relay;
}
function localRequest(request) {
    const address = request.raw.socket.remoteAddress;
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address ?? ""))
        return false;
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(request.headers.host ?? ""))
        return false;
    const origin = request.headers.origin;
    if (!origin)
        return true; // CLI and extension requests may omit Origin; bearer auth is still mandatory.
    if (/^chrome-extension:\/\/[a-p]{32}$/.test(origin))
        return true;
    try {
        const source = new URL(origin);
        return source.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(source.hostname);
    }
    catch {
        return false;
    }
}
function object(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value : null;
}
/** Worker credentials are relay-only and cannot authenticate ordinary gateway routes. */
export async function handleArenaBrowserGateway(request, reply, service) {
    const endpoint = gatewayEndpoint(request);
    const action = endpoint.startsWith("/arena/browser/") ? endpoint.slice("/arena/browser/".length) : "";
    if (!["connect", "status", "claim", "confirm", "complete", "fail", "disconnect"].includes(action))
        return false;
    reply.header("cache-control", "no-store");
    if (!localRequest(request)) {
        gatewayError(reply, 403, "Browser relay is available only on the local machine", "browser_relay_local_only");
        return true;
    }
    const relay = arenaBrowserRelay(service);
    let ownerId;
    if (action === "connect" || action === "status") {
        const principal = authenticateGateway(request, service);
        if (!principal || principal.via !== "token") {
            gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
            return true;
        }
        ownerId = principal.id;
    }
    if (request.method !== (action === "status" ? "GET" : "POST")) {
        gatewayError(reply, 405, "Unsupported browser relay method", "method_not_allowed");
        return true;
    }
    const bytes = rawBody(request);
    if (bytes.length > MAX_BODY_BYTES) {
        gatewayError(reply, 413, "Browser relay request exceeds the 2 MiB limit", "request_too_large");
        return true;
    }
    let body;
    try {
        body = object(bytes.length ? JSON.parse(bytes.toString("utf8")) : {});
    }
    catch {
        body = null;
    }
    const fields = {
        connect: [], status: [], claim: [], confirm: ["jobId"],
        complete: ["jobId", "id", "frames"], fail: ["jobId", "code"], disconnect: [],
    };
    if (!body || Object.keys(body).some((key) => !fields[action].includes(key))) {
        gatewayError(reply, 400, "Invalid browser relay request", "invalid_request");
        return true;
    }
    try {
        if (action === "connect")
            reply.send(relay.connect(ownerId));
        else if (action === "status")
            reply.send(relay.status(ownerId));
        else {
            const token = bearerToken(request);
            if (!token) {
                gatewayError(reply, 401, "Missing browser relay credential", "invalid_api_key");
                return true;
            }
            if (action === "claim")
                reply.send({ job: relay.claim(token) });
            else if (action === "disconnect") {
                relay.disconnect(token);
                reply.send({ ok: true });
            }
            else {
                if (typeof body.jobId !== "string") {
                    gatewayError(reply, 400, "Browser relay jobId is required", "invalid_request");
                    return true;
                }
                if (action === "confirm")
                    relay.confirm(token, body.jobId);
                else if (action === "fail") {
                    if (typeof body.code !== "string") {
                        gatewayError(reply, 400, "Browser relay failure code is required", "invalid_request");
                        return true;
                    }
                    relay.fail(token, body.jobId, body.code);
                }
                else {
                    if (typeof body.id !== "string" || typeof body.frames !== "string") {
                        gatewayError(reply, 400, "Browser relay requires the real conversation id and response frames", "invalid_request");
                        return true;
                    }
                    relay.complete(token, body.jobId, { id: body.id, frames: body.frames });
                }
                reply.send({ ok: true });
            }
        }
    }
    catch (error) {
        if (error instanceof ArenaBrowserRelayError)
            gatewayError(reply, error.status, error.message, error.code);
        else
            gatewayError(reply, 502, "Browser relay operation failed", "browser_relay_failed");
    }
    return true;
}
async function* decodedFrames(frames, signal) {
    const finished = new Set();
    try {
        async function* chunks() { yield Buffer.from(frames, "utf8"); }
        for await (const frame of parseArenaStream(chunks())) {
            if (signal.aborted)
                throw new ArenaClientError("aborted", "Arena browser request was cancelled", 499);
            if (frame.type === "finish")
                finished.add(frame.channel);
            yield frame;
        }
        if (!finished.has("a") || !finished.has("b")) {
            throw new ArenaClientError("invalid_stream", "Browser relay did not finish both evaluation channels", 502);
        }
    }
    catch (error) {
        if (error instanceof ArenaStreamError) {
            throw new ArenaClientError("invalid_stream", "Browser relay returned an invalid evaluation stream", 502);
        }
        throw error;
    }
}
export async function* streamBrowserEvaluation(service, ownerId, content, signal) {
    const capture = await arenaBrowserRelay(service).request(ownerId, content, { allowSideEffects: true, signal });
    yield* decodedFrames(capture.frames, signal);
}
export async function evaluateBrowserEvaluation(service, ownerId, content, signal) {
    const capture = await arenaBrowserRelay(service).request(ownerId, content, { allowSideEffects: true, signal });
    const channels = {
        a: { text: "", finishReason: "", metadata: {} },
        b: { text: "", finishReason: "", metadata: {} },
    };
    const events = [];
    for await (const frame of decodedFrames(capture.frames, signal)) {
        const channel = channels[frame.channel];
        if (frame.type === "text")
            channel.text += frame.text;
        else if (frame.type === "finish") {
            channel.finishReason = frame.finishReason;
            channel.metadata = frame.metadata;
        }
        else
            events.push(frame);
    }
    return { id: capture.id, channels, events };
}
//# sourceMappingURL=arena-browser-gateway.js.map