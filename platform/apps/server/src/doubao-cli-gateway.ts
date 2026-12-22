import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { DOUBAO_MAX_BODY_BYTES, DOUBAO_MODEL, DOUBAO_TOOL_MODEL, DoubaoCliError, doubaoStableDigest, prepareDoubaoRequest, prepareDoubaoToolRequest } from "./doubao-cli.js";
import type { PlatformService } from "./service.js";
import type { DoubaoPreparedToolRequest, DoubaoToolContinuation, DoubaoToolDeclaration } from "./doubao-cli.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Client-side tool continuations are one-use, process-local and deliberately small. */
const TOOL_CONTINUATION_TTL_MS = 5 * 60_000;
const TOOL_CONTINUATION_MAX = 32;
const toolContinuations = new Map<string, DoubaoContinuationEntry>();

interface DoubaoContinuationEntry {
  principalId: string;
  token: string;
  fingerprint: string;
  historyFingerprint: string;
  round: number;
  callId: string;
  name: string;
  argsDigest: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
  used: boolean;
}

function continuationKey(principalId: string, token: string): string {
  return `${principalId}:${token}`;
}

function deleteContinuation(entry: DoubaoContinuationEntry): void {
  clearTimeout(entry.timer);
  toolContinuations.delete(continuationKey(entry.principalId, entry.token));
}

function pruneContinuations(now = Date.now()): void {
  for (const entry of toolContinuations.values()) if (entry.expiresAt <= now) deleteContinuation(entry);
  while (toolContinuations.size >= TOOL_CONTINUATION_MAX) {
    const oldest = toolContinuations.values().next().value as DoubaoContinuationEntry | undefined;
    if (!oldest) break;
    deleteContinuation(oldest);
  }
}

function registerContinuation(principalId: string, input: DoubaoPreparedToolRequest, callId: string, tool: DoubaoToolDeclaration, argsDigest: string): DoubaoContinuationEntry {
  pruneContinuations();
  const token = callId.slice(4, 28);
  const entry: DoubaoContinuationEntry = {
    principalId, token, fingerprint: input.fingerprint, historyFingerprint: input.historyFingerprint,
    round: input.toolCallCount + 1, callId, name: tool.name, argsDigest,
    expiresAt: Date.now() + TOOL_CONTINUATION_TTL_MS, timer: null as unknown as NodeJS.Timeout, used: false,
  };
  entry.timer = setTimeout(() => deleteContinuation(entry), TOOL_CONTINUATION_TTL_MS);
  entry.timer.unref?.();
  toolContinuations.set(continuationKey(principalId, token), entry);
  return entry;
}

function takeContinuation(principalId: string, continuation: DoubaoToolContinuation, input: DoubaoPreparedToolRequest): DoubaoContinuationEntry {
  const key = continuationKey(principalId, continuation.token);
  const entry = toolContinuations.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    if (entry) deleteContinuation(entry);
    throw new DoubaoCliError("Experimental Doubao tool continuation expired or is invalid", 409, "doubao_cli_continuation_expired");
  }
  if (entry.used) throw new DoubaoCliError("Experimental Doubao tool continuation was already consumed", 409, "doubao_cli_continuation_replayed");
  if (continuation.callId !== entry.callId || continuation.round !== entry.round || continuation.name !== entry.name || continuation.argsDigest !== entry.argsDigest || continuation.prefixFingerprint !== digestContinuationHistory(input.history, entry.callId) || entry.historyFingerprint !== digestContinuationHistory(input.history, entry.callId) || entry.fingerprint !== input.fingerprint) {
    deleteContinuation(entry);
    throw new DoubaoCliError("Experimental Doubao tool continuation does not match its issued call", 409, "doubao_cli_continuation_mismatch");
  }
  // Set before model I/O: simultaneous/replayed requests cannot consume the result twice.
  entry.used = true;
  return entry;
}

function digestContinuationHistory(history: Array<Record<string, unknown>>, callId: string): string {
  const callIndex = history.findIndex((message) => message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.some((call) => call && typeof call === "object" && (call as Record<string, unknown>).id === callId));
  const resultIndex = history.findIndex((message) => message.role === "tool" && message.tool_call_id === callId);
  if (callIndex < 0 || resultIndex !== callIndex + 1) return "";
  return doubaoStableDigest(history.slice(0, callIndex));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, sortJson(record[key])]));
}

