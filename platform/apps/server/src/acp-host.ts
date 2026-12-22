// ACP Host：把 ACP Agent（stdio JSON-RPC 子进程）托管进 Coding Hub。
//
// 分层：一个 owner（管理员）一个 agent 进程，进程内可开多个 session；
// 事件按 sessionId 多路复用。与 Supervisor 的区别：Supervisor 只看 HTTP 健康
// 检查，这里要真正读子进程 stdout、回写 stdin，所以单独一套生命周期。
//
// 安全边界：
//  - agent 子进程只拿到本次调用注入的环境变量，不继承 shell 的额外凭据文件；
//  - 所有回传给浏览器的文本过一遍密钥打码（复用 ccodeStreamRedactor）；
//  - Agent 反向请求默认拒绝（session/request_permission 回 cancelled），
//    会话创建时显式 allow 才自动选 allow 类选项。

import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ccodeStreamRedactor } from "./ccode.js";
import { AcpConnection, AcpProtocolError } from "./acp-protocol.js";

export class AcpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "AcpError";
    this.status = status;
  }
}

export interface AcpLaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface AcpChild {
  pid?: number;
  stdin: NodeJS.WritableStream | null;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type AcpSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide?: boolean },
) => AcpChild;

export interface AcpSessionEvent {
  seq: number;
  at: number;
  type: string;
  text?: string;
  raw?: unknown;
}

export interface AcpSessionSummary {
  id: string;
  owner: string;
  title: string;
  cwd: string;
  status: "starting" | "idle" | "busy" | "error" | "closed";
  approval: "deny" | "allow";
  createdAt: number;
  lastUsedAt: number;
  stopReason: string | null;
  error: string | null;
  promptChars: number;
}

export interface AcpHostOptions {
  /** 每次开进程前的启动参数（可在这里读配置/解密模型 Key）。抛错即视为未配置。 */
  launch(owner: string, spec: { workspace: string }): AcpLaunchSpec;
  workspaceRoot: string;
  maxSessionsPerOwner?: number;
  idleMinutes?: number;
  promptTimeoutMs?: number;
  /** 需要打码的密钥（模型 Key 等）。 */
  secrets?: string[];
  /** 初始化后若 Agent 要求认证，用这个 methodId 自动认证。 */
  authMethodId?: string;
  logger?: { info(channel: string, message: string): void; warn(channel: string, message: string): void };
  spawn?: AcpSpawn;
  /** 仅允许 Agent 子进程继承这些环境变量；不设时保持现有继承行为。 */
  envAllowlist?: string[];
  /** 给每个 owner 派生独立工作区根。 */
  ownerWorkspace?: boolean;
  now?: () => number;
}

interface AgentRuntime {
  owner: string;
  child: AcpChild;
  connection: AcpConnection;
  ready: Promise<void>;
  stderrTail: string;
  restarts: number;
  lastStartAt: number;
  dead: boolean;
}

interface SessionRecord extends AcpSessionSummary {
  agent: AgentRuntime;
  events: AcpSessionEvent[];
  seq: number;
  listeners: Set<(event: AcpSessionEvent) => void>;
}

const MAX_EVENTS = 400;
const STDERR_TAIL = 4096;
const MAX_RESTARTS_PER_HOUR = 5;

