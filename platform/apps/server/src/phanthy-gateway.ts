import { createHash, randomBytes } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import WebSocket from "ws";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { PHANTHY_GATEWAY_MODEL } from "./phanthy-models.js";
import type { PlatformService } from "./service.js";

const PHANTHY_UPSTREAM_MODEL = PHANTHY_GATEWAY_MODEL;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_CHARS = 3_000_000;
const MAX_TOOL_COUNT = 24;
const TURN_TIMEOUT_MS = 120_000;

interface ChatTool {
  type?: unknown;
  function?: { name?: unknown; description?: unknown; parameters?: unknown };
}
interface ChatToolCall { id: string; type: "function"; function: { name: string; arguments: string } }
interface ChatMessage { role?: unknown; content?: unknown; tool_call_id?: unknown; tool_calls?: unknown }
interface ChatInput { model?: unknown; messages?: unknown; stream?: unknown; stream_options?: unknown; tools?: unknown; tool_choice?: unknown; parallel_tool_calls?: unknown; reasoning?: unknown; reasoning_effort?: unknown; enable_thinking?: unknown; thinking?: unknown; [key: string]: unknown }
interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }
interface ChatOptions { prompt: string; tools: ToolSpec[]; continuationCallId?: string; continuationToolName?: string; continuationToolResult?: string; issuedCallIds: string[]; continuationRound: number; stream: boolean }
interface AssistantResult { text?: string; toolCall?: ChatToolCall }
interface PendingToolCall { callId: string; ownerId: string; sessionId: string; workspace: string; baseUrl: string; toolName: string; toolsHash: string; issuedCallIds: string[]; round: number; expiresAt: number; expires: ReturnType<typeof setTimeout> }

const MAX_TOOL_CALL_ROUNDS = 4;
const PENDING_TOOL_CALL_TTL_MS = 3 * 60_000;
const PENDING_TOOL_CALL_LIMIT = 32;
const pendingToolCalls = new Map<string, PendingToolCall>();
const execFile = promisify(execFileCallback);
let discoveredSidecar: { url: string; at: number } | null = null;
let discoveryInFlight: Promise<URL> | null = null;
interface SidecarFrame { type?: unknown; [key: string]: unknown }

class PhanthyError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function loopbackBase(value: string): URL {
  let base: URL;
  try { base = new URL(value); }
  catch { throw new PhanthyError(503, "phanthy_unavailable", "Official Phanthy GUI sidecar is not configured"); }
  if ((base.protocol !== "http:" && base.protocol !== "https:") || base.username || base.password || (base.pathname !== "/" && base.pathname !== "") || !new Set(["127.0.0.1", "localhost", "[::1]"]).has(base.hostname)) {
    throw new PhanthyError(503, "phanthy_unavailable", "Official Phanthy GUI sidecar must use a loopback URL");
  }
  base.pathname = "";
  return base;
}

async function resolveSidecarBase(override?: string): Promise<URL> {
  if (override?.trim()) return loopbackBase(override.trim());
  if (discoveredSidecar && Date.now() - discoveredSidecar.at < 5_000) return loopbackBase(discoveredSidecar.url);
  if (discoveryInFlight) return discoveryInFlight;
  discoveryInFlight = (async () => {
    try {
      const { stdout } = await execFile("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        "$p=Get-CimInstance Win32_Process -Filter \"Name='claude-sidecar.exe'\" | Where-Object {$_.CommandLine -match '\\bserver\\b' -and $_.CommandLine -match '--app-root'} | Select-Object -First 1; if($p -and $p.CommandLine -match '--port(?:=|\\s+)(\\d+)'){ $Matches[1] }",
      ], { timeout: 4_000, windowsHide: true, maxBuffer: 16 * 1024 });
      const port = stdout.trim().split(/\s+/).at(-1) ?? "";
      if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("sidecar process port was not found");
      const base = loopbackBase(`http://127.0.0.1:${port}`);
      const health = await sidecarJson(base, "/health", {}, 2_000) as { status?: unknown };
      if (health.status !== "ok") throw new Error("sidecar health check failed");
      discoveredSidecar = { url: base.origin, at: Date.now() };
      return base;
    } catch {
      throw new PhanthyError(503, "phanthy_unavailable", "Official Phanthy GUI sidecar is unavailable; open PhanthyWork and retry");
    } finally { discoveryInFlight = null; }
  })();
  return discoveryInFlight;
}

