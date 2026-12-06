import { randomBytes } from "node:crypto";
import { ArenaClientError, } from "@coding-hub/engines";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { ArenaBrowserRelayError } from "./arena-browser-relay.js";
import { evaluateBrowserEvaluation, handleArenaBrowserGateway, streamBrowserEvaluation } from "./arena-browser-gateway.js";
/**
 * Direct Arena evaluation gateway. Arena is an upstream webdev evaluation, not
 * a supervised engine: it has no accounts, no catalyst failover and no stored
 * credentials. The caller supplies cookie / cx / recaptcha on every request;
 * nothing here persists, refreshes or logs them.
 *
 * Routing is strictly explicit: the `/gw/arena/*` namespace and chat models
 * `arena/a` / `arena/b`. Anything else returns `false` so the normal gateway
 * keeps its behaviour untouched.
 */
const ARENA_MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const ARENA_EVALUATION_MODEL = "arena/evaluation";
/** Describes the protocol to callers without making a single outbound request. */
const CAPABILITIES = {
    protocol: {
        kind: "arena-evaluation-line-protocol",
        notSse: true,
        channels: ["a", "b"],
        frameSyntax: "<channel><code>:<json>",
        codes: { "0": "text", "2": "data", "9": "tool-call", a: "tool-result", d: "finish" },
        frameTypes: ["text", "data", "tool-call", "tool-result", "finish", "unknown"],
        completion: "both channels must emit a finish frame",
    },
    sideEffects: {
        required: true,
        flag: "allowSideEffects",
        note: "Arena webdev can deploy projects; every request must explicitly set allowSideEffects: true",
        toolCallsAreNeverExecutedLocally: true,
    },
    materials: {
        input: ["id", "userMessageId", "modelAMessageId", "modelBMessageId", "userMessage.content"],
        session: ["cookie", "cx", "recaptchaV3Token"],
        cxShape: "opaque string | object | array; its JSON shape is preserved",
        ids: "four distinct UUIDs",
        note: "session materials are supplied per request and are never persisted or refreshed",
    },
    endpoints: {
        capabilities: "GET /gw/arena/capabilities",
        evaluations: "POST /gw/arena/evaluations",
        chat: "POST /gw/v1/chat/completions with model arena/a or arena/b",
    },
    browserRelay: {
        transport: "browser",
        localOnly: true,
        connect: "POST /gw/arena/browser/connect with a platform token",
        status: "GET /gw/arena/browser/status with the same platform token",
        workersUseScopedEphemeralTokens: true,
        requiresVisiblePerRequestConfirmation: true,
        websiteCredentialsStayInBrowser: true,
        liveVerificationPerformed: false,
        note: "Responses are buffered in the browser before gateway SSE delivery; no automatic submission or retries",
    },
    limits: { requestBytes: ARENA_MAX_REQUEST_BYTES },
};
function fail(status, code, message) {
    return { status, code, message };
}
function asRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value
        : null;
}
function firstUnknown(record, allowed) {
    const set = new Set(allowed);
    return Object.keys(record).find((key) => !set.has(key)) ?? null;
}
function readMaterials(body, options) {
    const record = asRecord(body);
    if (!record)
        return fail(400, "invalid_request", "Arena request body must be an object");
    const unknown = firstUnknown(record, options.allowedKeys);
    if (unknown)
        return fail(400, "unsupported_parameter", `Unsupported parameter: ${unknown}`);
    if (record.allowSideEffects !== true) {
        return fail(400, "side_effects_not_allowed", "Arena webdev can deploy projects; allowSideEffects must be true");
    }
    if (record.transport !== undefined && record.transport !== "direct" && record.transport !== "browser") {
        return fail(400, "invalid_request", "Arena transport must be direct or browser");
    }
    let content = options.content;
    if (content === undefined) {
        const userMessage = asRecord(record.userMessage);
        if (!userMessage)
            return fail(400, "invalid_request", "userMessage is required");
        const messageUnknown = firstUnknown(userMessage, ["content"]);
        if (messageUnknown)
            return fail(400, "unsupported_parameter", `Unsupported userMessage field: ${messageUnknown}`);
        if (typeof userMessage.content !== "string")
            return fail(400, "invalid_request", "userMessage.content must be text");
        content = userMessage.content;
    }
    if (!content.trim() || content.length > 100_000) {
        return fail(400, "invalid_request", "Arena content must contain between 1 and 100000 characters");
    }
    if (record.transport === "browser") {
        const allowed = options.content === undefined
            ? ["transport", "allowSideEffects", "userMessage", "stream"]
            : ["transport", "allowSideEffects"];
        if (firstUnknown(record, allowed)) {
            return fail(400, "unsupported_parameter", "Browser relay does not accept website credentials or message IDs");
        }
        return { transport: "browser", content };
    }
    const session = asRecord(record.session);
    if (!session)
        return fail(400, "invalid_request", "body.arena.session is required");
    const sessionUnknown = firstUnknown(session, ["cookie", "cx", "recaptchaV3Token"]);
    if (sessionUnknown)
        return fail(400, "unsupported_parameter", `Unsupported session field: ${sessionUnknown}`);
    if (typeof session.cookie !== "string" || typeof session.recaptchaV3Token !== "string") {
        return fail(400, "invalid_request", "session.cookie and session.recaptchaV3Token must be strings");
    }
    const cx = session.cx;
    if (!(typeof cx === "string" || (cx !== null && typeof cx === "object"))) {
        return fail(400, "invalid_request", "session.cx must be a string, object or array");
    }
    return {
        transport: "direct",
        input: {
            id: record.id,
            userMessageId: record.userMessageId,
            modelAMessageId: record.modelAMessageId,
            modelBMessageId: record.modelBMessageId,
            userMessage: { content },
        },
        session: { cookie: session.cookie, cx: cx, recaptchaV3Token: session.recaptchaV3Token },
    };
}
function evaluateMaterials(service, ownerId, materials, options) {
    return materials.transport === "browser"
        ? evaluateBrowserEvaluation(service, ownerId, materials.content, options.signal)
        : service.arenaClient.evaluate(materials.input, materials.session, options);
}
function streamMaterials(service, ownerId, materials, options) {
    return materials.transport === "browser"
        ? streamBrowserEvaluation(service, ownerId, materials.content, options.signal)
        : service.arenaClient.stream(materials.input, materials.session, options);
}
/** ArenaClientError messages are deliberately sanitised; never echo raw bodies. */
function safeError(error) {
    if (error instanceof ArenaClientError || error instanceof ArenaBrowserRelayError) {
        return { status: error.status, code: error.code, message: error.message };
    }
    return { status: 502, code: "upstream_error", message: "Arena evaluation failed" };
}
/**
 * Only the two well-understood reasons map to OpenAI. `error` and any unknown
 * reason must NOT become a successful `stop` — callers treat that as a complete
 * answer. They are surfaced in arena metadata and reported as a failure.
 */
