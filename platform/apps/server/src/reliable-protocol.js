import { randomUUID } from "node:crypto";
import { RelayFailure } from "./reliable-responses.js";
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
export const RELIABLE_MODEL = "pool/xingchi-gpt-6.1-sol";
/**
 * Empty on purpose. The pool entry this used to name is gone, and the relay
 * never learned that a 404 is permanent — the Chinese `model_not_found` body
 * misses PERMANENT_ERROR, so a request for the retired model was retried
 * forever with backoff. That retry storm is what the site's risk control
 * would have seen as abuse, so the relay must not match anything again until
 * a model is deliberately re-added here *and* the error classifier handles
 * a retired model as permanent.
 */
const RELIABLE_MODELS = new Set([]);
function badRequest(message, code = "invalid_request_error") {
    throw new RelayFailure(message, code, 400, false);
}
function isObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.length > 0;
}
/** Only the two spellings the platform exposes for the Xingchi pool. */
export function isReliableModel(model) {
    return typeof model === "string" && RELIABLE_MODELS.has(model.trim().toLowerCase());
}
function convertImage(part, at) {
    const source = part.image_url;
    const url = isObject(source) ? source.url : source;
    if (!isNonEmptyString(url))
        badRequest(`${at}.image_url must be a non-empty URL string`);
    const image = { type: "input_image", image_url: url };
    const detail = isObject(source) ? source.detail : undefined;
    if (typeof detail === "string" && detail)
        image.detail = detail;
    return image;
}
/**
 * Chat content parts -> Responses input/output parts. Assistant text uses
 * output_text; every other role uses input_text. Reasoning/thinking parts are
 * dropped on the floor rather than being forged into public text.
 */