async function sidecarJson(base: URL, path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(new URL(path, base), { ...init, signal: controller.signal, headers: { accept: "application/json", ...(init.headers ?? {}) } });
    const raw = await response.text();
    let body: unknown = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* treat invalid upstream JSON as an unavailable response */ }
    if (!response.ok) throw new PhanthyError(response.status >= 500 ? 502 : response.status, "phanthy_upstream_error", "Official Phanthy GUI request failed");
    return body;
  } catch (error) {
    if (error instanceof PhanthyError) throw error;
    throw new PhanthyError(503, "phanthy_unavailable", "Official Phanthy GUI sidecar is unavailable");
  } finally { clearTimeout(timer); }
}

function compactSchema(value: unknown, depth = 0): unknown {
  if (depth > 8) throw new PhanthyError(400, "invalid_tools", "Tool parameter schema is nested too deeply");
  if (Array.isArray(value)) {
    if (value.length > 64) throw new PhanthyError(400, "invalid_tools", "Tool parameter schema has too many entries");
    return value.map((item) => compactSchema(item, depth + 1));
  }
  if (!value || typeof value !== "object") {
    if (typeof value === "string" && value.length > 4000) throw new PhanthyError(400, "invalid_tools", "Tool schema string is too long");
    return value;
  }
  const input = value as Record<string, unknown>;
  if (Object.keys(input).length > 128) throw new PhanthyError(400, "invalid_tools", "Tool parameter schema has too many fields");
  return Object.fromEntries(Object.entries(input).map(([key, item]) => [key, compactSchema(item, depth + 1)]));
}

function parseTools(value: unknown): ToolSpec[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TOOL_COUNT) throw new PhanthyError(400, "invalid_tools", `tools must contain between 1 and ${MAX_TOOL_COUNT} function declarations`);
  const names = new Set<string>();
  const tools = value.map((raw): ToolSpec => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PhanthyError(400, "invalid_tools", "Each tool must be an object");
    const tool = raw as ChatTool;
    const fn = tool.function;
    if (tool.type !== "function" || !fn || typeof fn.name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(fn.name)) throw new PhanthyError(400, "invalid_tools", "Only named function tools are supported");
    if (names.has(fn.name)) throw new PhanthyError(400, "invalid_tools", "Tool function names must be unique");
    names.add(fn.name);
    if (fn.description !== undefined && (typeof fn.description !== "string" || fn.description.length > 2000)) throw new PhanthyError(400, "invalid_tools", "Tool descriptions must be strings under 2000 characters");
    const parameters = fn.parameters ?? { type: "object", properties: {} };
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters) || (parameters as Record<string, unknown>).type !== "object") throw new PhanthyError(400, "invalid_tools", "Function parameters must use an object JSON schema");
    const definition: ToolSpec = { name: fn.name, description: fn.description ?? "", parameters: compactSchema(parameters) as Record<string, unknown> };
    if (Buffer.byteLength(JSON.stringify(definition)) > 24 * 1024) throw new PhanthyError(400, "invalid_tools", "Each tool definition is limited to 24 KiB");
    return definition;
  });
  if (Buffer.byteLength(JSON.stringify(tools)) > 512 * 1024) throw new PhanthyError(400, "invalid_tools", "Combined tool definitions exceed 512 KiB");
  return tools;
}