/**
 * 显式命名空间 `doubao-cli/`：只命中这一条模型入口，其余请求返回 false
 * 交回原有引擎转发。和 Vibe 一样不参加账号池、跨引擎或跨模型接力 ——
 * 豆包 CLI 的额度与登录态属于运行控制面的那个操作系统用户，不是池里的 key。
 */
async function handleDoubaoToolsRequest(request: FastifyRequest, reply: FastifyReply, service: PlatformService, parsed: unknown, body: Buffer, principalId: string): Promise<boolean> {
  const started = Date.now();
  let status = 500;
  const controller = new AbortController();
  const disconnect = () => { if (!reply.raw.writableEnded) controller.abort(); };
  reply.raw.once("close", disconnect);
  let consumed: DoubaoContinuationEntry | undefined;
  try {
    if (request.method !== "POST" || gatewayEndpoint(request) !== "/v1/chat/completions") throw new DoubaoCliError("Experimental Doubao supports only POST /v1/chat/completions", 400, "doubao_cli_unsupported_endpoint");
    if (String(request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") throw new DoubaoCliError("Experimental Doubao requires application/json", 415, "doubao_cli_invalid_request");
    if (body.length > DOUBAO_MAX_BODY_BYTES) throw new DoubaoCliError("Experimental Doubao requests are limited to 64 KiB", 413, "doubao_cli_body_too_large");
    const input = prepareDoubaoToolRequest(parsed);
    if (!service.doubaoCliClient) throw new DoubaoCliError("Doubao CLI adapter is not enabled", 503, "doubao_cli_unavailable");
    if (input.continuation) consumed = takeContinuation(principalId, input.continuation, input);
    const turn = await service.doubaoCliClient.completeToolTurn(input, controller.signal);
    if (controller.signal.aborted) throw new DoubaoCliError("Doubao request cancelled", 499, "doubao_cli_cancelled");
    const id = `chatcmpl-doubao-${randomBytes(12).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);
    reply.header("cache-control", "no-store").header("x-doubao-stream-mode", "buffered");
    if (turn.type === "tool_call") {
      const tool = input.tools.find((candidate) => candidate.name === turn.name);
      if (!tool) throw new DoubaoCliError("Doubao selected an undeclared function", 502, "doubao_cli_tool_choice_mismatch");
      const token = randomBytes(12).toString("hex");
      const round = input.toolCallCount + 1;
      const callId = `dbt-${token}-${round}`;
      const args = JSON.stringify(sortJson(turn.arguments));
      registerContinuation(principalId, input, callId, tool, createHash("sha256").update(args).digest("hex"));
      const toolCall = { id: callId, index: 0, type: "function", function: { name: tool.name, arguments: args } };
      status = 200;
      if (!input.stream) {
        reply.send({ id, object: "chat.completion", created, model: DOUBAO_TOOL_MODEL, choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }] });
      } else {
        const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id, object: "chat.completion.chunk", created, model: DOUBAO_TOOL_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] });
        reply.type("text/event-stream; charset=utf-8").send([
          `data: ${JSON.stringify(chunk({ role: "assistant", content: null, tool_calls: [toolCall] }, null))}\n\n`,
          `data: ${JSON.stringify(chunk({}, "tool_calls"))}\n\n`,
          "data: [DONE]\n\n",
        ].join(""));
      }
      return true;
    }
    status = 200;
    if (!input.stream) {
      reply.send({ id, object: "chat.completion", created, model: DOUBAO_TOOL_MODEL, choices: [{ index: 0, message: { role: "assistant", content: turn.content }, finish_reason: "stop" }] });
    } else {
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id, object: "chat.completion.chunk", created, model: DOUBAO_TOOL_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] });
      reply.type("text/event-stream; charset=utf-8").send([
        `data: ${JSON.stringify(chunk({ role: "assistant", content: turn.content }, null))}\n\n`,
        `data: ${JSON.stringify(chunk({}, "stop"))}\n\n`,
        "data: [DONE]\n\n",
      ].join(""));
    }
  } catch (error) {
    const failure = error instanceof DoubaoCliError ? error : new DoubaoCliError("Experimental Doubao request could not be completed");
    status = failure.status;
    if (consumed) { consumed.used = true; }
    if (!controller.signal.aborted && !reply.raw.writableEnded) {
      if (status === 429) reply.header("retry-after", "5");
      gatewayError(reply, status, failure.message, failure.code);
    }
  } finally {
    reply.raw.removeListener("close", disconnect);
    service.store.recordGatewayRequest({
      ts: started, tokenId: principalId, engine: "direct", model: DOUBAO_TOOL_MODEL,
      status, ms: Date.now() - started, stream: isRecord(parsed) && parsed.stream === true,
    });
  }
  return true;
}

export async function handleDoubaoCliGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<boolean> {
  const body = typeof request.body === "string" ? Buffer.from(request.body, "utf8") : rawBody(request);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const model = (parsed as Record<string, unknown>).model;
  if (typeof model !== "string" || !model.startsWith("doubao-cli/")) return false;
  if (model !== DOUBAO_MODEL && model !== DOUBAO_TOOL_MODEL) {
    const principal = authenticateGateway(request, service);
    if (!principal) gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
    else gatewayError(reply, 400, `Unsupported Doubao CLI model: ${model}`, "doubao_cli_invalid_request");
    return true;
  }

  const principal = authenticateGateway(request, service);
  if (!principal) {
    gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
    return true;
  }
  if (model === DOUBAO_TOOL_MODEL) return handleDoubaoToolsRequest(request, reply, service, parsed, body, principal.id);

  const started = Date.now();
  let status = 500;
  const controller = new AbortController();
  const disconnect = () => { if (!reply.raw.writableEnded) controller.abort(); };
  reply.raw.once("close", disconnect);
  try {
    if (request.method !== "POST" || gatewayEndpoint(request) !== "/v1/chat/completions") {
      throw new DoubaoCliError("Doubao CLI bridge supports only POST /v1/chat/completions", 400, "doubao_cli_unsupported_endpoint");
    }
    if (String(request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new DoubaoCliError("Doubao CLI bridge requires application/json", 415, "doubao_cli_invalid_request");
    }
    if (body.length > DOUBAO_MAX_BODY_BYTES) {
      throw new DoubaoCliError("Doubao CLI text requests are limited to 64 KiB", 413, "doubao_cli_body_too_large");
    }
    const input = prepareDoubaoRequest(parsed);
    if (!service.doubaoCliClient) throw new DoubaoCliError("Doubao CLI adapter is not enabled", 503, "doubao_cli_unavailable");
    // 每个 CLI 调用都要在真实请求里短暂持有额度；超出并发直接 429 而不是排队。
    const content = await service.doubaoCliClient.complete(input, controller.signal);
    if (controller.signal.aborted) throw new DoubaoCliError("Doubao request cancelled", 499, "doubao_cli_cancelled");
    const id = `chatcmpl-doubao-${randomBytes(12).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);
    status = 200;
    reply.header("cache-control", "no-store").header("x-doubao-stream-mode", "buffered");
    if (!input.stream) {
      reply.send({
        id, object: "chat.completion", created, model: DOUBAO_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      });
    } else {
      // CLI 只在任务结束后给出完整文本：不伪装 token 级流式。
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
        id, object: "chat.completion.chunk", created, model: DOUBAO_MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      reply.type("text/event-stream; charset=utf-8").send([
        `data: ${JSON.stringify(chunk({ role: "assistant", content }, null))}\n\n`,
        `data: ${JSON.stringify(chunk({}, "stop"))}\n\n`,
        "data: [DONE]\n\n",
      ].join(""));
    }
  } catch (error) {
    const failure = error instanceof DoubaoCliError ? error : new DoubaoCliError("Doubao CLI could not complete the request");
    status = failure.status;
    if (!controller.signal.aborted) {
      if (status === 429) reply.header("retry-after", "5");
      gatewayError(reply, status, failure.message, failure.code);
    }
  } finally {
    reply.raw.removeListener("close", disconnect);
    // 只记元数据：模型、状态码、耗时、是否流式；不记提示词、正文或 CLI 输出。
    service.store.recordGatewayRequest({
      ts: started, tokenId: principal.id, engine: "direct", model: typeof model === "string" ? model : DOUBAO_MODEL,
      status, ms: Date.now() - started, stream: (parsed as Record<string, unknown>).stream === true,
    });
  }
  return true;
}