function convertContent(content, at, assistant) {
    const textType = assistant ? "output_text" : "input_text";
    if (content == null)
        return [];
    if (typeof content === "string")
        return content ? [{ type: textType, text: content }] : [];
    if (!Array.isArray(content))
        badRequest(`${at} must be a string or an array of content parts`);
    const parts = [];
    for (let index = 0; index < content.length; index += 1) {
        const part = content[index];
        const partAt = `${at}[${index}]`;
        if (!isObject(part))
            badRequest(`${partAt} must be an object`);
        const type = part.type;
        if (type === "text" || type === textType) {
            if (typeof part.text !== "string")
                badRequest(`${partAt}.text must be a string`);
            parts.push({ type: textType, text: part.text });
        }
        else if (type === "image_url" || type === "input_image") {
            parts.push(convertImage(part, partAt));
        }
        else if (type === "reasoning" || type === "thinking") {
            continue;
        }
        else {
            badRequest(`${partAt} has unsupported content part type '${String(type)}'`);
        }
    }
    return parts;
}
function convertToolOutput(content, at) {
    if (content == null)
        return "";
    if (typeof content === "string")
        return content;
    if (!Array.isArray(content))
        badRequest(`${at} must be a string or an array of content parts`);
    const parts = [];
    for (let index = 0; index < content.length; index += 1) {
        const part = content[index];
        const partAt = `${at}[${index}]`;
        if (!isObject(part))
            badRequest(`${partAt} must be an object`);
        const type = part.type;
        if (type === "text" || type === "input_text") {
            if (typeof part.text !== "string")
                badRequest(`${partAt}.text must be a string`);
            parts.push({ type: "input_text", text: part.text });
        }
        else if (type === "image_url" || type === "input_image") {
            parts.push(convertImage(part, partAt));
        }
        else {
            badRequest(`${partAt} has unsupported tool output part type '${String(type)}'`);
        }
    }
    return parts;
}
function convertArguments(value, at) {
    if (typeof value === "string")
        return value;
    if (isObject(value) || Array.isArray(value)) {
        try {
            return JSON.stringify(value) ?? "{}";
        }
        catch {
            badRequest(`${at} must be a JSON-serializable string`);
        }
    }
    badRequest(`${at} must be a JSON string`);
}
function convertMessages(messages) {
    if (!Array.isArray(messages))
        badRequest("messages must be an array");
    const input = [];
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        const at = `messages[${index}]`;
        if (!isObject(message))
            badRequest(`${at} must be an object`);
        const role = message.role;
        const name = isNonEmptyString(message.name) ? message.name : null;
        if (role === "system" || role === "developer" || role === "user") {
            const item = { role, content: convertContent(message.content, `${at}.content`, false) };
            if (name)
                item.name = name;
            input.push(item);
        }
        else if (role === "assistant") {
            const content = convertContent(message.content, `${at}.content`, true);
            if (content.length) {
                const item = { role: "assistant", content };
                if (name)
                    item.name = name;
                input.push(item);
            }
            // reasoning_content is intentionally ignored: it is not public text.
            // Tool calls are never dropped, even when reasoning is present.
            if (message.tool_calls != null) {
                if (!Array.isArray(message.tool_calls))
                    badRequest(`${at}.tool_calls must be an array`);
                for (let callIndex = 0; callIndex < message.tool_calls.length; callIndex += 1) {
                    const call = message.tool_calls[callIndex];
                    const callAt = `${at}.tool_calls[${callIndex}]`;
                    if (!isObject(call))
                        badRequest(`${callAt} must be an object`);
                    if (!isObject(call.function))
                        badRequest(`${callAt}.function must be an object`);
                    if (!isNonEmptyString(call.id))
                        badRequest(`${callAt}.id (call_id) must be a non-empty string`);
                    if (!isNonEmptyString(call.function.name))
                        badRequest(`${callAt}.function.name must be a non-empty string`);
                    input.push({
                        type: "function_call",
                        call_id: call.id,
                        name: call.function.name,
                        arguments: convertArguments(call.function.arguments, `${callAt}.function.arguments`),
                    });
                }
            }
        }
        else if (role === "tool") {
            if (!isNonEmptyString(message.tool_call_id))
                badRequest(`${at}.tool_call_id (call_id) must be a non-empty string`);
            input.push({
                type: "function_call_output",
                call_id: message.tool_call_id,
                output: convertToolOutput(message.content, `${at}.content`),
            });
        }
        else if (role === "function") {
            badRequest(`${at}: legacy 'function' role is not supported; use tools with role 'tool'`, "unsupported_legacy_function");
        }
        else {
            badRequest(`${at}.role '${String(role)}' is not supported`);
        }
    }
    return input;
}
function convertTools(tools) {
    if (tools == null)
        return undefined;
    if (!Array.isArray(tools))
        badRequest("tools must be an array");
    const converted = [];
    for (let index = 0; index < tools.length; index += 1) {
        const tool = tools[index];
        const at = `tools[${index}]`;
        if (!isObject(tool))
            badRequest(`${at} must be an object`);
        if (tool.type != null && tool.type !== "function")
            badRequest(`${at}: only function tools are supported`);
        if (!isObject(tool.function))
            badRequest(`${at}.function must be an object`);
        if (!isNonEmptyString(tool.function.name))
            badRequest(`${at}.function.name must be a non-empty string`);
        const item = { type: "function", name: tool.function.name };
        if (typeof tool.function.description === "string")
            item.description = tool.function.description;
        if (tool.function.parameters != null) {
            if (!isObject(tool.function.parameters))
                badRequest(`${at}.function.parameters must be a JSON schema object`);
            item.parameters = tool.function.parameters;
        }
        if (tool.function.strict != null) {
            if (typeof tool.function.strict !== "boolean")
                badRequest(`${at}.function.strict must be a boolean`);
            item.strict = tool.function.strict;
        }
        converted.push(item);
    }
    return converted;
}
function convertToolChoice(value) {
    if (value == null)
        return undefined;
    if (value === "none" || value === "auto" || value === "required")
        return value;
    if (isObject(value)) {
        if (value.type !== "function")
            badRequest("tool_choice.type must be 'function'");
        if (!isObject(value.function) || !isNonEmptyString(value.function.name))
            badRequest("tool_choice.function.name must be a non-empty string");
        return { type: "function", name: value.function.name };
    }
    badRequest("tool_choice must be 'none', 'auto', 'required', or a function selector");
}
function copyFiniteNumber(source, key, target) {
    const value = source[key];
    if (value == null)
        return;
    if (!isFiniteNumber(value))
        badRequest(`${key} must be a finite number`);
    target[key] = value;
}
/**
 * Convert a chat.completions request into the canonical Responses request.
 * The input object is never mutated. Unsupported chat features are rejected
 * with a 400 instead of being silently downgraded.
 */
