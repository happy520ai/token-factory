import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GushCodexError, openGushCodexSession, ownerWorkspace, readGushAuthToken, safeWorkspace, type GushCodexSession, type GushTurn } from "./gush-codex.js";

export interface GushSessionEvent {
  seq: number;
  at: number;
  type: string;
  text?: string;
  raw?: unknown;
}

export interface GushSessionSummary {
  id: string;
  owner: string;
  title: string;
  cwd: string;
  model: string;
  status: "starting" | "idle" | "busy" | "error" | "closed";
  createdAt: number;
  lastUsedAt: number;
  turnId: string | null;
  error: string | null;
  promptChars: number;
}

interface GushSession extends GushSessionSummary {
  backend: GushCodexSession;
  events: GushSessionEvent[];
  seq: number;
  listeners: Set<(event: GushSessionEvent) => void>;
}

const MAX_EVENTS = 400;
const MAX_RESTARTS_PER_HOUR = 5;

export interface GushHostOptions {
  binary: string;
  authPath: string;
  workspaceRoot: string;
  model: string;
  upstreamBaseUrl?: string;
  maxSessionsPerOwner?: number;
  idleMinutes?: number;
  turnTimeoutMs?: number;
  spawnProcess?: typeof import("node:child_process").spawn;
  now?: () => number;
  logger?: { info(channel: string, message: string): void; warn(channel: string, message: string): void };
}

export class GushHost {
  private readonly options: GushHostOptions;
  private readonly sessions = new Map<string, GushSession>();
  private readonly restarts = new Map<string, { count: number; at: number }>();
  private readonly now: () => number;
  private readonly timer: NodeJS.Timeout;
  private closed = false;

  constructor(options: GushHostOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.timer = setInterval(() => this.sweep(), 60_000);
    this.timer.unref?.();
  }

  status(owner?: string): {
    configured: boolean;
    issues: string[];
    binary: string;
    authPath: string;
    model: string;
    workspace: string;
    sessions: GushSessionSummary[];
    limits: { maxSessions: number; idleMinutes: number };
  } {
    const issues: string[] = [];
    try { this.assertConfigured(); } catch (error) { issues.push((error as Error).message); }
    return {
      configured: issues.length === 0,
      issues,
      binary: this.options.binary,
      authPath: this.options.authPath,
      model: this.options.model,
      workspace: this.options.workspaceRoot,
      sessions: owner ? this.sessionsFor(owner) : [],
      limits: { maxSessions: this.options.maxSessionsPerOwner ?? 4, idleMinutes: this.options.idleMinutes ?? 30 },
    };
  }

  sessionsFor(owner: string): GushSessionSummary[] {
    return [...this.sessions.values()].filter((item) => item.owner === owner).map((item) => this.summary(item));
  }

  getSession(owner: string, id: string): GushSessionSummary { return this.summary(this.mustSession(owner, id)); }

  events(owner: string, id: string, afterSeq = 0): { events: GushSessionEvent[]; lastSeq: number } {
    const session = this.mustSession(owner, id);
    return { events: session.events.filter((event) => event.seq > afterSeq), lastSeq: session.events.at(-1)?.seq ?? afterSeq };
  }

  subscribe(owner: string, id: string, listener: (event: GushSessionEvent) => void): () => void {
    const session = this.mustSession(owner, id);
    session.listeners.add(listener);
    return () => session.listeners.delete(listener);
  }

  async createSession(owner: string, input: { title?: string; cwd?: string; model?: string }): Promise<GushSessionSummary> {
    if (this.closed) throw new GushCodexError("Gush Host 已关闭", 503);
    const mine = this.sessionsFor(owner);
    const limit = this.options.maxSessionsPerOwner ?? 4;
    if (mine.length >= limit) throw new GushCodexError(`Gush 会话数已达上限 ${limit}，先结束旧会话`, 409);
    this.assertConfigured();
    const root = ownerWorkspace(this.options.workspaceRoot, owner);
    const workspace = safeWorkspace(root, input.cwd);
    const model = input.model?.trim() || this.options.model;
    const slot = this.claimRestart(owner);
    const backend = await openGushCodexSession({
      binary: this.options.binary,
      codexHome: join(root, "home"),
      workspace,
      apiKey: slot.token,
      model,
      upstreamBaseUrl: this.options.upstreamBaseUrl,
      turnTimeoutMs: this.options.turnTimeoutMs ?? 10 * 60_000,
      spawnProcess: this.options.spawnProcess,
      onNotification: (method, params) => this.handleNotification(owner, method, params),
      onServerRequest: () => ({ decision: "denied" }),
    }).catch((error) => { throw error; });
    const now = this.now();
    const session: GushSession = {
      id: randomBytes(24).toString("base64url"), owner,
      title: input.title?.trim() || `Gush ${new Date(now).toLocaleString("zh-CN")}`,
      cwd: workspace, model, status: "idle", createdAt: now, lastUsedAt: now,
      turnId: null, error: null, promptChars: 0, backend, events: [], seq: 0, listeners: new Set(),
    };
    this.sessions.set(session.id, session);
    this.options.logger?.info("gush", `session ${session.id} created (owner=${owner.slice(0, 8)}…, model=${model})`);
    return this.summary(session);
  }

