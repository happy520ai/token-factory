import { randomBytes } from "node:crypto";
import { GushCodexError, readGushAuthToken } from "./gush-codex.js";

export interface GushChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface GushChatCompletion {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: "assistant";
      content: string | null;
      tool_calls?: GushChatToolCall[];
    };
    finish_reason: "stop" | "length" | "tool_calls" | "content_filter";
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export interface GushResponsesOptions {
  authPath: string;
  upstreamBaseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function invalid(message: string): never {
  throw new GushCodexError(message, 400, "gush_invalid_request");
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (const raw of value) {
    if (typeof raw === "string") { parts.push(raw); continue; }
    const part = asRecord(raw);
    if (!part) continue;
    if (typeof part.text === "string" && (!part.type || ["text", "input_text", "output_text"].includes(String(part.type)))) {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

function convertTools(value: unknown): Record<string, unknown>[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) invalid("tools 必须是数组");
  const tools: Record<string, unknown>[] = [];
  for (const raw of value) {
    const tool = asRecord(raw);
    if (!tool) invalid("tools 条目必须是对象");
    if (tool.type !== "function") invalid("Gush 入口目前只支持 function 工具");
    const fn = asRecord(tool.function) ?? tool;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(name)) invalid("工具名称不合法");
    const parameters = asRecord(fn.parameters) ?? { type: "object", properties: {} };
    tools.push({
      type: "function",
      name,
      ...(typeof fn.description === "string" && fn.description.trim() ? { description: fn.description } : {}),
      parameters,
      ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}),
    });
  }
  return tools.length ? tools : undefined;
}

function convertToolChoice(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    if (!["auto", "none", "required"].includes(value)) invalid("tool_choice 不合法");
    return value;
  }
  const choice = asRecord(value);
  if (!choice || choice.type !== "function") invalid("tool_choice 不合法");
  const fn = asRecord(choice.function) ?? choice;
  const name = typeof fn.name === "string" ? fn.name.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(name)) invalid("tool_choice 缺少工具名称");
  return { type: "function", name };
}

export function toGushResponsesRequest(body: Record<string, unknown>, upstreamModel: string): Record<string, unknown> {
  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 256) {
    invalid("messages 需要 1 到 256 条");
  }
  const input: Record<string, unknown>[] = [];
  for (const raw of body.messages) {
    const message = asRecord(raw);
    if (!message) invalid("消息格式不正确");
    const role = String(message.role ?? "");
    if (role === "system" || role === "developer") {
      const text = textContent(message.content).trim();
      if (!text) invalid("system 消息内容不能为空");
      input.push({ role: "system", content: text });
      continue;
    }
    if (role === "user") {
      const text = textContent(message.content).trim();
      if (!text) invalid("user 消息内容不能为空");
      input.push({ role: "user", content: text });
      continue;
    }
    if (role === "assistant") {
      const text = textContent(message.content).trim();
      if (text) input.push({ role: "assistant", content: text });
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const rawCall of toolCalls) {
        const call = asRecord(rawCall);
        const fn = call ? asRecord(call.function) : null;
        const name = fn && typeof fn.name === "string" ? fn.name.trim() : "";
        if (!call || !fn || !/^[A-Za-z0-9_-]{1,128}$/.test(name)) invalid("assistant 的 tool_calls 格式不正确");
        const id = typeof call.id === "string" && call.id.trim() ? call.id.trim() : `call_${randomBytes(12).toString("hex")}`;
        const args = typeof fn.arguments === "string"
          ? fn.arguments
          : JSON.stringify(fn.arguments ?? {});
        input.push({ type: "function_call", call_id: id, name, arguments: args });
      }
      if (!text && toolCalls.length === 0) invalid("assistant 消息内容不能为空");
      continue;
    }
    if (role === "tool") {
      const callId = typeof message.tool_call_id === "string" ? message.tool_call_id.trim() : "";
      if (!callId) invalid("tool 消息缺少 tool_call_id");
      input.push({ type: "function_call_output", call_id: callId, output: textContent(message.content) });
      continue;
    }
    invalid(`不支持的消息角色：${role || "空"}`);
  }

  const request: Record<string, unknown> = {
    model: upstreamModel,
    input,
    stream: false,
  };
  const tools = convertTools(body.tools);
  if (tools) request.tools = tools;
  const toolChoice = convertToolChoice(body.tool_choice);
  if (toolChoice !== undefined) request.tool_choice = toolChoice;
  if (typeof body.parallel_tool_calls === "boolean") request.parallel_tool_calls = body.parallel_tool_calls;
  const maxTokens = typeof body.max_completion_tokens === "number"
    ? body.max_completion_tokens
    : typeof body.max_tokens === "number" ? body.max_tokens : undefined;
  if (maxTokens !== undefined && Number.isInteger(maxTokens) && maxTokens > 0) request.max_output_tokens = maxTokens;
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) request.temperature = body.temperature;
  if (typeof body.top_p === "number" && Number.isFinite(body.top_p)) request.top_p = body.top_p;
  const reasoning = asRecord(body.reasoning);
  if (reasoning) request.reasoning = reasoning;
  else if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) {
    request.reasoning = { effort: body.reasoning_effort.trim() };
  }
  return request;
}

