import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { createDecipheriv } from "node:crypto";

// node:sqlite 目前是实验特性：按需 require，避免加载本模块就打印实验告警。
const requireSqlite = createRequire(import.meta.url);

/**
 * KeyRuo 的官方 Codex app-server 后端（只读）。
 *
 * 2026-12-15 实测：KeyRuo 已停用 /v1/chat/completions；直接打 /v1/responses
 * 被 403 client_not_allowed，旧版 Codex 0.167.2 的 `codex exec` 同样 403；
 * 只有**官方 Codex 交互式客户端**（0.177.4 的 app-server）被放行，且用
 * Coding Hub 自己的 clientInfo 身份就能互通。这条路径把那个官方 app-server
 * 放进控制面，用真实 Codex 协议发请求：不伪造 UA、不改请求头，也不把 KeyRuo
 * 混进通用 /gw 模型路由。
 *
 * 边界刻意收窄：
 *   - 只开 `gpt-6.1-sol`。gpt-6.3-astra 虽在上游目录里，但这把 Key 的分组对它
 *     返回 404 model_not_found（同一 Codex 会话实测）。
 *   - 只开 read-only 沙箱 + approvalPolicy=never：不接 exec/patch 审批，不注册
 *     能改文件的动态工具。唯一动态工具是只读 read_file，且只允许 workspace
 *     前缀下的文本文件。
 *   - 模型凭证由调用方从引擎加密账号现取；本模块不写盘、不写命令行。
 */
export const KEYRUO_CODEX_MODEL = "gpt-6.1-sol";
export const KEYRUO_CODEX_PROVIDER = "keyruo";
export const KEYRUO_CODEX_CLIENT = { name: "coding_hub", title: "Coding Hub", version: "1.0.0" } as const;

export interface KeyruoCodexDynamicTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface KeyruoCodexOptions {
  /** 官方 Codex 可执行文件路径（`<binary> app-server --stdio`）。 */
  binary: string;
  /** 隔离的 CODEX_HOME：provider 配置在这里，不碰用户的 ~/.codex。 */
  codexHome: string;
  /** 会话工作目录；read_file 只能读这个目录下的文件。 */
  workspace: string;
  /** 上游 API key，由调用方从引擎账号解密取。 */
  apiKey: string;
  /** 固定使用 gpt-6.1-sol：Astra 在这把 Key 的分组里 404。 */
  model?: string;
  /** Client-side function tools to expose through Codex dynamic tools; never executed here. */
  dynamicTools?: KeyruoCodexDynamicTool[];
  /** Registry owner id (gateway principal) used to key continuation entries. */
  principalId?: string;
  env?: NodeJS.ProcessEnv;
  /** 单轮上限；缺省 10 分钟。 */
  turnTimeoutMs?: number;
  spawnProcess?: typeof spawn;
}

/** 安全工具名：字母/下划线开头，后续字母数字、下划线、连字符，最长 64。 */
const SAFE_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/**
 * 校验客户端工具列表：最多 32 个，名字必须是安全标识符，inputSchema 必须是对象。
 * 网关只透传声明，不执行任何工具；本函数只保证 Codex 动态工具注册不会注入非法名。
 */
