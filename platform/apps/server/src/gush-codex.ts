import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { EngineModel } from "@coding-hub/engines";

export const GUSH_CODEX_PROVIDER = "gush";
export const GUSH_CODEX_CLIENT = { name: "coding_hub", title: "Coding Hub", version: "1.0.0" } as const;
export const GUSH_DEFAULT_BINARY = "E:/Gush Studio/runtime/gush/bin/gush-app-server.exe";
export const GUSH_DEFAULT_AUTH = "C:/Users/Administrator/AppData/Roaming/cc.gush.desktop/auth.json";
export const GUSH_DEFAULT_MODELS = "C:/Users/Administrator/AppData/Roaming/cc.gush.desktop/models.json";
export const GUSH_DEFAULT_MODEL = "gemini-4-neon";
export const GUSH_DEFAULT_UPSTREAM = "https://api.gush.cc/v1";

export class GushCodexError extends Error {
  constructor(message: string, readonly status = 502, readonly code = "gush_codex_unavailable") {
    super(message);
    this.name = "GushCodexError";
  }
}

export interface GushModelInfo {
  id: string;
  name: string;
  provider?: string;
  api?: string;
  reasoning?: boolean;
  input?: string[];
  maxTokens?: number;
  thinkingLevels?: string[];
}

export interface GushCodexOptions {
  binary: string;
  codexHome: string;
  workspace: string;
  apiKey: string;
  model: string;
  upstreamBaseUrl?: string;
  approvalPolicy?: "never" | "on-request";
  sandbox?: "read-only" | "workspace-write";
  env?: NodeJS.ProcessEnv;
  turnTimeoutMs?: number;
  onNotification?: (method: string, params: unknown) => void;
  onServerRequest?: (method: string, params: unknown) => unknown | Promise<unknown>;
  spawnProcess?: typeof spawn;
}

export interface GushTurn {
  threadId: string;
  turnId: string;
  status: string;
  text: string;
  error?: string;
}

export interface GushCodexSession {
  readonly threadId: string;
  prompt(text: string): Promise<GushTurn>;
  cancel(): void;
  close(): void;
}

interface JsonRpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

function safeEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = /^(path|systemroot|windir|comspec|pathext|temp|tmp|programfiles|programfiles\(x86\)|programdata|number_of_processors|processor_architecture|https?_proxy|all_proxy|no_proxy)$/i;
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => value !== undefined && allowed.test(key)));
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    try { if (existsSync(temporary)) renameSync(temporary, `${temporary}.stale`); } catch { /* best effort cleanup */ }
  }
}

export function gushCodexConfig(model: string, upstreamBaseUrl = GUSH_DEFAULT_UPSTREAM, approvalPolicy: "never" | "on-request" = "never", sandbox: "read-only" | "workspace-write" = "read-only"): string {
  return [
    `model_provider = ${JSON.stringify(GUSH_CODEX_PROVIDER)}`,
    `model = ${JSON.stringify(model)}`,
    'model_reasoning_effort = "low"',
    "check_for_update_on_startup = false",
    `approval_policy = ${JSON.stringify(approvalPolicy)}`,
    `sandbox_mode = ${JSON.stringify(sandbox)}`,
    `[model_providers.${GUSH_CODEX_PROVIDER}]`,
    'name = "Gush"',
    `base_url = ${JSON.stringify(upstreamBaseUrl)}`,
    'wire_api = "responses"',
    'env_key = "GUSH_CODEX_TOKEN"',
    "requires_openai_auth = false",
    "request_max_retries = 2",
    "stream_max_retries = 2",
    "stream_idle_timeout_ms = 150000",
    "",
  ].join("\n");
}

export function readGushAuthToken(path: string): string {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { throw new GushCodexError(`读不到 Gush 登录状态：${(error as Error).message}`, 503, "gush_codex_auth_missing"); }
  const token = value && typeof value === "object" && typeof (value as { token?: unknown }).token === "string"
    ? (value as { token: string }).token.trim() : "";
  if (!/^gapp_[A-Za-z0-9_-]{20,}$/.test(token)) throw new GushCodexError("Gush 登录状态无有效 token", 503, "gush_codex_auth_missing");
  return token;
}

