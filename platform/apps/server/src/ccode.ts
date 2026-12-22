import { createHash, randomBytes } from "node:crypto";
import type { CCodeProcess, CCodeRuntime } from "./ccode-runtime.js";

export class CCodeError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

export interface CCodeSessionSummary {
  id: string;
  title: string;
  status: "running" | "exited";
  createdAt: number;
  lastActivityAt: number;
  exitCode: number | null;
  cols: number;
  rows: number;
}

export type CCodeEvent = { type: "output"; data: string } | { type: "exit"; exitCode: number | null };
interface Session extends CCodeSessionSummary {
  owner: string;
  process: CCodeProcess;
  output: string;
  outputBytes: number;
  listeners: Set<(event: CCodeEvent) => void>;
  subscriptions: Array<{ dispose(): void }>;
  redact: (data: string, final?: boolean) => string;
  inputWindow: number;
  inputBytes: number;
}
interface Ticket { sessionId: string; owner: string; expiresAt: number }

const OUTPUT_LIMIT = 256 * 1024;
const INPUT_LIMIT = 16 * 1024;
const INPUT_RATE = 128 * 1024;
const MAX_HISTORY = 12;
const TICKET_TTL = 30_000;

/** Hold only a possible secret prefix across PTY chunks, never a full transcript. */
export function ccodeStreamRedactor(secrets: string[]): (data: string, final?: boolean) => string {
  const keys = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  let pending = "";
  return (data, final = false) => {
    const text = pending + data;
    pending = "";
    let output = "";
    let literalStart = 0;
    let cursor = 0;
    while (cursor < text.length) {
      // A complete shorter key may still be the prefix of a longer split key.
      if (keys.some((key) => key.length > text.length - cursor && key.startsWith(text.slice(cursor)))) {
        if (!final) pending = text.slice(cursor);
        return output + text.slice(literalStart, cursor) + (final ? "[REDACTED]" : "");
      }
      const match = keys.find((key) => text.startsWith(key, cursor));
      if (match) {
        output += text.slice(literalStart, cursor) + "[REDACTED]";
        cursor += match.length;
        literalStart = cursor;
      } else cursor++;
    }
    return output + text.slice(literalStart);
  };
}

export function parseCCodeSize(value: unknown): { cols: number; rows: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CCodeError("终端尺寸无效");
  const { cols, rows } = value as Record<string, unknown>;
  if (typeof cols !== "number" || typeof rows !== "number" || !Number.isInteger(cols) || !Number.isInteger(rows)
    || cols < 20 || cols > 300 || rows < 5 || rows > 120) throw new CCodeError("终端尺寸须为 20–300 列、5–120 行");
  return { cols, rows };
}

export function parseCCodeSession(value: unknown): { cols: number; rows: number; title: string; mode: "open" | "connect" } {
  const size = parseCCodeSize(value);
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !["cols", "rows", "title", "mode"].includes(key))) throw new CCodeError("不支持自定义命令、参数或工作目录");
  const mode = body.mode ?? "open";
  if (mode !== "open" && mode !== "connect") throw new CCodeError("不支持的客户端模式");
  if (body.title !== undefined && (typeof body.title !== "string" || body.title.trim().length > 60 || /[\x00-\x1f\x7f]/.test(body.title))) throw new CCodeError("会话名称无效");
  return { ...size, mode, title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : "CCode 会话" };
}

export function parseCCodeInput(value: unknown): { type: "input"; data: string } | { type: "resize"; cols: number; rows: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CCodeError("无效的终端消息");
  const body = value as Record<string, unknown>;
  if (body.type === "input" && Object.keys(body).every((key) => key === "type" || key === "data")
    && typeof body.data === "string" && Buffer.byteLength(body.data) <= INPUT_LIMIT) return { type: "input", data: body.data };
  if (body.type === "resize" && Object.keys(body).every((key) => ["type", "cols", "rows"].includes(key))) return { type: "resize", ...parseCCodeSize(body) };
  throw new CCodeError("无效或过大的终端消息");
}

function summary(session: Session): CCodeSessionSummary {
  const { id, title, status, createdAt, lastActivityAt, exitCode, cols, rows } = session;
  return { id, title, status, createdAt, lastActivityAt, exitCode, cols, rows };
}