function flattenMessages(value: unknown, tools: ToolSpec[]): Omit<ChatOptions, "stream"> {
  if (!Array.isArray(value) || value.length === 0 || value.length > 120) throw new PhanthyError(400, "invalid_request", "messages must contain 1 to 120 messages");
  const parts: string[] = [];
  let total = 0;
  const declared = new Set(tools.map((tool) => tool.name));
  let pendingCalls: Set<string> | null = null;
  let continuationCallId: string | undefined;
  let continuationToolName: string | undefined;
  let continuationToolResult: string | undefined;
  let continuationRound = 0;
  const issuedCallIds: string[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PhanthyError(400, "invalid_request", "Each message must be an object");
    const message = raw as ChatMessage;
    if (message.role === "tool") {
      if (!pendingCalls || typeof message.tool_call_id !== "string" || !pendingCalls.has(message.tool_call_id) || typeof message.content !== "string") throw new PhanthyError(400, "invalid_tool_result", "Tool result must match a tool call made in this conversation");
      const id = message.tool_call_id;
      const name = [...declared].find((candidate) => id.startsWith(`call_${candidate}_`));
      if (!name) throw new PhanthyError(400, "invalid_tool_result", "Tool result does not match a declared function");
      pendingCalls.delete(id);
      const callIndex = issuedCallIds.indexOf(id);
      if (callIndex < 0) throw new PhanthyError(400, "invalid_tool_result", "Tool result ID was not issued by this Phanthy relay session");
      continuationCallId = id;
      continuationToolName = name;
      continuationToolResult = message.content;
      continuationRound = callIndex + 1;
      if (Buffer.byteLength(message.content) > MAX_PROMPT_CHARS) throw new PhanthyError(413, "tool_result_too_large", "Tool result exceeds the 256 KiB relay limit");
      parts.push(`Tool result (${name}):\n${message.content}`);
      total += message.content.length;
      if (pendingCalls.size === 0) pendingCalls = null;
      continue;
    }
    if (message.role !== "system" && message.role !== "user" && message.role !== "assistant") throw new PhanthyError(400, "unsupported_message", "Only system, user, assistant, and validated tool result messages are supported");
    if (message.tool_calls !== undefined) {
      if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0 || message.tool_calls.length > MAX_TOOL_CALL_ROUNDS || pendingCalls) throw new PhanthyError(400, "invalid_tool_history", "Assistant tool call history is invalid");
      pendingCalls = new Set();
      for (const value of message.tool_calls) {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new PhanthyError(400, "invalid_tool_history", "Tool call history entry is invalid");
        const call = value as Record<string, unknown>;
        const fn = call.function as Record<string, unknown> | undefined;
        if (call.type !== "function" || typeof call.id !== "string" || !fn || typeof fn.name !== "string" || !declared.has(fn.name) || typeof fn.arguments !== "string") throw new PhanthyError(400, "invalid_tool_history", "Assistant tool call is not in the declared tool set");
        const expectedPrefix = `call_${fn.name}_`;
        if (!call.id.startsWith(expectedPrefix) || !/^[A-Za-z0-9_-]{16}$/.test(call.id.slice(expectedPrefix.length))) throw new PhanthyError(400, "invalid_tool_history", "Assistant tool call id is not a bridge-issued id");
        let args: unknown;
        try { args = JSON.parse(fn.arguments); } catch { throw new PhanthyError(400, "invalid_tool_history", "Assistant tool arguments are not valid JSON"); }
        if (!args || typeof args !== "object" || Array.isArray(args) || Buffer.byteLength(fn.arguments) > 12 * 1024) throw new PhanthyError(400, "invalid_tool_history", "Assistant tool arguments must be a bounded JSON object");
        pendingCalls.add(call.id);
        issuedCallIds.push(call.id);
      }
    }
    if (message.content !== null && message.content !== undefined && typeof message.content !== "string") throw new PhanthyError(400, "unsupported_message", "Only plain text message content is supported");
    const content = typeof message.content === "string" ? message.content : "";
    if (!content.trim() && message.tool_calls === undefined) throw new PhanthyError(400, "unsupported_message", "Message content must be non-empty text");
    total += content.length;
    if (total > MAX_PROMPT_CHARS) throw new PhanthyError(413, "prompt_too_large", `Combined message text exceeds ${MAX_PROMPT_CHARS} characters`);
    const role = message.role === "system" ? "System" : message.role === "assistant" ? "Assistant" : "User";
    parts.push(`${role}:\n${content || "(no text)"}`);
  }
  if (pendingCalls?.size) throw new PhanthyError(400, "invalid_tool_result", "Every assistant tool call must have one matching tool result");
  if (issuedCallIds.length > 0 && tools.length === 0) throw new PhanthyError(400, "invalid_tool_history", "Tool call history requires the original tool definitions");
  if (issuedCallIds.length > MAX_TOOL_CALL_ROUNDS) throw new PhanthyError(400, "tool_round_limit", `At most ${MAX_TOOL_CALL_ROUNDS} tool calls may be relayed in one conversation`);
  if (tools.length) {
    const names = tools.map((tool) => tool.name).join(", ");
    const definitions = JSON.stringify(tools);
    const callsRemaining = MAX_TOOL_CALL_ROUNDS - continuationRound;
    const historyInstruction = continuationRound > 0 ? `The conversation already used ${continuationRound} client tool call(s). At most ${callsRemaining} additional tool call(s) are permitted. If you request one, return only the specified JSON object. Never claim a tool ran.` : "You may request client-side function tools, but you cannot execute them. If you need a tool, return exactly one JSON object in this form and no other text: {\"tool_call\":{\"name\":\"FUNCTION_NAME\",\"arguments\":{}}}. Choose FUNCTION_NAME only from the declared tools below. Never claim the tool ran.";
    parts.unshift(`${historyInstruction} If no tool is needed, answer normally.\nDeclared client tools: ${names}\nTool schemas: ${definitions}`);
  }
  if (Buffer.byteLength(parts.join("\n\n")) > MAX_REQUEST_BYTES * 2) throw new PhanthyError(413, "prompt_too_large", "Combined prompt and tool schemas exceed the 2 MiB Phanthy session limit");
  if (continuationCallId) {
    return {
      prompt: `The client executed the declared function ${continuationToolName} and returned this result:\n${continuationToolResult}\n\nContinue the original user request using this result. Do not request any additional tools; provide the final answer now.`,
      tools,
      continuationCallId,
      continuationToolName,
      continuationToolResult,
      issuedCallIds,
      continuationRound,
    };
  }
  return { prompt: parts.join("\n\n"), tools, issuedCallIds, continuationRound };
}