export function chatToResponses(chat) {
    if (!isObject(chat))
        badRequest("chat request must be a JSON object");
    if (chat.n != null) {
        if (!isFiniteNumber(chat.n) || !Number.isInteger(chat.n))
            badRequest("n must be an integer");
        if (chat.n !== 1)
            badRequest(`n=${chat.n} is not supported; the reliable relay only returns one choice`, "unsupported_n");
    }
    if (chat.functions != null)
        badRequest("legacy 'functions' is not supported; use 'tools'", "unsupported_legacy_functions");
    if (chat.function_call != null)
        badRequest("legacy 'function_call' is not supported; use 'tool_choice'", "unsupported_legacy_function_call");
    const output = {
        model: RELIABLE_MODEL,
        input: convertMessages(chat.messages),
        stream: true,
        store: false,
    };
    const tools = convertTools(chat.tools);
    if (tools)
        output.tools = tools;
    const toolChoice = convertToolChoice(chat.tool_choice);
    if (toolChoice !== undefined)
        output.tool_choice = toolChoice;
    if (chat.parallel_tool_calls != null) {
        if (typeof chat.parallel_tool_calls !== "boolean")
            badRequest("parallel_tool_calls must be a boolean");
        output.parallel_tool_calls = chat.parallel_tool_calls;
    }
    if (chat.reasoning_effort != null) {
        if (!isNonEmptyString(chat.reasoning_effort))
            badRequest("reasoning_effort must be a non-empty string");
        output.reasoning = { ...(isObject(chat.reasoning) ? chat.reasoning : {}), effort: chat.reasoning_effort };
    }
    else if (chat.reasoning != null) {
        if (!isObject(chat.reasoning))
            badRequest("reasoning must be an object");
        output.reasoning = chat.reasoning;
    }
    const maxTokens = chat.max_completion_tokens != null ? chat.max_completion_tokens : chat.max_tokens;
    if (maxTokens != null) {
        if (!isFiniteNumber(maxTokens) || !Number.isInteger(maxTokens) || maxTokens < 1) {
            badRequest("max_completion_tokens/max_tokens must be a positive integer", "invalid_max_output_tokens");
        }
        output.max_output_tokens = maxTokens;
    }
    for (const key of ["temperature", "top_p", "frequency_penalty", "presence_penalty"]) {
        copyFiniteNumber(chat, key, output);
    }
    if (chat.stop != null) {
        if (typeof chat.stop === "string")
            output.stop = chat.stop;
        else if (Array.isArray(chat.stop) && chat.stop.every((value) => typeof value === "string"))
            output.stop = chat.stop;
        else
            badRequest("stop must be a string or an array of strings");
    }
    if (chat.seed != null) {
        if (!isFiniteNumber(chat.seed) || !Number.isInteger(chat.seed))
            badRequest("seed must be an integer");
        output.seed = chat.seed;
    }
    if (chat.metadata != null) {
        if (!isObject(chat.metadata))
            badRequest("metadata must be an object");
        output.metadata = chat.metadata;
    }
    if (chat.user != null) {
        if (typeof chat.user !== "string")
            badRequest("user must be a string");
        output.user = chat.user;
    }
    if (chat.logit_bias != null) {
        if (!isObject(chat.logit_bias))
            badRequest("logit_bias must be an object");
        output.logit_bias = chat.logit_bias;
    }
    if (chat.logprobs != null) {
        if (typeof chat.logprobs !== "boolean")
            badRequest("logprobs must be a boolean");
        output.logprobs = chat.logprobs;
    }
    if (chat.top_logprobs != null) {
        if (!isFiniteNumber(chat.top_logprobs) || !Number.isInteger(chat.top_logprobs) || chat.top_logprobs < 0 || chat.top_logprobs > 20) {
            badRequest("top_logprobs must be an integer between 0 and 20");
        }
        output.top_logprobs = chat.top_logprobs;
    }
    return output;
}
function tokenCount(value) {
    return isFiniteNumber(value) && value >= 0 ? Math.floor(value) : 0;
}
/** Responses usage -> chat.completion usage, keeping cache and reasoning counts. */
function chatUsage(source) {
    const usage = isObject(source) ? source : {};
    const inputDetails = isObject(usage.input_tokens_details) ? usage.input_tokens_details : {};
    const outputDetails = isObject(usage.output_tokens_details) ? usage.output_tokens_details : {};
    const prompt = tokenCount(usage.input_tokens);
    const completion = tokenCount(usage.output_tokens);
    return {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        // Mirrors of the Responses source names for callers that read them.
        input_tokens: prompt,
        output_tokens: completion,
        prompt_tokens_details: { cached_tokens: tokenCount(inputDetails.cached_tokens) },
        completion_tokens_details: { reasoning_tokens: tokenCount(outputDetails.reasoning_tokens) },
    };
}
/** Convert a completed Responses object into a chat.completion. */
export function responseToChat(response, model) {
    if (!isObject(response))
        badRequest("response must be a JSON object");
    if (!isNonEmptyString(model))
        badRequest("model must be a non-empty string");
    if (response.output != null && !Array.isArray(response.output))
        badRequest("response.output must be an array");
    const output = Array.isArray(response.output) ? response.output : [];
    let content = "";
    const toolCalls = [];
    for (const item of output) {
        if (!isObject(item))
            continue;
        if (item.type === "message") {
            const parts = Array.isArray(item.content) ? item.content : [];
            for (const part of parts) {
                if (isObject(part) && part.type === "output_text" && typeof part.text === "string")
                    content += part.text;
            }
        }
        else if (item.type === "function_call") {
            const callId = item.call_id ?? item.id;
            if (!isNonEmptyString(callId))
                badRequest("response.output function_call is missing call_id", "invalid_upstream_tool");
            if (!isNonEmptyString(item.name))
                badRequest("response.output function_call is missing name", "invalid_upstream_tool");
            if (typeof item.arguments !== "string")
                badRequest("response.output function_call arguments must be a string", "invalid_upstream_tool");
            toolCalls.push({ id: callId, call_id: callId, type: "function", function: { name: item.name, arguments: item.arguments } });
        }
    }
    const message = { role: "assistant", content: toolCalls.length && !content ? null : content };
    if (toolCalls.length)
        message.tool_calls = toolCalls;
    return {
        id: isNonEmptyString(response.id) ? response.id : "chatcmpl_relay",
        object: "chat.completion",
        created: isFiniteNumber(response.created_at) ? Math.floor(response.created_at) : Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
        usage: chatUsage(response.usage),
    };
}
/**
 * Incremental encoder for the canonical Responses event stream. It emits
 * OpenAI chat.completion.chunk objects and never writes [DONE] (the HTTP layer
 * owns the terminator). Recovery/retry bookkeeping stays out of the output.
 */