function openAIFinish(reason) {
    return reason === "length" ? "length" : "stop";
}
function isSuccessFinish(reason) {
    return reason === "stop" || reason === "length";
}
/** Arena metadata carries only finish reasons and the side-effect flag, never credentials. */
function arenaMeta(finishReasons) {
    return {
        sideEffectsAllowed: true,
        channels: {
            a: { finishReason: finishReasons.a },
            b: { finishReason: finishReasons.b },
        },
    };
}
/** A failure derived from an upstream finish reason, without echoing its raw value. */
function finishFailure(reasons) {
    const failing = [reasons.a, reasons.b].find((reason) => !isSuccessFinish(reason));
    const isError = failing === "error";
    // finishReason is an arbitrary upstream string, never echo it into an error:
    // the raw value is already preserved in the inert `arena.frame` event.
    const code = isError ? "upstream_error" : "unsupported_finish_reason";
    const message = isError
        ? "Arena evaluation failed: upstream reported an error finish reason"
        : "Arena evaluation finished with an unsupported finish reason";
    return { status: 502, code, message };
}
/** Release the upstream as soon as the client goes away, with a socket poll fallback. */
function attachCancel(reply, controller) {
    const onClose = () => controller.abort();
    reply.raw.on("close", onClose);
    const watchdog = setInterval(() => {
        if (reply.raw.destroyed)
            onClose();
    }, 500);
    watchdog.unref?.();
    return () => {
        clearInterval(watchdog);
        reply.raw.off("close", onClose);
    };
}
function sseWriter(reply) {
    return async (event, data) => {
        // A destroyed socket will never emit drain/close again; don't wait forever.
        if (reply.raw.destroyed)
            return false;
        const prefix = event === "message" ? "" : `event: ${event}\n`;
        const chunk = `${prefix}data: ${data}\n\n`;
        if (!reply.raw.write(chunk)) {
            await new Promise((resolve) => {
                const finish = () => {
                    reply.raw.off("drain", finish);
                    reply.raw.off("close", finish);
                    resolve();
                };
                reply.raw.once("drain", finish);
                reply.raw.once("close", finish);
            });
        }
        return !reply.raw.destroyed;
    };
}
function startSse(reply) {
    reply.hijack();
    reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "access-control-allow-origin": "*",
    });
    reply.raw.socket?.setNoDelay(true);
}
/**
 * Returns `true` when this request belongs to Arena (and was fully handled),
 * `false` when the ordinary gateway should take over.
 */