function parseChatBody(body: Buffer): ChatOptions {
  if (body.byteLength > MAX_REQUEST_BYTES) throw new PhanthyError(413, "request_too_large", "Phanthy request body exceeds the 4 MiB gateway limit");
  let input: ChatInput;
  try { input = JSON.parse(body.toString("utf8")) as ChatInput; }
  catch { throw new PhanthyError(400, "invalid_json", "Request body is not valid JSON"); }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new PhanthyError(400, "invalid_request", "Request body must be an object");
  if (input.model !== PHANTHY_GATEWAY_MODEL) throw new PhanthyError(404, "model_not_found", "Requested model is not published by this Phanthy gateway route");
  if (input.stream !== undefined && typeof input.stream !== "boolean") throw new PhanthyError(400, "invalid_stream", "stream must be a boolean");
  if (input.functions !== undefined || input.function_call !== undefined || input.response_format !== undefined) throw new PhanthyError(400, "unsupported_parameter", "Legacy functions and response_format are not supported");
  if (input.tool_choice !== undefined && input.tool_choice !== "auto" && input.tool_choice !== "none") throw new PhanthyError(400, "unsupported_tool_choice", "Only tool_choice auto and none are supported");
  if (input.parallel_tool_calls !== undefined && input.parallel_tool_calls !== false) throw new PhanthyError(400, "parallel_tools_not_supported", "Phanthy supports one client-side function call at a time");
  if (Object.keys(input).some((key) => !["model", "messages", "stream", "stream_options", "temperature", "max_tokens", "max_completion_tokens", "top_p", "presence_penalty", "frequency_penalty", "user", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "reasoning_effort", "enable_thinking", "thinking", "metadata"].includes(key))) {
    throw new PhanthyError(400, "unsupported_parameter", "Request contains unsupported parameters");
  }
  const declaredTools = parseTools(input.tools);
  const tools = input.tool_choice === "none" ? [] : declaredTools;
  const flattened = flattenMessages(input.messages, declaredTools);
  return { ...flattened, tools, stream: input.stream === true };
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part && typeof part === "object" && (part as Record<string, unknown>).type === "text" && typeof (part as Record<string, unknown>).text === "string")
    .map((part) => String((part as Record<string, unknown>).text)).join("");
}