export class ChatStreamEncoder {
    model;
    id = "";
    created = 0;
    roleSent = false;
    finishSent = false;
    toolCount = 0;
    toolIndexByOutput = new Map();
    toolIndexByItemId = new Map();
    usage = {};
    constructor(model) {
        if (!isNonEmptyString(model))
            throw new RelayFailure("ChatStreamEncoder requires a model name", "invalid_request_error", 400, false);
        this.model = model;
    }
    push(event) {
        if (!isObject(event))
            return [];
        const chunks = [];
        const envelope = isObject(event.response) ? event.response : null;
        this.captureEnvelope(envelope, event);
        const type = event.type;
        if (type === "response.created") {
            this.ensureRole(chunks);
        }
        else if (type === "response.output_text.delta") {
            const delta = String(event.delta ?? "");
            if (delta) {
                this.ensureRole(chunks);
                chunks.push(this.chunk([{ index: 0, delta: { content: delta }, finish_reason: null }]));
            }
        }
        else if (type === "response.output_item.added") {
            const item = event.item;
            if (isObject(item) && item.type === "function_call") {
                this.ensureRole(chunks);
                const toolIndex = this.toolIndexFor(event, item);
                const callId = isNonEmptyString(item.call_id) ? item.call_id : isNonEmptyString(item.id) ? item.id : "";
                chunks.push(this.chunk([{
                        index: 0,
                        delta: {
                            tool_calls: [{
                                    index: toolIndex,
                                    id: callId,
                                    call_id: callId,
                                    type: "function",
                                    function: { name: typeof item.name === "string" ? item.name : "", arguments: "" },
                                }],
                        },
                        finish_reason: null,
                    }]));
            }
        }
        else if (type === "response.function_call_arguments.delta") {
            const toolIndex = this.toolIndexFor(event, null);
            const delta = String(event.delta ?? "");
            if (toolIndex >= 0 && delta) {
                chunks.push(this.chunk([{ index: 0, delta: { tool_calls: [{ index: toolIndex, function: { arguments: delta } }] }, finish_reason: null }]));
            }
        }
        else if (type === "response.completed") {
            if (!this.finishSent) {
                this.finishSent = true;
                if (isObject(envelope) && envelope.usage != null)
                    this.usage = envelope.usage;
                const hasTools = this.toolCount > 0
                    || (Array.isArray(envelope?.output) && envelope.output.some((item) => isObject(item) && item.type === "function_call"));
                chunks.push(this.chunk([{ index: 0, delta: {}, finish_reason: hasTools ? "tool_calls" : "stop" }]));
                chunks.push(this.chunk([], { usage: chatUsage(this.usage) }));
            }
        }
        return chunks;
    }
    captureEnvelope(envelope, event) {
        if (!this.id) {
            if (envelope && isNonEmptyString(envelope.id))
                this.id = envelope.id;
            else if (isNonEmptyString(event.response_id))
                this.id = event.response_id;
        }
        if (!this.created) {
            const created = envelope?.created_at ?? event.created_at;
            if (isFiniteNumber(created))
                this.created = Math.floor(created);
        }
    }
    ensureRole(chunks) {
        if (this.roleSent)
            return;
        this.roleSent = true;
        chunks.push(this.chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]));
    }
    toolIndexFor(event, item) {
        const outputIndex = isFiniteNumber(event.output_index) ? event.output_index : null;
        const itemId = isNonEmptyString(event.item_id)
            ? event.item_id
            : item && isNonEmptyString(item.id) ? item.id : null;
        if (outputIndex != null && this.toolIndexByOutput.has(outputIndex))
            return this.toolIndexByOutput.get(outputIndex);
        if (itemId != null && this.toolIndexByItemId.has(itemId))
            return this.toolIndexByItemId.get(itemId);
        const index = this.toolCount;
        this.toolCount += 1;
        if (outputIndex != null)
            this.toolIndexByOutput.set(outputIndex, index);
        if (itemId != null)
            this.toolIndexByItemId.set(itemId, index);
        return index;
    }
    chunk(choices, extra = {}) {
        if (!this.id)
            this.id = `chatcmpl_${randomUUID().replaceAll("-", "")}`;
        if (!this.created)
            this.created = Math.floor(Date.now() / 1000);
        return { id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices, ...extra };
    }
}
//# sourceMappingURL=reliable-protocol.js.map