export function toChatCompletion(payload: Record<string, unknown>, requestedModel: string): GushChatCompletion {
  if (payload.error) {
    const error = asRecord(payload.error);
    const message = typeof payload.error === "string"
      ? payload.error
      : error && typeof error.message === "string" ? error.message : "Gush 上游返回错误";
    throw new GushCodexError(`Gush 上游错误：${message.slice(0, 300)}`, 502, "gush_upstream_error");
  }
  const output = Array.isArray(payload.output) ? payload.output : [];
  const text: string[] = [];
  const toolCalls: GushChatToolCall[] = [];
  for (const raw of output) {
    const item = asRecord(raw);
    if (!item) continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const rawPart of item.content) {
        const part = asRecord(rawPart);
        if (part && typeof part.text === "string" && ["output_text", "text"].includes(String(part.type ?? "output_text"))) {
          text.push(part.text);
        }
      }
    }
    if (item.type === "function_call") {
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name) continue;
      const id = typeof item.call_id === "string" && item.call_id.trim()
        ? item.call_id.trim()
        : typeof item.id === "string" && item.id.trim() ? item.id.trim() : `call_${randomBytes(12).toString("hex")}`;
      const args = typeof item.arguments === "string"
        ? item.arguments
        : JSON.stringify(item.arguments ?? {});
      toolCalls.push({ id, type: "function", function: { name, arguments: args } });
    }
  }
  const outputText = text.length ? text.join("") : typeof payload.output_text === "string" ? payload.output_text : "";
  if (!outputText && toolCalls.length === 0) {
    throw new GushCodexError("Gush 返回空内容", 502, "gush_empty_response");
  }
  const status = String(payload.status ?? "completed");
  const incomplete = asRecord(payload.incomplete_details);
  const finishReason: GushChatCompletion["choices"][number]["finish_reason"] = toolCalls.length
    ? "tool_calls"
    : status === "incomplete"
      ? incomplete?.reason === "content_filter" ? "content_filter" : "length"
      : "stop";
  const usage = asRecord(payload.usage);
  const num = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : 0;
  const completion: GushChatCompletion = {
    id: `chatcmpl-gush-${randomBytes(12).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: outputText || (toolCalls.length ? null : ""),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finishReason,
    }],
  };
  if (usage) {
    completion.usage = {
      prompt_tokens: num(usage.input_tokens),
      completion_tokens: num(usage.output_tokens),
      total_tokens: num(usage.total_tokens) || num(usage.input_tokens) + num(usage.output_tokens),
    };
  }
  return completion;
}

function upstreamErrorText(text: string, status: number): string {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const error = parsed.error;
    if (typeof error === "string") return error;
    const detail = asRecord(error);
    if (detail && typeof detail.message === "string") return detail.message;
    if (typeof parsed.message === "string") return parsed.message;
  } catch { /* fall back to raw body */ }
  return text.trim().slice(0, 300) || `HTTP ${status}`;
}

export async function callGushResponses(
  body: Record<string, unknown>,
  requestedModel: string,
  options: GushResponsesOptions,
): Promise<GushChatCompletion> {
  const upstreamModel = requestedModel.startsWith("gush/") ? requestedModel.slice("gush/".length) : requestedModel;
  const payload = toGushResponsesRequest(body, upstreamModel);
  const apiKey = readGushAuthToken(options.authPath);
  const base = options.upstreamBaseUrl.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) throw new GushCodexError("Gush 上游地址配置无效", 503, "gush_upstream_invalid");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10 * 60_000);
  timer.unref?.();
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${base}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    const message = name === "AbortError" ? "Gush 上游请求超时" : "Gush 上游连接失败";
    throw new GushCodexError(message, 504, "gush_upstream_unreachable");
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  if (!response.ok) {
    const detail = upstreamErrorText(text, response.status);
    if (response.status === 401 || response.status === 403) {
      throw new GushCodexError("Gush 上游鉴权失败，请重新登录 Gush Studio", 502, "gush_upstream_auth_failed");
    }
    throw new GushCodexError(
      `Gush 上游返回 ${response.status}：${detail}`,
      response.status >= 400 && response.status <= 599 ? response.status : 502,
      "gush_upstream_error",
    );
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw new GushCodexError("Gush 上游返回了无效 JSON", 502, "gush_upstream_invalid_response"); }
  const record = asRecord(parsed);
  if (!record) throw new GushCodexError("Gush 上游返回格式不正确", 502, "gush_upstream_invalid_response");
  return toChatCompletion(record, requestedModel);
}