function extractClientToolCall(text: string, tools: ToolSpec[], issuedCallIds: string[], continuationRound: number): AssistantResult {
  const match = text.trim().match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i);
  const candidate = match ? match[1]!.trim() : text.trim();
  let parsed: unknown;
  try { parsed = JSON.parse(candidate); } catch { return { text }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { text };
  const root = parsed as Record<string, unknown>;
  if (!("tool_call" in root)) return { text };
  if (Object.keys(root).length !== 1 || !root.tool_call || typeof root.tool_call !== "object" || Array.isArray(root.tool_call)) throw new PhanthyError(502, "phanthy_invalid_tool_call", "Phanthy returned a malformed client tool call");
  const call = root.tool_call as Record<string, unknown>;
  const definition = tools.find((tool) => tool.name === call.name);
  if (!definition || typeof call.name !== "string") throw new PhanthyError(502, "phanthy_undeclared_tool", "Phanthy returned a function not declared by the client");
  if (continuationRound + 1 > MAX_TOOL_CALL_ROUNDS) throw new PhanthyError(502, "phanthy_tool_loop_limit", `Phanthy client tool relay limit of ${MAX_TOOL_CALL_ROUNDS} calls was reached`);
  if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) throw new PhanthyError(502, "phanthy_invalid_tool_arguments", "Phanthy returned tool arguments that are not a JSON object");
  const serialized = JSON.stringify(call.arguments);
  if (Buffer.byteLength(serialized) > 12 * 1024) throw new PhanthyError(502, "phanthy_tool_arguments_too_large", "Phanthy tool arguments exceeded the relay limit");
  if (issuedCallIds.length + 1 > MAX_TOOL_CALL_ROUNDS) throw new PhanthyError(502, "phanthy_tool_loop_limit", `Phanthy client tool relay limit of ${MAX_TOOL_CALL_ROUNDS} calls was reached`);
  const callId = `call_${definition.name}_${randomBytes(12).toString("base64url")}`;
  if (issuedCallIds.includes(callId)) throw new PhanthyError(502, "phanthy_invalid_tool_call", "Phanthy tool call id collided with an existing call");
  return { toolCall: { id: callId, type: "function", function: { name: definition.name, arguments: serialized } } };
}