  async prompt(owner: string, id: string, text: string): Promise<{ turn: GushTurn; events: GushSessionEvent[] }> {
    const session = this.mustSession(owner, id);
    if (session.status === "busy") throw new GushCodexError("该 Gush 会话正在生成", 409);
    if (session.status === "closed") throw new GushCodexError("该 Gush 会话已关闭", 409);
    const prompt = text.trim();
    if (!prompt) throw new GushCodexError("prompt 不能为空", 400);
    if (prompt.length > 64 * 1024) throw new GushCodexError("prompt 超过 64 KiB", 413);
    const startSeq = session.seq;
    session.status = "busy"; session.error = null; session.promptChars = prompt.length; session.lastUsedAt = this.now();
    this.emit(session, "turn_started", prompt.slice(0, 200));
    try {
      const turn = await session.backend.prompt(prompt);
      session.turnId = turn.turnId;
      session.status = turn.status === "completed" ? "idle" : "error";
      session.error = turn.status === "completed" ? null : (turn.error ?? `回合状态 ${turn.status}`);
      session.lastUsedAt = this.now();
      if (turn.text) this.emit(session, "assistant_message", turn.text);
      this.emit(session, "turn_completed", turn.error ?? turn.status);
      return { turn, events: session.events.filter((event) => event.seq > startSeq) };
    } catch (error) {
      const message = (error as Error).message;
      session.status = "error"; session.error = message; session.lastUsedAt = this.now();
      this.emit(session, "error", message);
      throw error;
    }
  }

  cancel(owner: string, id: string): void {
    const session = this.mustSession(owner, id);
    if (session.status === "busy") { session.backend.cancel(); this.emit(session, "cancel_requested", "已请求取消"); }
  }

  closeSession(owner: string, id: string): void {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) return;
    this.sessions.delete(id); session.status = "closed"; session.listeners.clear();
    try { session.backend.close(); } catch { /* already closed */ }
    this.options.logger?.info("gush", `session ${id} closed`);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer);
    for (const session of this.sessions.values()) { try { session.backend.close(); } catch { /* already closed */ } }
    this.sessions.clear();
  }

  private assertConfigured(): void {
    if (!this.options.binary || !requireExists(this.options.binary)) throw new GushCodexError(`Gush app-server 不存在：${this.options.binary}`, 503, "gush_codex_binary_missing");
    if (!requireExists(this.options.authPath)) throw new GushCodexError(`Gush 登录文件不存在：${this.options.authPath}`, 503, "gush_codex_auth_missing");
  }

  private claimRestart(owner: string): { token: string } {
    const current = this.restarts.get(owner);
    const now = this.now();
    if (current && now - current.at < 3_600_000 && current.count >= MAX_RESTARTS_PER_HOUR) throw new GushCodexError("Gush 一小时内启动次数过多，暂停拉起", 503);
    if (!current || now - current.at >= 3_600_000) this.restarts.set(owner, { count: 1, at: now });
    else current.count += 1;
    return { token: readGushAuthToken(this.options.authPath) };
  }

  private handleNotification(owner: string, method: string, params: unknown): void {
    const body = params as { threadId?: string; turn?: { id?: string }; item?: { text?: string } };
    const session = [...this.sessions.values()].find((item) => item.owner === owner && item.backend.threadId === body?.threadId);
    if (!session) return;
    const text = typeof body?.item?.text === "string" ? body.item.text : undefined;
    this.emit(session, method, text, text ? undefined : params);
  }

  private emit(session: GushSession, type: string, text?: string, raw?: unknown): void {
    session.seq += 1;
    const event: GushSessionEvent = { seq: session.seq, at: this.now(), type, ...(text !== undefined ? { text } : {}), ...(raw !== undefined ? { raw } : {}) };
    session.events.push(event);
    if (session.events.length > MAX_EVENTS) session.events.splice(0, session.events.length - MAX_EVENTS);
    for (const listener of session.listeners) { try { listener(event); } catch { /* subscriber failure is isolated */ } }
  }

  private summary(session: GushSession): GushSessionSummary {
    return { id: session.id, owner: session.owner, title: session.title, cwd: session.cwd, model: session.model, status: session.status, createdAt: session.createdAt, lastUsedAt: session.lastUsedAt, turnId: session.turnId, error: session.error, promptChars: session.promptChars };
  }

  private mustSession(owner: string, id: string): GushSession {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) throw new GushCodexError("Gush 会话不存在", 404);
    return session;
  }

  private sweep(): void {
    const idleMs = (this.options.idleMinutes ?? 30) * 60_000;
    const now = this.now();
    for (const session of [...this.sessions.values()]) if (session.status !== "busy" && now - session.lastUsedAt >= idleMs) this.closeSession(session.owner, session.id);
  }
}

function requireExists(path: string): boolean { return existsSync(path); }