export class CCodeManager {
  private readonly sessions = new Map<string, Session>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly ownerEpoch = new Map<string, number>();
  private readonly timer: ReturnType<typeof setInterval>;
  private pending = 0;
  private configuring = false;
  private closed = false;
  readonly maxSessions: number;
  readonly idleMinutes: number;
  private readonly now: () => number;

  constructor(readonly runtime: CCodeRuntime, options: { now?: () => number; maxSessions?: number; idleMinutes?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.maxSessions = options.maxSessions ?? 3;
    this.idleMinutes = options.idleMinutes ?? 30;
    this.timer = setInterval(() => this.sweep(), 15_000);
    this.timer.unref();
  }

  async status(owner: string) {
    this.sweep();
    return { ...await this.runtime.status(), sessions: this.list(owner), limits: { maxSessions: this.maxSessions, idleMinutes: this.idleMinutes } };
  }

  list(owner: string): CCodeSessionSummary[] {
    return [...this.sessions.values()].filter((session) => session.owner === owner).map(summary).sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string, owner: string): CCodeSessionSummary { return summary(this.find(id, owner)); }

  async connect(owner: string): Promise<void> {
    this.assertOpen();
    if (this.configuring || this.pending || [...this.sessions.values()].some((session) => session.status === "running")) throw new CCodeError("请先结束运行中的会话，再配置托管账号", 409);
    this.configuring = true;
    try { await this.runtime.connect(); }
    finally { this.configuring = false; }
  }

  async create(owner: string, value: unknown): Promise<CCodeSessionSummary> {
    this.assertOpen();
    this.sweep();
    const options = parseCCodeSession(value);
    if (this.configuring) throw new CCodeError("客户端配置进行中，请稍后重试", 409);
    if (this.pending + [...this.sessions.values()].filter((session) => session.status === "running").length >= this.maxSessions) throw new CCodeError("已达到并发会话上限，请先结束其他会话", 429);
    this.pending++;
    const epoch = this.ownerEpoch.get(owner) ?? 0;
    try {
      const runtimeOptions = this.runtime.ownerWorkspace
        ? { ...options, owner: createHash("sha256").update(owner).digest("hex") }
        : options;
      const spawned = await this.runtime.spawn(runtimeOptions);
      if (this.closed || epoch !== (this.ownerEpoch.get(owner) ?? 0)) {
        try { spawned.process.kill(); } catch { /* process already exited */ }
        throw new CCodeError("会话启动已取消", 410);
      }
      const now = this.now();
      const session: Session = { id: randomBytes(24).toString("base64url"), title: options.title, status: "running", createdAt: now,
        lastActivityAt: now, exitCode: null, cols: options.cols, rows: options.rows, owner, process: spawned.process,
        output: "", outputBytes: 0, listeners: new Set(), subscriptions: [], redact: ccodeStreamRedactor(spawned.secrets), inputWindow: now, inputBytes: 0 };
      this.sessions.set(session.id, session);
      session.subscriptions.push(session.process.onData((data) => this.output(session, session.redact(data))));
      session.subscriptions.push(session.process.onExit((event) => this.finish(session, event.exitCode)));
      this.pruneHistory(owner);
      return summary(session);
    } finally { this.pending--; }
  }

  stop(id: string, owner: string): void {
    const session = this.find(id, owner);
    if (session.status === "running") {
      try { session.process.kill(); } catch { /* process already exited */ }
      this.finish(session, null);
    }
    for (const [key, ticket] of this.tickets) if (ticket.sessionId === id) this.tickets.delete(key);
  }

  stopOwner(owner: string): void {
    this.ownerEpoch.set(owner, (this.ownerEpoch.get(owner) ?? 0) + 1);
    for (const session of this.sessions.values()) if (session.owner === owner) this.stop(session.id, owner);
    for (const [key, ticket] of this.tickets) if (ticket.owner === owner) this.tickets.delete(key);
  }

  ticket(id: string, owner: string): { ticket: string; expiresAt: number } {
    this.find(id, owner);
    this.sweep();
    for (const [key, ticket] of this.tickets) if (ticket.sessionId === id) this.tickets.delete(key);
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + TICKET_TTL;
    this.tickets.set(this.ticketHash(ticket), { sessionId: id, owner, expiresAt });
    return { ticket, expiresAt };
  }

  consumeTicket(id: string, owner: string, ticket: string): void {
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new CCodeError("终端连接票据无效或已过期", 401);
    const key = this.ticketHash(ticket);
    const found = this.tickets.get(key);
    // A failed request from another principal cannot consume the legitimate ticket.
    if (!found || found.owner !== owner || found.sessionId !== id) throw new CCodeError("终端连接票据无效或已过期", 401);
    this.tickets.delete(key);
    if (found.expiresAt <= this.now()) throw new CCodeError("终端连接票据无效或已过期", 401);
    this.find(id, owner);
  }

  attach(id: string, owner: string, listener: (event: CCodeEvent) => void): { session: CCodeSessionSummary; replay: string; dispose(): void } {
    const session = this.find(id, owner);
    if (session.listeners.size >= 2) throw new CCodeError("此会话已在两个终端窗口中打开", 429);
    session.listeners.add(listener);
    return { session: summary(session), replay: session.output, dispose: () => { session.listeners.delete(listener); } };
  }

  input(id: string, owner: string, value: unknown): void {
    const session = this.find(id, owner);
    if (session.status !== "running") throw new CCodeError("会话已结束", 410);
    const input = parseCCodeInput(value);
    const now = this.now();
    if (input.type === "input") {
      if (now - session.inputWindow >= 1000) { session.inputWindow = now; session.inputBytes = 0; }
      session.inputBytes += Buffer.byteLength(input.data);
      if (session.inputBytes > INPUT_RATE) throw new CCodeError("终端输入过于频繁", 429);
      if (input.data) { session.lastActivityAt = now; session.process.write(input.data); }
    } else {
      if (session.cols === input.cols && session.rows === input.rows) return;
      session.process.resize(input.cols, input.rows);
      session.cols = input.cols;
      session.rows = input.rows;
    }
  }

  sweep(): void {
    const now = this.now();
    for (const [key, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(key);
    for (const session of this.sessions.values()) {
      if (session.status === "running" && (now - session.lastActivityAt >= this.idleMinutes * 60_000 || now - session.createdAt >= 8 * 60 * 60_000)) this.stop(session.id, session.owner);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const session of this.sessions.values()) this.stop(session.id, session.owner);
    this.tickets.clear();
    this.sessions.clear();
    this.runtime.close?.();
  }

  private find(id: string, owner: string): Session {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) throw new CCodeError("会话不存在", 404);
    return session;
  }

  private assertOpen(): void { if (this.closed) throw new CCodeError("终端服务已关闭", 503); }
  private ticketHash(ticket: string): string { return createHash("sha256").update(ticket).digest("hex"); }

  private output(session: Session, data: string): void {
    if (!data || session.status !== "running") return;
    session.output += data;
    session.outputBytes += Buffer.byteLength(data);
    if (session.outputBytes > OUTPUT_LIMIT) {
      let start = Math.max(0, session.output.length - OUTPUT_LIMIT / 4);
      // Avoid introducing an unpaired UTF-16 surrogate when trimming replay.
      if (start > 0 && /[\uDC00-\uDFFF]/.test(session.output[start] ?? "")) start++;
      session.output = session.output.slice(start);
      session.outputBytes = Buffer.byteLength(session.output);
    }
    for (const listener of session.listeners) { try { listener({ type: "output", data }); } catch { session.listeners.delete(listener); } }
  }

  private finish(session: Session, exitCode: number | null): void {
    if (session.status === "exited") return;
    this.output(session, session.redact("", true));
    session.status = "exited";
    session.exitCode = exitCode;
    for (const subscription of session.subscriptions.splice(0)) subscription.dispose();
    for (const listener of session.listeners) { try { listener({ type: "exit", exitCode }); } catch { /* transport already closed */ } }
    session.listeners.clear();
    // Do not keep credentials or a live PTY reference in exited session history.
    session.redact = () => "";
    this.pruneHistory(session.owner);
  }

  private pruneHistory(owner: string): void {
    // Map insertion order is creation order; sorting by createdAt alone would drop
    // the newest sessions when several share the same millisecond timestamp.
    const exited = [...this.sessions.values()].filter((session) => session.status === "exited");
    for (const session of exited.slice(0, Math.max(0, exited.length - MAX_HISTORY))) {
      this.sessions.delete(session.id);
      for (const [key, ticket] of this.tickets) if (ticket.sessionId === session.id) this.tickets.delete(key);
    }
    if (![...this.sessions.values()].some((session) => session.owner === owner)) this.ownerEpoch.delete(owner);
  }
}