async function waitForAssistant(socket: WebSocket, sessionId: string, prompt: string, tools: ToolSpec[], issuedCallIds: string[], continuationRound: number, base: URL, signal: AbortSignal): Promise<AssistantResult> {
  return await new Promise<AssistantResult>((resolve, reject) => {
    let settled = false;
    let configured = false;
    let submitted = false;
    let completed = false;
    let accepted = false;
    let transcriptPoll: ReturnType<typeof setInterval> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => finish(new PhanthyError(504, "phanthy_timeout", "Phanthy did not complete the request in time")), TURN_TIMEOUT_MS);
    const finish = (error?: Error, result?: AssistantResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (connectTimer) clearTimeout(connectTimer);
      if (transcriptPoll) clearInterval(transcriptPoll);
      signal.removeEventListener("abort", abort);
      socket.removeAllListeners();
      if (error) reject(error); else resolve(result ?? { text: "" });
    };
    const abort = (): void => finish(new PhanthyError(499, "client_disconnected", "Client disconnected"));
    const pollTranscript = async (): Promise<void> => {
      if (!completed || !accepted || settled) return;
      try {
        const response = await sidecarJson(base, `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=20`, {}, 12_000) as {
          messages?: Array<{
            type?: unknown;
            model?: unknown;
            content?: unknown;
            runtimeEntry?: { model?: unknown; kind?: unknown; text?: unknown };
          }>;
        };
        const transcript = response.messages ?? [];
        const assistant = transcript.slice().reverse().find((message) => message.type === "assistant" && (message.model === PHANTHY_UPSTREAM_MODEL || message.runtimeEntry?.model === PHANTHY_UPSTREAM_MODEL) && (message.runtimeEntry?.kind === "text" || textFromContent(message.content)));
        const text = textFromContent(assistant?.content) || (assistant && assistant.runtimeEntry?.kind === "text" && typeof assistant.runtimeEntry.text === "string" ? assistant.runtimeEntry.text : "");
        if (text) finish(undefined, extractClientToolCall(text, tools, issuedCallIds, continuationRound));
      } catch (error) { finish(error instanceof Error ? error : new PhanthyError(502, "phanthy_transcript_error", "Unable to read Phanthy transcript")); }
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    connectTimer = setTimeout(() => finish(new PhanthyError(502, "phanthy_socket_timeout", "Official Phanthy GUI connection timed out")), 10_000);
    socket.on("open", () => { if (connectTimer) clearTimeout(connectTimer); connectTimer = undefined; });
    socket.on("message", (data, binary) => {
      if (binary || settled) return;
      let event: SidecarFrame;
      try { event = JSON.parse(data.toString()) as SidecarFrame; } catch { return; }
      if (event.type === "connected" && !configured) {
        configured = true;
        socket.send(JSON.stringify({ type: "set_runtime_config", providerId: null, modelId: PHANTHY_UPSTREAM_MODEL }));
        setTimeout(() => {
          if (settled || submitted || socket.readyState !== WebSocket.OPEN) return;
          submitted = true;
          socket.send(JSON.stringify({ type: "user_message", content: prompt, clientMessageId: `coding-hub-${randomBytes(16).toString("hex")}` }));
        }, 500);
      } else if (event.type === "user_message_ack") {
        accepted = event.accepted === true;
        if (!accepted) finish(new PhanthyError(502, "phanthy_rejected", "Official Phanthy GUI did not accept the request"));
      } else if (event.type === "error") {
        finish(new PhanthyError(502, "phanthy_upstream_error", typeof event.message === "string" ? event.message.slice(0, 500) : "Official Phanthy GUI reported an error"));
      } else if (event.type === "message_complete") {
        completed = true;
        void pollTranscript();
        transcriptPoll = setInterval(() => { void pollTranscript(); }, 350);
      } else if (event.type === "session_closed") {
        finish(new PhanthyError(502, "phanthy_session_closed", "Official Phanthy GUI closed the session before returning a reply"));
      }
    });
    socket.on("error", () => finish(new PhanthyError(502, "phanthy_socket_error", "Official Phanthy GUI connection failed")));
  });
}

function discardPendingToolCall(callId: string): PendingToolCall | null {
  const pending = pendingToolCalls.get(callId);
  if (!pending) return null;
  clearTimeout(pending.expires);
  pendingToolCalls.delete(callId);
  return pending;
}

async function cleanupPendingToolCall(pending: PendingToolCall): Promise<void> {
  await sidecarJson(new URL(pending.baseUrl), `/api/sessions/${encodeURIComponent(pending.sessionId)}`, { method: "DELETE" }, 10_000).catch(() => {});
  await rm(pending.workspace, { recursive: true, force: true }).catch(() => {});
}

function rememberPendingToolCall(input: Omit<PendingToolCall, "expires" | "expiresAt">): PendingToolCall {
  for (const [id, pending] of pendingToolCalls) {
    if (pending.expiresAt <= Date.now()) discardPendingToolCall(id);
  }
  if (pendingToolCalls.size >= PENDING_TOOL_CALL_LIMIT) throw new PhanthyError(503, "tool_relay_busy", "Tool relay capacity is temporarily full");
  const pending: PendingToolCall = {
    ...input,
    expiresAt: Date.now() + PENDING_TOOL_CALL_TTL_MS,
    expires: setTimeout(() => {
      const current = pendingToolCalls.get(input.callId);
      if (current === pending) {
        pendingToolCalls.delete(input.callId);
        void cleanupPendingToolCall(pending);
      }
    }, PENDING_TOOL_CALL_TTL_MS),
  };
  pending.expires.unref?.();
  pendingToolCalls.set(input.callId, pending);
  return pending;
}