export function keyruoCodexDynamicTools(tools: unknown): KeyruoCodexDynamicTool[] {
  if (!Array.isArray(tools)) throw new KeyruoCodexError("tools 必须是数组", 400, "keyruo_codex_invalid_request");
  if (tools.length === 0) throw new KeyruoCodexError("tools 不能为空", 400, "keyruo_codex_invalid_request");
  if (tools.length > 32) throw new KeyruoCodexError("tools 最多 32 个", 400, "keyruo_codex_invalid_request");
  const seen = new Set<string>();
  const out: KeyruoCodexDynamicTool[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) throw new KeyruoCodexError("工具格式不正确", 400, "keyruo_codex_invalid_request");
    const record = tool as Record<string, unknown>;
    if (record.type !== "function") throw new KeyruoCodexError("只支持 type=function 的工具", 400, "keyruo_codex_invalid_request");
    const fn = record.function;
    if (!fn || typeof fn !== "object" || Array.isArray(fn)) throw new KeyruoCodexError("工具缺少 function 定义", 400, "keyruo_codex_invalid_request");
    const fnRecord = fn as Record<string, unknown>;
    const name = fnRecord.name;
    if (typeof name !== "string" || !SAFE_TOOL_NAME.test(name)) throw new KeyruoCodexError("工具名必须是安全标识符", 400, "keyruo_codex_invalid_request");
    if (seen.has(name)) throw new KeyruoCodexError("工具名重复", 400, "keyruo_codex_invalid_request");
    // OpenAI 标准字段是 function.parameters；兼容个别客户端的 inputSchema。
    const rawSchema = fnRecord.parameters ?? fnRecord.inputSchema;
    if (!rawSchema || typeof rawSchema !== "object" || Array.isArray(rawSchema)) throw new KeyruoCodexError("工具缺少 parameters/inputSchema", 400, "keyruo_codex_invalid_request");
    const description = fnRecord.description;
    out.push({
      name,
      description: typeof description === "string" && description.length <= 2000 ? description : undefined,
      inputSchema: rawSchema as Record<string, unknown>,
    });
    seen.add(name);
  }
  return out;
}

export class KeyruoCodexError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 502, code = "keyruo_codex_unavailable") {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "KeyruoCodexError";
  }
}

export interface KeyruoCodexToolCall {
  callId: string;
  tool: string;
  arguments: unknown;
  result: string;
  clientSide?: boolean;
}

export interface KeyruoCodexTurn {
  threadId: string;
  turnId: string;
  status: string;
  text: string;
  toolCalls: KeyruoCodexToolCall[];
  /** 回合失败时的上游原因（模型不存在、策略拒绝等），供网关原样回给客户端。 */
  error?: string;
}

export interface KeyruoCodexSession {
  readonly threadId: string;
  /** 开新回合；若上一回合停在客户端工具调用，必须先 continueWithToolResult。 */
  prompt(text: string): Promise<KeyruoCodexTurn>;
  /** 回传客户端工具结果并继续当前回合，直到回合完成或再次停在客户端工具。 */
  continueWithToolResult(callId: string, result: string): Promise<KeyruoCodexTurn>;
  close(): void;
}

interface JsonRpc {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

/** 只读工具允许返回的文本扩展名；二进制和凭据类文件一律拒绝。 */
const READABLE_EXTENSIONS = new Set([".txt", ".md", ".json", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".css", ".html", ".py", ".ps1", ".sh", ".cmd", ".yaml", ".yml", ".toml", ".ini", ".csv", ".log", ".sql", ".rs", ".go", ".java", ".c", ".h", ".cpp"]);
const MAX_READ_BYTES = 128 * 1024;

/** provider 配置：只有 KeyRuo 一家，模型固定；不继承用户 CODEX_HOME。 */
export function keyruoCodexConfig(model: string = KEYRUO_CODEX_MODEL): string {
  return [
    `model_provider = ${JSON.stringify(KEYRUO_CODEX_PROVIDER)}`,
    `model = ${JSON.stringify(model)}`,
    'model_reasoning_effort = "low"',
    "check_for_update_on_startup = false",
    `[model_providers.${KEYRUO_CODEX_PROVIDER}]`,
    'name = "KeyRuo"',
    'base_url = "https://api.keyruo.com/v1"',
    'wire_api = "responses"',
    'env_key = "KEYRUO_CODEX_API_KEY"',
    "requires_openai_auth = false",
    "request_max_retries = 0",
    "stream_max_retries = 0",
    // 单轮实测 8~88 秒；给足首字与流空闲时间，避免被本地超时截断。
    "stream_idle_timeout_ms = 75000",
    "",
  ].join("\n");
}

const slash = (value: string): string => value.replace(/\\/g, "/").toLowerCase();

/**
 * 解析 read_file 的路径：必须在 workspace 内、扩展名在白名单、大小另测。
 * 用 `path.relative` 判越界（先规范化 `..`），不靠字符串前缀；
 * 越界或类型不符直接抛错，由调用方把错误文本回给模型，不悄悄改读别的文件。
 */
export function resolveWorkspaceRead(root: string, requested: unknown): string {
  if (typeof requested !== "string" || !requested.trim()) {
    throw new KeyruoCodexError("read_file 需要 path", 400, "keyruo_codex_invalid_tool_call");
  }
  const workspace = join(root);
  // 相对路径一律落到 workspace 下，绝不依赖进程 cwd。
  const target = isAbsolute(requested.trim()) ? requested.trim() : join(workspace, requested.trim());
  const rel = relative(workspace, target);
  if (!rel || rel.startsWith("..") || rel.includes(":") || isAbsolute(rel)) {
    throw new KeyruoCodexError("read_file 只能读会话工作区内的文件", 403, "keyruo_codex_path_denied");
  }
  const extension = /\.[^./\\]+$/.exec(target)?.[0]?.toLowerCase() ?? "";
  if (!READABLE_EXTENSIONS.has(extension)) {
    throw new KeyruoCodexError("read_file 只支持文本文件", 415, "keyruo_codex_unsupported_file");
  }
  // 符号链接可能把路径指到工作区外：解析真实路径后再判一次。
  let real: string;
  try {
    real = realpathSync.native(join(workspace, rel));
  } catch {
    throw new KeyruoCodexError("read_file 找不到文件", 404, "keyruo_codex_file_missing");
  }
  const realRel = relative(realpathSync.native(workspace), real);
  if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new KeyruoCodexError("read_file 只能读会话工作区内的文件", 403, "keyruo_codex_path_denied");
  }
  return real;
}

