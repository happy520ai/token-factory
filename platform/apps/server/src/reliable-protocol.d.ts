import { type JsonObject } from "./reliable-responses.js";
/**
 * Chat Completions -> Responses protocol adapter, kept for the Xingchi relay
 * that no longer has a model to serve.
 *
 * The Xingchi provider was deleted on 2026-11-21 after the site disabled the
 * accounts, so the relay has nothing left to recover: every request it sees
 * now belongs to some other model and is proxied through untouched. The
 * conversion below stays because it is still the reference for how a chat
 * request maps onto Responses, but no model routes into it.
 */
export declare const RELIABLE_MODEL = "pool/xingchi-gpt-6.1-sol";
/** Only the two spellings the platform exposes for the Xingchi pool. */
export declare function isReliableModel(model: unknown): boolean;
/**
 * Convert a chat.completions request into the canonical Responses request.
 * The input object is never mutated. Unsupported chat features are rejected
 * with a 400 instead of being silently downgraded.
 */
export declare function chatToResponses(chat: JsonObject): JsonObject;
/** Convert a completed Responses object into a chat.completion. */
export declare function responseToChat(response: JsonObject, model: string): JsonObject;
/**
 * Incremental encoder for the canonical Responses event stream. It emits
 * OpenAI chat.completion.chunk objects and never writes [DONE] (the HTTP layer
 * owns the terminator). Recovery/retry bookkeeping stays out of the output.
 */
export declare class ChatStreamEncoder {
    private readonly model;
    private id;
    private created;
    private roleSent;
    private finishSent;
    private toolCount;
    private readonly toolIndexByOutput;
    private readonly toolIndexByItemId;
    private usage;
    constructor(model: string);
    push(event: JsonObject): JsonObject[];
    private captureEnvelope;
    private ensureRole;
    private toolIndexFor;
    private chunk;
}