export async function handleArenaGateway(request, reply, service) {
    const endpoint = gatewayEndpoint(request);
    const arenaNamespace = endpoint === "/arena" || endpoint.startsWith("/arena/");
    const isChat = endpoint === "/v1/chat/completions" && request.method === "POST";
    if (!arenaNamespace && !isChat)
        return false;
    if (arenaNamespace && await handleArenaBrowserGateway(request, reply, service))
        return true;
    const bodyBytes = rawBody(request);
    let parsed = null;
    let parseFailed = false;
    if (arenaNamespace ? request.method === "POST" : isChat) {
        try {
            parsed = bodyBytes.length ? JSON.parse(bodyBytes.toString("utf8")) : {};
        }
        catch {
            parseFailed = true;
        }
    }
    const requestedModel = typeof parsed?.model === "string" ? parsed.model : "";
    const chatChannel = requestedModel === "arena/a" ? "a" : requestedModel === "arena/b" ? "b" : null;
    const arenaChat = isChat && (chatChannel !== null || requestedModel.startsWith("arena/"));
    // A chat completion whose model is not in the Arena namespace is untouched.
    if (isChat && !arenaChat)
        return false;
    // Auth always precedes validation, including for unknown Arena paths.
    // Reuse gateway token authentication; an admin session cookie is not a
    // substitute for a gateway credential on these direct-upstream routes.
    const principal = authenticateGateway(request, service);
    if (!principal || principal.via !== "token") {
        gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
        return true;
    }
    const started = Date.now();
    const record = (status, model, stream) => {
        service.store.recordGatewayRequest({
            ts: started,
            tokenId: principal.id,
            engine: "direct",
            model,
            status,
            ms: Date.now() - started,
            stream,
        });
    };
    const failRequest = (failure, model = ARENA_EVALUATION_MODEL) => {
        gatewayError(reply, failure.status, failure.message, failure.code);
        record(failure.status, model, false);
    };
    const aborted = (controller) => controller.signal.aborted || reply.raw.destroyed;
    if (bodyBytes.length > ARENA_MAX_REQUEST_BYTES) {
        failRequest(fail(413, "request_too_large", "Arena request body exceeds the 2 MiB limit"));
        return true;
    }
    if (arenaNamespace && endpoint === "/arena/capabilities" && request.method === "GET") {
        reply.send(CAPABILITIES);
        return true;
    }
    if (arenaNamespace && endpoint === "/arena/evaluations" && request.method === "POST") {
        if (parseFailed) {
            failRequest(fail(400, "invalid_json", "Request body is not valid JSON"));
            return true;
        }
        const materials = readMaterials(parsed, {
            allowedKeys: [
                "id", "userMessageId", "modelAMessageId", "modelBMessageId",
                "userMessage", "session", "allowSideEffects", "stream", "transport",
            ],
        });
        if ("status" in materials) {
            failRequest(materials);
            return true;
        }
        const stream = parsed?.stream === true;
        if (parsed?.stream !== undefined && typeof parsed.stream !== "boolean") {
            failRequest(fail(400, "unsupported_parameter", "stream must be a boolean"));
            return true;
        }
        const controller = new AbortController();
        const cleanup = attachCancel(reply, controller);
        if (!stream) {
            let status = 200;
            try {
                const result = await evaluateMaterials(service, principal.id, materials, {
                    allowSideEffects: true,
                    signal: controller.signal,
                });
                if (aborted(controller))
                    status = 499;
                else
                    reply.send(result);
            }
            catch (error) {
                if (aborted(controller))
                    status = 499;
                else {
                    const failure = safeError(error);
                    status = failure.status;
                    gatewayError(reply, failure.status, failure.message, failure.code);
                }
            }
            finally {
                cleanup();
                record(status, ARENA_EVALUATION_MODEL, false);
            }
            return true;
        }
        startSse(reply);
        const write = sseWriter(reply);
        let status = 200;
        let clientAborted = false;
        try {
            for await (const frame of streamMaterials(service, principal.id, materials, {
                allowSideEffects: true,
                signal: controller.signal,
            })) {
                if (aborted(controller)) {
                    clientAborted = true;
                    break;
                }
                if (!(await write("arena.frame", JSON.stringify(frame)))) {
                    clientAborted = true;
                    break;
                }
            }
            // [DONE] is only emitted after ArenaClient verified both channels finished.
            if (!clientAborted)
                await write("complete", "[DONE]");
        }
        catch (error) {
            if (aborted(controller))
                clientAborted = true;
            else {
                const failure = safeError(error);
                status = failure.status;
                service.logger.warn("arena", `evaluation stream ${failure.code} ${failure.status}`);
                await write("error", JSON.stringify({ code: failure.code, message: failure.message }));
            }
        }
        finally {
            cleanup();
            record(clientAborted ? 499 : status, ARENA_EVALUATION_MODEL, true);
            if (!reply.raw.destroyed)
                reply.raw.end();
        }
        return true;
    }
    if (arenaNamespace) {
        failRequest(fail(404, "not_found", "Unknown Arena endpoint"));
        return true;
    }
    // ── /gw/v1/chat/completions with an explicit arena/ model ─────────────
    const model = requestedModel;
    if (chatChannel === null) {
        // Never echo or record the arbitrary user-supplied model string.
        failRequest(fail(400, "unsupported_model", "Arena supports only arena/a and arena/b"), "arena/unsupported");
        return true;
    }
    if (parseFailed) {
        failRequest(fail(400, "invalid_json", "Request body is not valid JSON"), model);
        return true;
    }
    const topUnknown = firstUnknown(parsed ?? {}, ["model", "messages", "stream", "arena"]);
    if (topUnknown) {
        failRequest(fail(400, "unsupported_parameter", `Unsupported parameter: ${topUnknown}`), model);
        return true;
    }
    if (parsed?.stream !== undefined && typeof parsed.stream !== "boolean") {
        failRequest(fail(400, "unsupported_parameter", "stream must be a boolean"), model);
        return true;
    }
    const messages = parsed?.messages;
    if (!Array.isArray(messages) || messages.length !== 1) {
        failRequest(fail(400, "invalid_request", "Arena chat requires exactly one user message"), model);
        return true;
    }
    const message = asRecord(messages[0]);
    if (!message || message.role !== "user" || typeof message.content !== "string") {
        failRequest(fail(400, "invalid_request", "The message must be a single user message with text content"), model);
        return true;
    }
    const messageUnknown = firstUnknown(message, ["role", "content"]);
    if (messageUnknown) {
        failRequest(fail(400, "unsupported_parameter", `Unsupported message field: ${messageUnknown}`), model);
        return true;
    }
    const materials = readMaterials(parsed?.arena, {
        allowedKeys: ["id", "userMessageId", "modelAMessageId", "modelBMessageId", "session", "allowSideEffects", "transport"],
        content: message.content,
    });
    if ("status" in materials) {
        failRequest(materials, model);
        return true;
    }
    const channel = chatChannel;
    const controller = new AbortController();
    const cleanup = attachCancel(reply, controller);
    if (parsed?.stream !== true) {
        let status = 200;
        try {
            const result = await evaluateMaterials(service, principal.id, materials, {
                allowSideEffects: true,
                signal: controller.signal,
            });
            const reasons = { a: result.channels.a.finishReason, b: result.channels.b.finishReason };
            if (aborted(controller))
                status = 499;
            else if (!isSuccessFinish(reasons[channel]) || !isSuccessFinish(reasons.a) || !isSuccessFinish(reasons.b)) {
                // An error or unknown finish is never reported as a successful answer.
                const failure = finishFailure(reasons);
                status = failure.status;
                gatewayError(reply, failure.status, failure.message, failure.code);
            }
            else {
                const text = result.channels[channel].text;
                reply.send({
                    id: `chatcmpl-${randomBytes(8).toString("hex")}`,
                    object: "chat.completion",
                    created: Math.floor(Date.now() / 1000),
                    model,
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: text },
                            finish_reason: openAIFinish(result.channels[channel].finishReason),
                        },
                    ],
                    arena: arenaMeta(reasons),
                });
            }
        }
        catch (error) {
            if (aborted(controller))
                status = 499;
            else {
                const failure = safeError(error);
                status = failure.status;
                gatewayError(reply, failure.status, failure.message, failure.code);
            }
        }
        finally {
            cleanup();
            record(status, model, false);
        }
        return true;
    }
    startSse(reply);
    const write = sseWriter(reply);
    const chatId = `chatcmpl-${randomBytes(8).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);
    const chunk = (delta, finishReason) => JSON.stringify({
        id: chatId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
    const finishReasons = { a: "", b: "" };
    let status = 200;
    let clientAborted = false;
    try {
        // Tool/data/unknown frames are surfaced as inert arena.frame events; they
        // are never translated into executable OpenAI tool_calls.
        for await (const frame of streamMaterials(service, principal.id, materials, {
            allowSideEffects: true,
            signal: controller.signal,
        })) {
            if (aborted(controller)) {
                clientAborted = true;
                break;
            }
            if (frame.type === "finish")
                finishReasons[frame.channel] = frame.finishReason;
            if (frame.channel === channel && frame.type === "text") {
                if (!(await write("message", chunk({ content: frame.text }, null)))) {
                    clientAborted = true;
                    break;
                }
            }
            else if (!(await write("arena.frame", JSON.stringify(frame)))) {
                clientAborted = true;
                break;
            }
        }
        // Both channels were verified complete by ArenaClient; an error or unknown
        // finish reason is reported as a failure instead of a successful stop.
        if (!clientAborted) {
            if (!isSuccessFinish(finishReasons[channel]) || !isSuccessFinish(finishReasons.a) || !isSuccessFinish(finishReasons.b)) {
                const failure = finishFailure(finishReasons);
                status = failure.status;
                service.logger.warn("arena", `chat stream ${failure.code} ${failure.status}`);
                await write("error", JSON.stringify({ code: failure.code, message: failure.message }));
            }
            else {
                await write("message", JSON.stringify({
                    ...JSON.parse(chunk({}, openAIFinish(finishReasons[channel]))),
                    arena: arenaMeta(finishReasons),
                }));
                await write("message", "[DONE]");
            }
        }
    }
    catch (error) {
        if (aborted(controller))
            clientAborted = true;
        else {
            const failure = safeError(error);
            status = failure.status;
            service.logger.warn("arena", `chat stream ${failure.code} ${failure.status}`);
            await write("error", JSON.stringify({ code: failure.code, message: failure.message }));
        }
    }
    finally {
        cleanup();
        record(clientAborted ? 499 : status, model, true);
        if (!reply.raw.destroyed)
            reply.raw.end();
    }
    return true;
}
//# sourceMappingURL=arena-gateway.js.map