export async function handlePhanthyGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService, sidecarUrl?: string): Promise<boolean> {
  const endpoint = gatewayEndpoint(request);
  if (endpoint !== "/v1/chat/completions") return false;
  let peek: ChatInput;
  try { peek = JSON.parse(rawBody(request).toString("utf8")) as ChatInput; }
  catch { return false; }
  if (peek?.model !== PHANTHY_GATEWAY_MODEL) return false;

  const principal = authenticateGateway(request, service);
  if (!principal) { gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key"); return true; }
  const started = Date.now();
  let status = 500;
  const record = (): void => service.store.recordGatewayRequest({ ts: started, tokenId: principal.id, engine: "direct", model: PHANTHY_GATEWAY_MODEL, status, ms: Date.now() - started, stream: false });
  const controller = new AbortController();
  const abort = (): void => { if (!reply.raw.writableEnded) controller.abort(); };
  reply.raw.once("close", abort);
  let workspace: string | undefined;
  let sessionId: string | undefined;
  let activeBase: URL | undefined;
  let upstreamSocket: WebSocket | undefined;
  let pendingRegistration: PendingToolCall | undefined;
  let existingPending: PendingToolCall | undefined;
  let continuationSucceeded = false;
  let retainSession = false;
  try {
    if (request.method !== "POST") throw new PhanthyError(405, "method_not_allowed", "Phanthy supports POST /v1/chat/completions only");
    if (String(request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") throw new PhanthyError(415, "invalid_content_type", "Phanthy requires application/json");
    const input = parseChatBody(rawBody(request));
    const base = await resolveSidecarBase(sidecarUrl);
    activeBase = existingPending ? new URL(existingPending.baseUrl) : base;
    const toolsHash = createHash("sha256").update(JSON.stringify(input.tools)).digest("hex");
    if (input.continuationCallId) {
      const found = pendingToolCalls.get(input.continuationCallId);
      if (!found) throw new PhanthyError(409, "tool_call_expired", "Tool call continuation is missing or already consumed");
      if (found.expiresAt <= Date.now()) {
        discardPendingToolCall(input.continuationCallId);
        await cleanupPendingToolCall(found);
        throw new PhanthyError(409, "tool_call_expired", "Tool call continuation has expired");
      }
      if (found.ownerId !== principal.id) throw new PhanthyError(403, "tool_call_mismatch", "Tool continuation belongs to a different caller");
      if (found.toolName !== input.continuationToolName || found.toolsHash !== toolsHash) {
        discardPendingToolCall(input.continuationCallId);
        await cleanupPendingToolCall(found);
        throw new PhanthyError(403, "tool_call_mismatch", "Tool continuation does not match the pending tool or declaration set");
      }
      existingPending = discardPendingToolCall(input.continuationCallId) ?? undefined;
      if (!existingPending) throw new PhanthyError(409, "tool_call_expired", "Tool call continuation is missing or already consumed");
      sessionId = existingPending.sessionId;
      workspace = existingPending.workspace;
    } else {
      const health = await sidecarJson(base, "/health", {}, 5_000) as { status?: unknown };
      if (health.status !== "ok") throw new PhanthyError(503, "phanthy_unavailable", "Official Phanthy GUI sidecar is not ready");
      const catalog = await sidecarJson(base, "/api/models", {}, 10_000) as { models?: Array<{ id?: unknown }> };
      if (!catalog.models?.some((model) => model.id === PHANTHY_UPSTREAM_MODEL)) throw new PhanthyError(503, "phanthy_model_unavailable", "Requested model is not present in the official Phanthy catalog");
      const workspaceRoot = join(service.config.dataDir, "phanthy-gateway-workspaces");
      await mkdir(workspaceRoot, { recursive: true });
      workspace = await mkdtemp(join(workspaceRoot, "request-"));
      const created = await sidecarJson(base, "/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workDir: workspace, workspaceKind: "task", permissionMode: "plan" }) }) as { sessionId?: unknown };
      if (typeof created.sessionId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(created.sessionId)) throw new PhanthyError(502, "phanthy_protocol_error", "Official Phanthy GUI returned an invalid session id");
      sessionId = created.sessionId;
    }
    const socketUrl = new URL(existingPending?.baseUrl ?? base);
    socketUrl.protocol = socketUrl.protocol === "https:" ? "wss:" : "ws:";
    socketUrl.pathname = `/ws/${encodeURIComponent(sessionId!)}`;
    socketUrl.search = "";
    upstreamSocket = new WebSocket(socketUrl);
    const relayPrompt = existingPending ? `Continue the original user request. A client executed ${input.continuationToolName} and returned this result:\n${input.continuationToolResult}\n\nUse this result to answer the original request. Do not request any more tools.` : input.prompt;
    const result = await waitForAssistant(upstreamSocket, sessionId!, relayPrompt, input.tools, input.issuedCallIds, input.continuationRound, new URL(existingPending?.baseUrl ?? base), controller.signal);
    if (result.toolCall) {
      if (!sessionId || !workspace || input.continuationRound + 1 >= MAX_TOOL_CALL_ROUNDS) throw new PhanthyError(502, "phanthy_tool_loop_limit", `Phanthy client tool relay limit of ${MAX_TOOL_CALL_ROUNDS} calls was reached`);
      pendingRegistration = rememberPendingToolCall({
        callId: result.toolCall.id,
        ownerId: principal.id,
        sessionId,
        workspace,
        baseUrl: activeBase!.href,
        toolName: result.toolCall.function.name,
        toolsHash,
        issuedCallIds: [...input.issuedCallIds, result.toolCall.id],
        round: input.continuationRound + 1,
      });
      retainSession = true;
    } else if (existingPending) {
      continuationSucceeded = true;
    }
    status = 200;
    const completionId = `chatcmpl-phanthy-${randomBytes(12).toString("hex")}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const finishReason = result.toolCall ? "tool_calls" : "stop";
    if (input.stream) {
      const chunks: string[] = [];
      if (result.toolCall) {
        chunks.push(`data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", created: createdAt, model: PHANTHY_GATEWAY_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, ...result.toolCall }] }, finish_reason: null }] })}\n\n`);
      } else if (result.text) {
        chunks.push(`data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", created: createdAt, model: PHANTHY_GATEWAY_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: result.text }, finish_reason: null }] })}\n\n`);
      }
      chunks.push(`data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", created: createdAt, model: PHANTHY_GATEWAY_MODEL, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`, "data: [DONE]\n\n");
      reply.header("cache-control", "no-cache, no-transform").type("text/event-stream; charset=utf-8").send(chunks.join(""));
    } else {
      const message = result.toolCall
        ? { role: "assistant", content: null, tool_calls: [result.toolCall] }
        : { role: "assistant", content: result.text ?? "" };
      reply.header("cache-control", "no-store").send({ id: completionId, object: "chat.completion", created: createdAt, model: PHANTHY_GATEWAY_MODEL, choices: [{ index: 0, message, finish_reason: finishReason }] });
    }
  } catch (error) {
    if (existingPending) {
      await cleanupPendingToolCall(existingPending);
      discardPendingToolCall(existingPending.callId);
      existingPending = undefined;
      sessionId = undefined;
      workspace = undefined;
    }
    if (pendingRegistration) discardPendingToolCall(pendingRegistration.callId);
    const failure = error instanceof PhanthyError ? error : new PhanthyError(502, "phanthy_gateway_error", "Phanthy gateway request failed");
    status = failure.status;
    if (!controller.signal.aborted && !reply.sent) gatewayError(reply, failure.status, failure.message, failure.code);
  } finally {
    reply.raw.removeListener("close", abort);
    try { upstreamSocket?.close(1000, "gateway request complete"); } catch { upstreamSocket?.terminate(); }
    const shouldCleanup = !retainSession || continuationSucceeded || status >= 400;
    if (shouldCleanup && sessionId) {
      const cleanupBase = existingPending?.baseUrl ? new URL(existingPending.baseUrl) : pendingRegistration?.baseUrl ? new URL(pendingRegistration.baseUrl) : activeBase ?? null;
      if (cleanupBase) {
        try { await sidecarJson(cleanupBase, `/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }, 10_000); }
        catch { /* best-effort sidecar cleanup; workspace cleanup still proceeds */ }
      }
    }
    if (shouldCleanup && workspace) await rm(workspace, { recursive: true, force: true }).catch(() => {});
    if (existingPending) {
      discardPendingToolCall(existingPending.callId);
    }
    record();
  }
  return true;
}
