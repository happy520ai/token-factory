import { createServer } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { relayResponses, RelayFailure } from "./reliable-responses.js";
import { chatToResponses, ChatStreamEncoder, isReliableModel, responseToChat } from "./reliable-protocol.js";
const BODY_LIMIT = 20 * 1024 * 1024;
const HOP_HEADERS = new Set(["host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "accept-encoding"]);
function tokenAllowed(request, tokens) {
    const auth = request.headers.authorization;
    const key = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : String(request.headers["x-api-key"] ?? "");
    return tokens.some((token) => {
        const a = Buffer.from(token);
        const b = Buffer.from(key);
        return a.length === b.length && timingSafeEqual(a, b);
    });
}
function headersFor(request) {
    const headers = new Headers();
    for (const [key, value] of Object.entries(request.headers)) {
        if (value == null || HOP_HEADERS.has(key.toLowerCase()))
            continue;
        headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
    }
    headers.set("accept-encoding", "identity");
    return headers;
}
async function readBody(request) {
    const chunks = [];
    let length = 0;
    for await (const chunk of request) {
        length += chunk.length;
        if (length > BODY_LIMIT)
            throw new RelayFailure("Request body exceeds 20 MiB", "request_too_large", 413, false);
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}
async function write(response, data, signal) {
    signal.throwIfAborted();
    if (response.destroyed || response.writableEnded)
        throw new Error("Client disconnected");
    if (response.write(data))
        return;
    await new Promise((resolve, reject) => {
        const cleanup = () => {
            response.off("drain", done);
            response.off("close", closed);
            response.off("error", failed);
            signal.removeEventListener("abort", closed);
        };
        const done = () => { cleanup(); resolve(); };
        const closed = () => { cleanup(); reject(new Error("Client disconnected")); };
        const failed = (error) => { cleanup(); reject(error); };
        response.once("drain", done);
        response.once("close", closed);
        response.once("error", failed);
        signal.addEventListener("abort", closed, { once: true });
        if (signal.aborted || response.destroyed)
            closed();
    });
}
/** A loopback front relay: the existing authenticated account pool stays upstream. */
export async function startReliableGateway(options) {
    if (!options.tokens.length || options.tokens.some((token) => token.length < 12))
        throw new Error("Reliable gateway needs explicit platform tokens");
    const upstream = new URL(options.upstreamBase);
    if (upstream.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(upstream.hostname)) {
        throw new Error("Reliable gateway upstream must be a loopback HTTP service");
    }
    const send = options.fetch ?? fetch;
    const matchesReliable = options.isReliable ?? isReliableModel;
    const controllers = new Set();
    const server = createServer((request, response) => { void handle(request, response); });
    server.requestTimeout = 0;
    server.timeout = 0;
    server.headersTimeout = 30_000;
    const handle = async (request, response) => {
        const controller = new AbortController();
        controllers.add(controller);
        const { signal } = controller;
        const id = randomUUID();
        let heartbeat;
        let reliable = false;
        let streaming = false;
        let completed = false;
        let model = "";
        let responseId = `resp_relay_${id.replaceAll("-", "")}`;
        let sequence = 0;
        const close = () => { if (!completed)
            controller.abort(new Error("Client disconnected")); };
        response.on("close", close);
        request.on("aborted", close);
        response.on("error", close);
        const json = (status, payload) => {
            response.writeHead(status, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
            response.end(JSON.stringify(payload));
        };
        try {
            const path = (request.url ?? "").split("?")[0];
            if (path === "/healthz" && request.method === "GET") {
                json(200, { ok: true, service: "xingchi-reliable-gateway", retryLimit: null, textContinuation: true, active: controllers.size - 1 });
                completed = true;
                return;
            }
            if (!path?.startsWith("/gw/")) {
                json(404, { error: { message: "Not found" } });
                completed = true;
                return;
            }
            if (!tokenAllowed(request, options.tokens)) {
                json(401, { error: { message: "Missing or invalid platform token", code: "invalid_api_key" } });
                completed = true;
                return;
            }
            const body = await readBody(request);
            let parsed = null;
            if (body.length && String(request.headers["content-type"]).includes("json")) {
                try {
                    parsed = JSON.parse(body.toString("utf8"));
                }
                catch {
                    throw new RelayFailure("Request body is not valid JSON", "invalid_json", 400, false);
                }
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
                    throw new RelayFailure("Expected JSON object", "invalid_json", 400, false);
            }
            reliable = request.method === "POST" && ["/gw/v1/chat/completions", "/gw/v1/responses"].includes(path) && matchesReliable(parsed?.model);
            const headers = headersFor(request);
            if (!reliable) {
                const target = `${upstream.origin}${request.url}`;
                const upstreamResponse = await send(target, { method: request.method, headers, body: ["GET", "HEAD"].includes(request.method ?? "") ? undefined : new Uint8Array(body), signal });
                const outHeaders = { "access-control-allow-origin": "*" };
                upstreamResponse.headers.forEach((value, key) => { if (!HOP_HEADERS.has(key) && key !== "content-encoding")
                    outHeaders[key] = value; });
                response.writeHead(upstreamResponse.status, outHeaders);
                if (upstreamResponse.body) {
                    const reader = upstreamResponse.body.getReader();
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done)
                                break;
                            await write(response, value, signal);
                        }
                    }
                    finally {
                        await reader.cancel().catch(() => { });
                        reader.releaseLock();
                    }
                }
                completed = true;
                response.end();
                return;
            }
            const input = parsed;
            model = String(input.model);
            streaming = input.stream === true;
            const chat = path === "/gw/v1/chat/completions";
            const payload = chat ? chatToResponses(input) : { ...input, model: "pool/xingchi-gpt-6.1-sol", stream: true, store: false };
            const encoder = new ChatStreamEncoder(model);
            headers.set("content-type", "application/json");
            // Keep the same session key across attempts. Account choice remains the
            // engine's job; no API key or upstream account bypass lives in this relay.
            if (!headers.has("x-session-id")) {
                const head = Array.isArray(input.messages) ? input.messages.slice(0, 2) : Array.isArray(input.input) ? input.input.slice(0, 2) : input.input;
                const session = createHash("sha256").update(JSON.stringify(head ?? id).slice(0, 8192)).digest("hex").slice(0, 16);
                headers.set("x-session-id", session);
            }
            if (streaming) {
                response.writeHead(200, {
                    "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform",
                    "connection": "keep-alive", "x-accel-buffering": "no", "access-control-allow-origin": "*",
                });
                response.flushHeaders();
                response.socket?.setNoDelay(true);
                heartbeat = setInterval(() => {
                    if (!response.destroyed && !response.writableEnded && response.writableLength < 64 * 1024)
                        response.write(": reliable-gateway keepalive\n\n");
                }, options.heartbeatMs ?? 10_000);
                heartbeat.unref();
            }
            const result = await relayResponses(payload, {
                ...options.relay,
                signal,
                fetchAttempt: async (attempt, outerSignal) => {
                    const attemptController = new AbortController();
                    const combined = AbortSignal.any([outerSignal, attemptController.signal]);
                    const timer = setTimeout(() => attemptController.abort(new Error("Upstream attempt timed out")), options.attemptTimeoutMs ?? 14 * 60_000);
                    let idle;
                    const resetIdle = () => {
                        if (idle)
                            clearTimeout(idle);
                        idle = setTimeout(() => attemptController.abort(new Error("Upstream response stream timed out")), options.idleTimeoutMs ?? 300_000);
                    };
                    const cleanup = () => { clearTimeout(timer); if (idle)
                        clearTimeout(idle); };
                    try {
                        const upstreamResponse = await send(`${upstream.origin}/gw/v1/responses`, {
                            method: "POST", headers, body: JSON.stringify(attempt), signal: combined,
                        });
                        if (!upstreamResponse.body) {
                            cleanup();
                            return upstreamResponse;
                        }
                        const reader = upstreamResponse.body.getReader();
                        resetIdle();
                        const abort = () => { void reader.cancel().catch(() => { }); };
                        combined.addEventListener("abort", abort, { once: true });
                        const finish = () => { cleanup(); combined.removeEventListener("abort", abort); };
                        const stream = new ReadableStream({
                            async pull(target) {
                                try {
                                    combined.throwIfAborted();
                                    const { done, value } = await reader.read();
                                    combined.throwIfAborted();
                                    if (done) {
                                        finish();
                                        target.close();
                                    }
                                    else {
                                        resetIdle();
                                        target.enqueue(value);
                                    }
                                }
                                catch (error) {
                                    finish();
                                    target.error(error);
                                }
                            },
                            async cancel() { finish(); await reader.cancel().catch(() => { }); },
                        });
                        return new Response(stream, { status: upstreamResponse.status, statusText: upstreamResponse.statusText, headers: upstreamResponse.headers });
                    }
                    catch (error) {
                        cleanup();
                        throw error;
                    }
                },
                emit: async (event) => {
                    if (event.response?.id)
                        responseId = String(event.response.id);
                    sequence = Math.max(sequence, Number(event.sequence_number ?? 0) + 1);
                    if (!streaming)
                        return;
                    if (chat) {
                        for (const chunk of encoder.push(event))
                            await write(response, `data: ${JSON.stringify(chunk)}\n\n`, signal);
                    }
                    else
                        await write(response, `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`, signal);
                },
                onRecovery: (event) => options.log?.({ event: "recovery", requestId: id, model, ...event }),
            });
            if (streaming) {
                if (chat)
                    await write(response, "data: [DONE]\n\n", signal);
                completed = true;
                response.end();
            }
            else {
                json(200, chat ? responseToChat(result, model) : result);
                completed = true;
            }
            options.log?.({ event: "completed", requestId: id, model });
        }
        catch (error) {
            if (signal.aborted || response.destroyed)
                return;
            const known = error instanceof RelayFailure ? error : new RelayFailure("Reliable gateway request failed", "relay_error", 502, false);
            options.log?.({ event: "failed", requestId: id, model, code: known.code, status: known.status });
            if (response.headersSent && reliable && streaming) {
                const payload = { message: known.message, type: "upstream_error", code: known.code };
                try {
                    if ((request.url ?? "").startsWith("/gw/v1/chat/completions")) {
                        await write(response, `data: ${JSON.stringify({ error: payload })}\n\ndata: [DONE]\n\n`, signal);
                    }
                    else {
                        const event = { type: "response.failed", sequence_number: sequence, response: { id: responseId, object: "response", status: "failed", error: payload, output: [] } };
                        await write(response, `event: response.failed\ndata: ${JSON.stringify(event)}\n\n`, signal);
                    }
                    completed = true;
                    response.end();
                }
                catch {
                    response.destroy();
                }
            }
            else if (!response.headersSent) {
                json(known.status, { error: { message: known.message, type: "invalid_request_error", code: known.code } });
                completed = true;
            }
            else
                response.destroy();
        }
        finally {
            if (heartbeat)
                clearInterval(heartbeat);
            response.off("close", close);
            request.off("aborted", close);
            response.off("error", close);
            controller.abort();
            controllers.delete(controller);
        }
    };
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port ?? 8481, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    return {
        server,
        address: `http://127.0.0.1:${typeof address === "object" && address ? address.port : options.port}`,
        async close() {
            for (const controller of controllers)
                controller.abort(new Error("Reliable gateway stopped"));
            server.closeAllConnections();
            await new Promise((resolve) => server.close(() => resolve()));
        },
    };
}
//# sourceMappingURL=reliable-gateway.js.map