function killTree(child: ReturnType<typeof spawn>): void {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    return;
  }
  spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, shell: false, stdio: "ignore" })
    .on("error", () => child.kill("SIGKILL"));
}

/**
 * 起一个独立的官方 Codex app-server（stdio JSON-RPC），开一条 ephemeral 线程。
 * 返回的 session 只暴露 prompt/close：调用方拿不到子进程，也拿不到凭证。
 */
export async function openKeyruoCodexSession(options: KeyruoCodexOptions): Promise<KeyruoCodexSession> {
  if (!options.apiKey?.trim()) throw new KeyruoCodexError("KeyRuo 凭据缺失", 503, "keyruo_codex_credential_missing");
  mkdirSync(options.codexHome, { recursive: true });
  mkdirSync(options.workspace, { recursive: true });
  // app-server 只读 CODEX_HOME/config.toml；不先把 provider 写进去，上游会报
  // "Model provider `keyruo` not found"（隔离实例实测）。
  writeFileSync(join(options.codexHome, "config.toml"), keyruoCodexConfig(options.model ?? KEYRUO_CODEX_MODEL), { encoding: "utf8", mode: 0o600 });
  const spawnProcess = options.spawnProcess ?? spawn;
  const child = spawnProcess(options.binary, ["app-server", "--stdio"], {
    cwd: options.workspace,
    env: { ...(options.env ?? process.env), CODEX_HOME: options.codexHome, KEYRUO_CODEX_API_KEY: options.apiKey },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 0;
  let buffer = "";
  let closed = false;
  let stderrTail = "";
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const turnDone = new Map<string, Record<string, unknown>>();
  const toolLog: KeyruoCodexToolCall[] = [];
  /** Client tools registered on this thread; read_file is only registered when no client tools are given. */
  const clientTools = new Set<string>();
  /** 本会话自己的回合错误表（进程内共享会串会话）：turnId -> 上游原因。 */
  const turnErrors = new Map<string, string>();
  /** The one outstanding client tool call of the active turn; null when the turn is not waiting for a client result. */
  let pendingTool: { callId: string; name: string; args: unknown; requestId: number | string; resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void } | null = null;
  /** Active turn id while a turn is running (prompt started it; continueWithToolResult resumes it). */
  let activeTurnId: string | null = null;
  /** toolLog offset marking the start of the active turn's tool calls. */
  let activeToolStart = 0;

  const failAll = (error: Error): void => {
    if (closed) return;
    closed = true;
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
    pending.clear();
    if (pendingTool) { pendingTool.reject(error); pendingTool = null; }
    activeTurnId = null;
  };
  const send = (message: JsonRpc): void => {
    if (closed || !child.stdin?.writable) throw new KeyruoCodexError("Codex 后端已关闭", 503, "keyruo_codex_closed");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  };
  const call = (method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new KeyruoCodexError(`${method} 超时`, 504, "keyruo_codex_timeout"));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { send({ id, method, params }); } catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
    });

  /** 按一次工具调用正规化结果：只有 read_file，且只回文本。 */
  const runTool = (params: Record<string, unknown>): { contentItems: Array<{ type: "inputText"; text: string }>; success: boolean; log: KeyruoCodexToolCall } => {
    const callId = String(params.callId ?? "");
    const tool = String(params.tool ?? "");
    const args = params.arguments;
    let text: string;
    let ok = true;
    try {
      if (tool !== "read_file") throw new KeyruoCodexError(`不支持的动态工具 ${tool}`, 403, "keyruo_codex_unsupported_tool");
      const path = resolveWorkspaceRead(options.workspace, (args as { path?: unknown } | null)?.path);
      const bytes = readFileSync(path);
      if (bytes.length > MAX_READ_BYTES) throw new KeyruoCodexError("read_file 超过 128 KiB", 413, "keyruo_codex_file_too_large");
      text = bytes.toString("utf8");
    } catch (error) {
      ok = false;
      text = `read_file failed: ${error instanceof Error ? error.message : "unknown error"}`;
    }
    const log: KeyruoCodexToolCall = { callId, tool, arguments: args, result: text.slice(0, 200) };
    toolLog.push(log);
    return { contentItems: [{ type: "inputText", text }], success: ok, log };
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message: JsonRpc;
      try { message = JSON.parse(line) as JsonRpc; } catch { continue; }
      // 服务器请求（含 id）：先答，再继续；服务器通知没有 id。
      if (message.method !== undefined) {
        if (message.method === "item/tool/call" && message.id !== undefined) {
          const params = message.params ?? {};
          const tool = String(params.tool ?? "");
          if (clientTools.has(tool)) {
            // 客户端工具：绝不在此执行，只把调用挂起，等网关回传结果。
            if (pendingTool) {
              try { send({ id: message.id, result: { contentItems: [{ type: "inputText", text: "client tool busy: only one outstanding client tool call is supported" }], success: false } }); } catch { /* closing */ }
              continue;
            }
            pendingTool = { callId: String(params.callId ?? ""), name: tool, args: params.arguments, requestId: message.id, resolve: () => undefined, reject: () => undefined };
            continue;
          }
          const { contentItems, success } = runTool(message.params ?? {});
          try { send({ id: message.id, result: { contentItems, success } }); } catch { /* closing */ }
          continue;
        }
        // 沙箱已设 read-only + never；万一上游仍要审批，一律拒绝，不放行。
        if (["execCommandApproval", "applyPatchApproval", "item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(message.method) && message.id !== undefined) {
          const decision = message.method === "applyPatchApproval" || message.method === "item/fileChange/requestApproval" ? { decision: "denied" } : { decision: "denied" };
          try { send({ id: message.id, result: decision }); } catch { /* closing */ }
          continue;
        }
        if (message.method === "turn/completed" && message.params) {
          const turn = message.params.turn as { id?: string; error?: { message?: string } | null } | undefined;
          if (turn?.id) turnDone.set(turn.id, message.params);
        }
        // 回合内上游报错（模型不存在、策略拒绝）在 error 通知里；记下最近一条，
        // 回合失败时原样带出，避免客户端只看到笼统的 “failed”。
        if (message.method === "error" && message.params) {
          const error = message.params.error as { message?: string; additionalDetails?: string } | undefined;
          const detail = [error?.message, error?.additionalDetails].filter(Boolean).join(" — ");
          const turnId = String(message.params.turnId ?? "");
          if (detail && turnId) turnErrors.set(turnId, detail.slice(0, 400));
          if (detail && !turnId) stderrTail = (stderrTail + `\n${detail}`).slice(-4096);
        }
        continue;
      }
      if (message.id === undefined) continue;
      const waiter = pending.get(Number(message.id));
      if (!waiter) continue;
      pending.delete(Number(message.id));
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new KeyruoCodexError(String(message.error.message ?? "Codex 协议错误"), 502, "keyruo_codex_protocol_error"));
      else waiter.resolve(message.result ?? {});
    }
  });
  // stderr 只留末段做诊断；可能含启动告警，不整段外发。
  child.stderr?.on("data", (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096); });
  child.once("error", (error: Error) => failAll(new KeyruoCodexError(`Codex 后端无法启动：${error.message}`, 503, "keyruo_codex_spawn_failed")));
  child.once("close", () => failAll(new KeyruoCodexError(`Codex 后端已退出${stderrTail.trim() ? `：${stderrTail.trim().slice(-200)}` : ""}`, 502, "keyruo_codex_exited")));

  await call("initialize", {
    clientInfo: KEYRUO_CODEX_CLIENT,
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  send({ method: "initialized", params: {} });
  // 客户端工具模式：只注册声明过的工具，绝不注册 read_file（避免模型绕过客户端）。
  // 无客户端工具时保持原有只读 read_file 动态工具。
  const clientToolNames = new Set((options.dynamicTools ?? []).map((tool) => tool.name));
  for (const name of clientToolNames) clientTools.add(name);
  const dynamicToolsInfo = clientToolNames.size
    ? [...clientToolNames].map((name) => {
        const declared = (options.dynamicTools ?? []).find((tool) => tool.name === name)!;
        return {
          type: "function" as const,
          name,
          description: declared.description ?? `Client-side tool "${name}"; executed by the calling client, never by this bridge.`,
          inputSchema: declared.inputSchema,
        };
      })
    : [{
        type: "function" as const,
        name: "read_file",
        description: "Read a UTF-8 text file inside the session workspace. Read-only.",
        inputSchema: { type: "object", properties: { path: { type: "string", description: "Absolute path inside the workspace" } }, required: ["path"], additionalProperties: false },
      }];
  const started = await call("thread/start", {
    model: options.model ?? KEYRUO_CODEX_MODEL,
    modelProvider: KEYRUO_CODEX_PROVIDER,
    cwd: options.workspace,
    // 不让 provider 的静态目录把 Astra 静默替换成默认模型：用户点哪个就回哪个错误。
    allowProviderModelFallback: false,
    approvalPolicy: "never",
    sandbox: "read-only",
    ephemeral: true,
    threadSource: "vscode",
    sessionStartSource: "startup",
    dynamicTools: dynamicToolsInfo,
  });
  const threadId = String((started.thread as { id?: string } | undefined)?.id ?? "");
  if (!threadId) {
    killTree(child);
    throw new KeyruoCodexError("Codex 未返回会话 id", 502, "keyruo_codex_protocol_error");
  }

  /** 等待当前回合：完成、再次停在客户端工具、或超时/关闭。客户端工具绝不在此执行。 */
  const runTurn = (turnId: string): Promise<KeyruoCodexTurn> =>
    (async () => {
      const deadline = Date.now() + (options.turnTimeoutMs ?? 10 * 60_000);
      for (;;) {
        if (closed) throw new KeyruoCodexError("Codex 后端已关闭", 503, "keyruo_codex_closed");
        if (Date.now() > deadline) {
          try { send({ method: "turn/interrupt", params: { threadId, turnId } }); } catch { /* closing */ }
          throw new KeyruoCodexError("Codex 回合超时", 504, "keyruo_codex_timeout");
        }
        const completed = turnDone.get(turnId);
        if (completed) {
          turnDone.delete(turnId);
          const upstreamError = turnErrors.get(turnId);
          turnErrors.delete(turnId);
          const finished = (completed.turn ?? {}) as { status?: string; items?: Array<Record<string, unknown>> };
          const items = Array.isArray(finished.items) ? finished.items : [];
          const turn: KeyruoCodexTurn = {
            threadId,
            turnId,
            status: String(finished.status ?? "unknown"),
            error: upstreamError,
            text: items.filter((item) => item.type === "agentMessage").map((item) => String(item.text ?? "")).join(""),
            // 每轮只回本轮产生的工具调用，避免上一轮的记录串到下一轮。
            toolCalls: toolLog.slice(activeToolStart),
          };
          activeTurnId = null;
          return turn;
        }
        if (pendingTool) {
          const tool = pendingTool;
          // 停在客户端工具：回合仍活着，等网关回传结果后由 continueWithToolResult 续跑。
          return {
            threadId,
            turnId,
            status: "clientTool",
            text: "",
            toolCalls: [{ callId: tool.callId, tool: tool.name, arguments: tool.args, result: "", clientSide: true }],
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    })();

  return {
    threadId,
    async prompt(text: string): Promise<KeyruoCodexTurn> {
      if (typeof text !== "string" || !text.trim()) throw new KeyruoCodexError("prompt 不能为空", 400, "keyruo_codex_invalid_request");
      if (text.length > 64 * 1024) throw new KeyruoCodexError("prompt 超过 64 KiB", 413, "keyruo_codex_prompt_too_large");
      if (pendingTool || activeTurnId) throw new KeyruoCodexError("上一回合仍在等客户端工具结果，请先回传结果", 409, "keyruo_codex_turn_in_progress");
      const turn = await call("turn/start", { threadId, effort: "low", input: [{ type: "text", text, text_elements: [] }] }, 60_000);
      const turnId = String((turn.turn as { id?: string } | undefined)?.id ?? "");
      if (!turnId) throw new KeyruoCodexError("Codex 未返回回合 id", 502, "keyruo_codex_protocol_error");
      activeTurnId = turnId;
      activeToolStart = toolLog.length;
      return runTurn(turnId);
    },
    async continueWithToolResult(callId: string, result: string): Promise<KeyruoCodexTurn> {
      if (!activeTurnId) throw new KeyruoCodexError("当前没有等待客户端工具结果的回合", 409, "keyruo_codex_no_pending_turn");
      if (!pendingTool) throw new KeyruoCodexError("当前回合没有待处理的客户端工具调用", 409, "keyruo_codex_no_pending_tool");
      if (pendingTool.callId !== callId) throw new KeyruoCodexError("工具调用 id 与当前待处理调用不匹配", 409, "keyruo_codex_tool_call_mismatch");
      if (typeof result !== "string" || result.length > 64 * 1024) throw new KeyruoCodexError("工具结果必须是 64 KiB 以内的文本", 400, "keyruo_codex_invalid_tool_result");
      const tool = pendingTool;
      pendingTool = null;
      try {
        send({ id: tool.requestId, result: { contentItems: [{ type: "inputText", text: result }], success: true } });
      } catch (error) {
        throw error instanceof KeyruoCodexError ? error : new KeyruoCodexError(`回传工具结果失败：${error instanceof Error ? error.message : "unknown error"}`, 502, "keyruo_codex_protocol_error");
      }
      return runTurn(activeTurnId);
    },
    close(): void {
      if (closed) return;
      closed = true;
      for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new KeyruoCodexError("Codex 后端已关闭", 503, "keyruo_codex_closed")); }
      pending.clear();
      if (pendingTool) { pendingTool.reject(new KeyruoCodexError("Codex 后端已关闭", 503, "keyruo_codex_closed")); pendingTool = null; }
      activeTurnId = null;
      killTree(child);
    },
  };
}

/** 从引擎加密账号取 KeyRuo API key（enc1 信封：nonce|ciphertext|tag）。 */
export function readKeyruoApiKey(dataDir: string, accountId: string): string {
  const engineDir = join(dataDir, "engines", "agent2api");
  let row: { data?: string } | undefined;
  try {
    const { DatabaseSync } = requireSqlite("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(join(engineDir, "agent2api.db"), { readOnly: true });
    try { row = db.prepare("SELECT data FROM accounts WHERE id=?").get(accountId) as { data?: string } | undefined; } finally { db.close(); }
  } catch (error) {
    throw new KeyruoCodexError(`读不到 Agent2API 账号库：${error instanceof Error ? error.message : String(error)}`, 503, "keyruo_codex_credential_unavailable");
  }
  const envelope = String(row?.data ?? "");
  if (!envelope.startsWith("enc1:")) throw new KeyruoCodexError("KeyRuo 账号凭据不存在", 503, "keyruo_codex_credential_missing");
  const raw = Buffer.from(envelope.slice(5), "base64");
  const decipher = createDecipheriv("aes-256-gcm", readFileSync(join(engineDir, "account.key")).subarray(0, 32), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(-16));
  const parsed = JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString("utf8")) as { apiKey?: string };
  if (!parsed.apiKey) throw new KeyruoCodexError("KeyRuo 账号没有 API key", 503, "keyruo_codex_credential_missing");
  return parsed.apiKey;
}