export function readGushModels(path: string): GushModelInfo[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { models?: unknown };
    if (!Array.isArray(parsed.models)) return [];
    return parsed.models.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const model = entry as Record<string, unknown>;
      if (typeof model.id !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(model.id)) return [];
      if (model.provider !== undefined && model.provider !== "gush") return [];
      return [{
        id: model.id,
        name: typeof model.name === "string" && model.name.trim() ? model.name : model.id,
        provider: "gush",
        api: typeof model.api === "string" ? model.api : undefined,
        reasoning: model.reasoning === true,
        input: Array.isArray(model.input) ? model.input.filter((item): item is string => typeof item === "string") : ["text"],
        maxTokens: typeof model.maxTokens === "number" && model.maxTokens > 0 ? model.maxTokens : undefined,
        thinkingLevels: Array.isArray(model.thinkingLevels) ? model.thinkingLevels.filter((item): item is string => typeof item === "string") : undefined,
      }];
    });
  } catch { return []; }
}

export function gushEngineModels(path: string): EngineModel[] {
  return readGushModels(path).map((model): EngineModel => ({
    id: `gush/${model.id}`,
    name: model.name,
    ownedBy: "gush",
    supportsReasoning: model.reasoning || undefined,
    reasoningLevels: model.thinkingLevels,
    kind: "chat",
    inputModalities: model.input?.length ? model.input : ["text"],
    outputModalities: ["text"],
  }));
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform !== "win32") { try { child.kill("SIGKILL"); } catch { /* already gone */ } return; }
  spawn(join(process.env.SystemRoot ?? "C:/Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } });
}

export async function openGushCodexSession(options: GushCodexOptions): Promise<GushCodexSession> {
  if (!options.apiKey.trim()) throw new GushCodexError("Gush 凭据缺失", 503, "gush_codex_auth_missing");
  if (!existsSync(options.binary)) throw new GushCodexError(`Gush app-server 不存在：${options.binary}`, 503, "gush_codex_binary_missing");
  mkdirSync(options.codexHome, { recursive: true });
  mkdirSync(options.workspace, { recursive: true });
  atomicWrite(join(options.codexHome, "config.toml"), gushCodexConfig(options.model, options.upstreamBaseUrl, options.approvalPolicy, options.sandbox));

  const child = (options.spawnProcess ?? spawn)(options.binary, ["--listen", "stdio://"], {
    cwd: options.workspace,
    env: { ...safeEnvironment(options.env), CODEX_HOME: options.codexHome, GUSH_CODEX_TOKEN: options.apiKey, HOME: options.codexHome, USERPROFILE: options.codexHome },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let closed = false;
  let nextId = 0;
  let buffer = "";
  let stderrTail = "";
  let threadId = "";
  let activeTurnId: string | null = null;
  let pendingPrompt: Promise<GushTurn> | null = null;
  const pending = new Map<number, { method: string; resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const completed = new Map<string, Record<string, unknown>>();
  const turnErrors = new Map<string, string>();

  const fail = (error: Error): void => {
    if (closed) return;
    closed = true;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear();
  };
  const send = (message: JsonRpcMessage): void => {
    if (closed || !child.stdin?.writable) throw new GushCodexError("Gush app-server 已关闭", 503, "gush_codex_closed");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const request = (method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new GushCodexError(`${method} 超时`, 504, "gush_codex_timeout")); }, timeoutMs);
    timer.unref?.();
    pending.set(id, { method, resolve, reject, timer });
    try { send({ id, method, params }); } catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
  });

  child.stdout?.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).replace(/\r$/, "").trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message: JsonRpcMessage;
      try { message = JSON.parse(line) as JsonRpcMessage; } catch { continue; }
      if (message.method !== undefined) {
        options.onNotification?.(message.method, message.params);
        if (message.method === "turn/completed" && message.params) {
          const turn = message.params.turn as { id?: string } | undefined;
          if (turn?.id) completed.set(turn.id, message.params);
        }
        if (message.method === "error" && message.params) {
          const turnId = String(message.params.turnId ?? "");
          const error = message.params.error as { message?: string; additionalDetails?: string } | undefined;
          const detail = [error?.message, error?.additionalDetails].filter(Boolean).join(" — ");
          if (turnId && detail) turnErrors.set(turnId, detail.slice(0, 400));
        }
        if (message.id !== undefined) {
          Promise.resolve(options.onServerRequest?.(message.method, message.params ?? {})).then(
            (result) => { try { send({ id: message.id, result: (result ?? {}) as Record<string, unknown> }); } catch { /* closing */ } },
            () => { try { send({ id: message.id, error: { code: -32000, message: "request denied" } }); } catch { /* closing */ } },
          );
        }
        continue;
      }
      if (message.id === undefined) continue;
      const waiter = pending.get(Number(message.id));
      if (!waiter) continue;
      pending.delete(Number(message.id));
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new GushCodexError(String(message.error.message ?? "Gush 协议错误"), 502, "gush_codex_protocol_error"));
      else waiter.resolve(message.result ?? {});
    }
  });
  child.stderr?.on("data", (chunk: Buffer | string) => { stderrTail = `${stderrTail}\n${chunk.toString()}`.slice(-4096); });
  child.once("error", (error) => fail(new GushCodexError(`Gush app-server 无法启动：${error.message}`, 503, "gush_codex_spawn_failed")));
  child.once("close", () => fail(new GushCodexError(`Gush app-server 已退出${stderrTail.trim() ? `：${stderrTail.trim().slice(-200)}` : ""}`, 502, "gush_codex_exited")));

  await request("initialize", { clientInfo: GUSH_CODEX_CLIENT, capabilities: { experimentalApi: true, requestAttestation: false } });
  send({ method: "initialized", params: {} });
  const started = await request("thread/start", {
    model: options.model,
    modelProvider: GUSH_CODEX_PROVIDER,
    cwd: options.workspace,
    allowProviderModelFallback: false,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only",
    ephemeral: true,
    threadSource: "vscode",
    sessionStartSource: "startup",
  });
  threadId = String((started.thread as { id?: string } | undefined)?.id ?? "");
  if (!threadId) { killTree(child); throw new GushCodexError("Gush 未返回会话 id", 502, "gush_codex_protocol_error"); }

  const waitTurn = async (turnId: string): Promise<GushTurn> => {
    const deadline = Date.now() + (options.turnTimeoutMs ?? 10 * 60_000);
    while (Date.now() <= deadline) {
      if (closed) throw new GushCodexError("Gush app-server 已关闭", 503, "gush_codex_closed");
      const value = completed.get(turnId);
      if (value) {
        completed.delete(turnId);
        const turn = (value.turn ?? {}) as { status?: string; items?: Array<Record<string, unknown>> };
        const items = Array.isArray(turn.items) ? turn.items : [];
        const text = items.filter((item) => item.type === "agentMessage").map((item) => String(item.text ?? "")).join("");
        const result: GushTurn = { threadId, turnId, status: String(turn.status ?? "unknown"), text, error: turnErrors.get(turnId) };
        turnErrors.delete(turnId);
        activeTurnId = null;
        return result;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    try { send({ method: "turn/interrupt", params: { threadId, turnId } }); } catch { /* closing */ }
    throw new GushCodexError("Gush 回合超时", 504, "gush_codex_timeout");
  };

  return {
    threadId,
    async prompt(text: string): Promise<GushTurn> {
      if (!text.trim()) throw new GushCodexError("prompt 不能为空", 400, "gush_codex_invalid_request");
      if (text.length > 64 * 1024) throw new GushCodexError("prompt 超过 64 KiB", 413, "gush_codex_prompt_too_large");
      if (pendingPrompt || activeTurnId) throw new GushCodexError("上一回合仍在运行", 409, "gush_codex_turn_in_progress");
      const startedTurn = await request("turn/start", { threadId, effort: "low", input: [{ type: "text", text, text_elements: [] }] }, 60_000);
      const turnId = String((startedTurn.turn as { id?: string } | undefined)?.id ?? "");
      if (!turnId) throw new GushCodexError("Gush 未返回回合 id", 502, "gush_codex_protocol_error");
      activeTurnId = turnId;
      pendingPrompt = waitTurn(turnId);
      try { return await pendingPrompt; } finally { pendingPrompt = null; }
    },
    cancel(): void { if (activeTurnId) { try { send({ method: "turn/interrupt", params: { threadId, turnId: activeTurnId } }); } catch { /* closing */ } } },
    close(): void { if (closed) return; closed = true; for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new GushCodexError("Gush 会话已关闭", 503, "gush_codex_closed")); } pending.clear(); killTree(child); },
  };
}

export function ownerWorkspace(root: string, owner: string): string {
  return join(root, createHash("sha256").update(owner).digest("hex"));
}

export function safeWorkspace(root: string, requested?: string): string {
  const base = resolve(root);
  const target = resolve(base, requested?.trim() || ".");
  const rel = relative(base, target);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new GushCodexError("工作目录必须位于 Gush 托管工作区内", 400, "gush_codex_invalid_workspace");
  mkdirSync(target, { recursive: true });
  return target;
}