export class AcpHost {
  private readonly options: AcpHostOptions;
  private readonly agents = new Map<string, AgentRuntime>();
  private readonly sessions = new Map<string, SessionRecord>();
  /** 打码密钥清单：构造时给已知的，拉起 Agent 后再从注入环境里补。 */
  private secretList: string[];
  private readonly spawn: AcpSpawn;
  private readonly now: () => number;
  private sweeper: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: AcpHostOptions) {
    this.options = options;
    this.spawn = options.spawn ?? (nodeSpawn as unknown as AcpSpawn);
    this.now = options.now ?? Date.now;
    this.secretList = [...new Set((options.secrets ?? []).filter(Boolean))];
    this.sweeper = setInterval(() => this.sweepIdle(), 60_000);
    this.sweeper.unref?.();
  }

  /** 未配置时返回 issues，前端/运维据此判断「托管是否就绪」。 */
  status(): {
    configured: boolean;
    issues: string[];
    sessions: AcpSessionSummary[];
    agents: Array<{ owner: string; pid: number | null; alive: boolean; stderrTail: string }>;
  } {
    const issues: string[] = [];
    try {
      this.options.launch("__probe__", { workspace: this.options.workspaceRoot });
    } catch (error) {
      issues.push((error as Error).message);
    }
    return {
      configured: issues.length === 0,
      issues,
      sessions: [...this.sessions.values()].map((item) => this.summarize(item)),
      agents: [...this.agents.values()].map((agent) => ({
        owner: agent.owner,
        pid: agent.child.pid ?? null,
        alive: !agent.dead,
        stderrTail: this.redactText(agent.stderrTail, true),
      })),
    };
  }

  sessionsFor(owner: string): AcpSessionSummary[] {
    return [...this.sessions.values()].filter((item) => item.owner === owner).map((item) => this.summarize(item));
  }

  getSession(owner: string, id: string): AcpSessionSummary {
    return this.summarize(this.mustSession(owner, id));
  }

  events(owner: string, id: string, afterSeq = 0): { events: AcpSessionEvent[]; lastSeq: number } {
    const session = this.mustSession(owner, id);
    const events = session.events.filter((event) => event.seq > afterSeq);
    return { events, lastSeq: session.events.at(-1)?.seq ?? afterSeq };
  }

  /** 订阅增量事件；返回退订函数。 */
  subscribe(owner: string, id: string, listener: (event: AcpSessionEvent) => void): () => void {
    const session = this.mustSession(owner, id);
    session.listeners.add(listener);
    return () => session.listeners.delete(listener);
  }

  async createSession(
    owner: string,
    input: { title?: string; cwd?: string; approval?: "deny" | "allow" },
  ): Promise<AcpSessionSummary> {
    if (this.closed) throw new AcpError(503, "ACP Host 已关闭");
    const mine = this.sessionsFor(owner);
    const limit = this.options.maxSessionsPerOwner ?? 4;
    if (mine.length >= limit) throw new AcpError(409, `会话数已达上限 ${limit}，先结束旧会话`);

    const ownerRoot = this.options.ownerWorkspace ? join(this.options.workspaceRoot, createHash("sha256").update(owner).digest("hex")) : this.options.workspaceRoot;
    const workspace = this.prepareWorkspace(input.cwd, ownerRoot);
    const agent = await this.ensureAgent(owner, workspace);
    const created = (await agent.connection.request(
      "session/new",
      { cwd: workspace, mcpServers: [] },
      this.options.promptTimeoutMs ?? 120_000,
    )) as { sessionId?: string };
    const id = typeof created?.sessionId === "string" ? created.sessionId : "";
    if (!id) throw new AcpError(502, "Agent 未返回 sessionId");

    const session: SessionRecord = {
      id,
      owner,
      title: this.redactText(input.title?.trim() || `ACP ${new Date(this.now()).toLocaleString("zh-CN")}`, true),
      cwd: workspace,
      status: "idle",
      approval: input.approval === "allow" ? "allow" : "deny",
      createdAt: this.now(),
      lastUsedAt: this.now(),
      stopReason: null,
      error: null,
      promptChars: 0,
      agent,
      events: [],
      seq: 0,
      listeners: new Set(),
    };
    this.sessions.set(id, session);
    this.options.logger?.info("acp", `session ${id} created (owner=${owner.slice(0, 8)}…, cwd=${workspace})`);
    return this.summarize(session);
  }

  async prompt(owner: string, id: string, text: string): Promise<{ stopReason: string | null; events: AcpSessionEvent[] }> {
    const session = this.mustSession(owner, id);
    if (session.status === "busy") throw new AcpError(409, "该会话正在生成，等本轮结束或先取消");
    if (session.status === "closed") throw new AcpError(409, "该会话已关闭");
    const prompt = text.trim();
    if (!prompt) throw new AcpError(400, "prompt 不能为空");
    if (prompt.length > 64 * 1024) throw new AcpError(413, "prompt 超过 64 KiB");

    session.status = "busy";
    session.stopReason = null;
    session.error = null;
    session.lastUsedAt = this.now();
    session.promptChars = prompt.length;
    const startSeq = session.seq;

    try {
      const result = (await session.agent.connection.request(
        "session/prompt",
        { sessionId: id, prompt: [{ type: "text", text: prompt }] },
        this.options.promptTimeoutMs ?? 900_000,
      )) as { stopReason?: string };
      session.status = "idle";
      session.stopReason = typeof result?.stopReason === "string" ? result.stopReason : "end_turn";
      return { stopReason: session.stopReason, events: session.events.filter((event) => event.seq > startSeq) };
    } catch (error) {
      const message = this.redactText((error as Error).message, true);
      session.status = "error";
      session.error = message;
      this.emit(session, "error", message);
      if (error instanceof AcpProtocolError && error.code === 408) {
        // 超时后上游可能还在跑：先取消，避免下一轮撞「会话忙」。
        try { session.agent.connection.notify("session/cancel", { sessionId: id }); } catch { /* 忽略 */ }
      }
      throw error instanceof AcpError ? error : new AcpError(502, message);
    } finally {
      session.lastUsedAt = this.now();
    }
  }

  cancel(owner: string, id: string): void {
    const session = this.mustSession(owner, id);
    if (session.status !== "busy") return;
    session.agent.connection.notify("session/cancel", { sessionId: id });
  }

  closeSession(owner: string, id: string): void {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) return;
    this.sessions.delete(id);
    session.status = "closed";
    session.listeners.clear();
    this.options.logger?.info("acp", `session ${id} closed`);
    const remaining = [...this.sessions.values()].filter((item) => item.owner === owner);
    if (remaining.length === 0) this.stopAgent(owner);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const id of [...this.sessions.keys()]) {
      const session = this.sessions.get(id);
      if (session) session.listeners.clear();
      this.sessions.delete(id);
    }
    for (const owner of [...this.agents.keys()]) this.stopAgent(owner);
  }

  /** 补登记需要打码的密钥（例如拉起 Agent 时注入的模型 Key）。 */
  addSecrets(values: Array<string | undefined>): void {
    const fresh = values.filter((value): value is string => typeof value === "string" && value.length >= 8);
    if (fresh.length === 0) return;
    this.secretList = [...new Set([...this.secretList, ...fresh])];
  }

  /** 单条文本整体打码；事件都是完整消息，不需要跨块保留前缀。 */
  private redactText(text: string, final = true): string {
    if (this.secretList.length === 0) return text;
    return ccodeStreamRedactor(this.secretList)(text, final);
  }

  private summarize(session: SessionRecord): AcpSessionSummary {
    return {
      id: session.id,
      owner: session.owner,
      title: session.title,
      cwd: session.cwd,
      status: session.status,
      approval: session.approval,
      createdAt: session.createdAt,
      lastUsedAt: session.lastUsedAt,
      stopReason: session.stopReason,
      error: session.error,
      promptChars: session.promptChars,
    };
  }

  private mustSession(owner: string, id: string): SessionRecord {
    const session = this.sessions.get(id);
    // 不区分「不存在」和「别人的」：避免凭 id 探测其他 owner 的会话。
    if (!session || session.owner !== owner) throw new AcpError(404, "会话不存在");
    return session;
  }

  private prepareWorkspace(cwd?: string, workspaceRoot = this.options.workspaceRoot): string {
    const root = resolve(workspaceRoot);
    const target = cwd?.trim() || ".";
    // 只允许 root 之下：绝对路径与 .. 穿越都按 relative 结果判定，避免前缀误判。
    const resolved = resolve(root, target);
    const rel = relative(root, resolved);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new AcpError(400, "工作目录必须位于 ACP 工作区内");
    mkdirSync(resolved, { recursive: true });
    return resolved === root ? resolved : join(root, rel.replaceAll(sep, "/"));
  }

  private async ensureAgent(owner: string, workspace: string): Promise<AgentRuntime> {
    const existing = this.agents.get(owner);
    if (existing && !existing.dead) {
      await existing.ready;
      return existing;
    }
    if (existing) {
      const since = this.now() - existing.lastStartAt;
      if (since > 3_600_000) existing.restarts = 0;
      if (existing.restarts >= MAX_RESTARTS_PER_HOUR) {
        throw new AcpError(503, `Agent 一小时内已重启 ${existing.restarts} 次，暂停拉起：${this.redactText(existing.stderrTail, true).slice(-400)}`);
      }
    }

    const spec = this.options.launch(owner, { workspace });
    // 注入的凭据在事件里绝不能原样出现：按变量名后缀自动登记打码。
    this.addSecrets(
      Object.entries(spec.env)
        .filter(([name]) => /(?:API_KEY|_TOKEN|_SECRET|PASSWORD)$/i.test(name))
        .map(([, value]) => value),
    );
    const inherited = this.options.envAllowlist
      ? Object.fromEntries(this.options.envAllowlist.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]]))
      : process.env;
    const child = this.spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...inherited, ...spec.env },
      windowsHide: true,
    });
    const agent: AgentRuntime = {
      owner,
      child,
      connection: null as unknown as AcpConnection,
      ready: Promise.resolve(),
      stderrTail: existing?.stderrTail ?? "",
      restarts: (existing?.restarts ?? 0) + 1,
      lastStartAt: this.now(),
      dead: false,
    };
    agent.connection = new AcpConnection({
      write: (line) => {
        if (agent.dead || !child.stdin) throw new Error("ACP Agent 已退出");
        child.stdin.write(line);
      },
      onProtocolError: (error) => this.options.logger?.warn("acp", this.redactText(error.message, true)),
      onNotification: (method, params) => this.handleNotification(agent, method, params),
      onRequest: (method, params) => this.handleAgentRequest(agent, method, params),
      requestTimeoutMs: this.options.promptTimeoutMs ?? 120_000,
    });

    child.stdout?.on("data", (chunk: Buffer | string) => agent.connection.feed(chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer | string) => {
      agent.stderrTail = `${agent.stderrTail}${chunk.toString()}`.slice(-STDERR_TAIL);
    });
    child.on("error", (error) => this.markDead(agent, `Agent 启动失败：${error.message}`));
    child.on("exit", (code, signal) => this.markDead(agent, `Agent 退出（code=${code ?? "null"} signal=${signal ?? "null"}）`));

    this.agents.set(owner, agent);
    agent.ready = this.initialize(agent);
    await agent.ready;
    this.options.logger?.info("acp", `agent started for owner ${owner.slice(0, 8)}… pid=${child.pid ?? "?"}`);
    return agent;
  }

  private async initialize(agent: AgentRuntime): Promise<void> {
    const result = (await agent.connection.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "coding-hub", version: "1.0.0" },
      },
      60_000,
    )) as { protocolVersion?: number; authMethods?: Array<{ id?: string }> };
    const version = Number(result?.protocolVersion ?? 1);
    if (version !== 1) {
      throw new AcpError(502, `Agent 协议版本 ${version} 与客户端 1 不兼容`);
    }
    const methodId = this.options.authMethodId;
    const offered = Array.isArray(result?.authMethods) ? result.authMethods : [];
    if (methodId && offered.some((item) => item?.id === methodId)) {
      await agent.connection.request("authenticate", { methodId }, 60_000);
    }
  }

  private handleNotification(agent: AgentRuntime, method: string, params: unknown): void {
    if (method !== "session/update") return;
    const body = params as { sessionId?: string; update?: Record<string, unknown> };
    const session = body?.sessionId ? this.sessions.get(body.sessionId) : undefined;
    if (!session || session.owner !== agent.owner) return;
    const update = body?.update ?? {};
    const type = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "update";
    const text = extractText(update);
    this.emit(session, type, text, update);
  }

  /** Agent → Client 的反向请求。默认全部拒绝，只有权限请求按会话策略处理。 */
  private handleAgentRequest(agent: AgentRuntime, method: string, params: unknown): unknown {
    if (method === "session/request_permission") {
      const body = params as { sessionId?: string; options?: Array<{ optionId?: string; kind?: string }> };
      const session = body?.sessionId ? this.sessions.get(body.sessionId) : undefined;
      const options = Array.isArray(body?.options) ? body.options : [];
      if (session && session.owner === agent.owner && session.approval === "allow") {
        const chosen = options.find((item) => item.kind === "allow_once")
          ?? options.find((item) => item.kind === "allow_always")
          ?? options[0];
        if (chosen?.optionId) {
          this.emit(session, "permission", `已自动批准：${chosen.kind ?? chosen.optionId}`, chosen);
          return { outcome: { outcome: "selected", optionId: chosen.optionId } };
        }
      }
      if (session && session.owner === agent.owner) {
        this.emit(session, "permission", "已拒绝（会话审批策略为 deny）", body);
      }
      return { outcome: { outcome: "cancelled" } };
    }
    // fs/*、terminal/* 一律不支持：初始化时已声明无此能力，Agent 应改用自身工具。
    throw new AcpError(404, `客户端不支持 ${method}`);
  }

  private emit(session: SessionRecord, type: string, text?: string, raw?: unknown): void {
    session.seq += 1;
    const event: AcpSessionEvent = {
      seq: session.seq,
      at: this.now(),
      type,
      ...(text !== undefined ? { text: this.redactText(text, true) } : {}),
      ...(raw !== undefined ? { raw } : {}),
    };
    session.events.push(event);
    if (session.events.length > MAX_EVENTS) session.events.splice(0, session.events.length - MAX_EVENTS);
    for (const listener of session.listeners) {
      try { listener(event); } catch { /* 订阅方异常不影响托管 */ }
    }
  }

  private markDead(agent: AgentRuntime, reason: string): void {
    if (agent.dead) return;
    agent.dead = true;
    agent.connection.close(reason);
    agent.stderrTail = `${agent.stderrTail}\n${reason}`.slice(-STDERR_TAIL);
    this.options.logger?.warn("acp", `${reason}（owner=${agent.owner.slice(0, 8)}…）`);
    for (const session of this.sessions.values()) {
      if (session.agent !== agent) continue;
      if (session.status === "busy") {
        session.status = "error";
        session.error = this.redactText(reason, true);
        this.emit(session, "error", reason);
      }
    }
  }

  private stopAgent(owner: string): void {
    const agent = this.agents.get(owner);
    if (!agent) return;
    this.agents.delete(owner);
    if (!agent.dead) {
      agent.dead = true;
      agent.connection.close("Agent 已停止");
      try { agent.child.kill(); } catch { /* 已退出 */ }
    }
  }

  private sweepIdle(): void {
    const idleMs = (this.options.idleMinutes ?? 30) * 60_000;
    const now = this.now();
    for (const session of [...this.sessions.values()]) {
      if (session.status === "busy") continue;
      if (now - session.lastUsedAt < idleMs) continue;
      this.closeSession(session.owner, session.id);
      this.options.logger?.info("acp", `session ${session.id} 空闲回收`);
    }
  }
}

/** ACP content block / update 里的可见文本。 */
function extractText(update: Record<string, unknown>): string | undefined {
  const content = update.content as { type?: string; text?: string } | undefined;
  if (content && content.type === "text" && typeof content.text === "string") return content.text;
  if (typeof update.title === "string" && update.sessionUpdate === "tool_call") return update.title;
  if (typeof update.text === "string") return update.text;
  return undefined;
}
