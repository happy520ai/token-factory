import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";

export const LEAK_CHECK_TYPES = ["phone", "email", "id", "qq"] as const;
export const LEAK_CHECK_FIELDS = ["id", "name", "receiver", "nickname", "phone", "address", "car", "email", "qq", "weibo", "contact", "company", "source"] as const;
export type LeakCheckType = typeof LEAK_CHECK_TYPES[number];
export type LeakCheckField = typeof LEAK_CHECK_FIELDS[number];
export interface LeakCheckQuery { type: LeakCheckType; q: string }
export interface LeakCheckResult {
  type: LeakCheckType;
  queryMasked: string;
  matched: boolean;
  recordCount: number;
  truncated: boolean;
  depthReached: number;
  fields: Record<LeakCheckField, string[]>;
}
export interface LeakCheckStatus {
  state: "ready" | "unconfigured" | "error";
  configured: boolean;
  ready: boolean;
  message: string;
  version: "3.0.0";
  upstream: string;
  supportedTypes: readonly LeakCheckType[];
  gatewayEnabled: boolean;
  limits: { maxDepth: number; maxRecords: number; queriesPerMinute: number };
  privacy: { localOnly: true; maskedOnly: true; queryHistory: false };
}

export class LeakCheckError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

export function detectLeakCheckQuery(value: unknown): LeakCheckQuery {
  if (typeof value !== "string" || value.length > 254 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new LeakCheckError("请输入单个手机号、邮箱、身份证号或 QQ 号（最长 254 字符）");
  }
  const q = value.trim();
  // 邮箱中的连字符和加号有意义，不能沿用上游对所有输入统一去连字符的清洗。
  if (/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(q)) {
    return { type: "email", q };
  }
  const cleaned = q.replace(/[ \-()]/g, "");
  if (/^(?:1\d{10}|\+\d{6,15})$/.test(cleaned)) return { type: "phone", q: cleaned };
  if (/^(?:\d{17}[\dXx]|[A-Za-z][12]\d{8})$/.test(cleaned)) return { type: "id", q: cleaned.toUpperCase() };
  if (/^\d{5,11}$/.test(cleaned)) return { type: "qq", q: String(Number(cleaned)) };
  throw new LeakCheckError("请输入有效的手机号、邮箱、身份证号或 QQ 号；不支持姓名、模糊搜索或批量查询");
}

// 只读查询在独立线程中运行；大库缺索引时也不会卡住网关事件循环。
// 保持为自包含源码，源码开发、单文件服务包和 Electron 均无需额外 worker 文件。
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const fields = ["id", "name", "receiver", "nickname", "phone", "address", "car", "email", "qq", "weibo", "contact", "company", "source"];
const identities = ["id", "phone", "email", "qq"];
function mask(field, value) {
  const v = String(value ?? "").trim();
  if (!v) return "";
  if (field === "phone") return v.length < 7 ? "***" : v.slice(0, 2) + "*******" + v.slice(-2);
  if (field === "id") return v.length < 10 ? "***" : v.slice(0, 2) + "********" + v.slice(-2);
  if (field === "email") {
    const at = v.indexOf("@");
    return at < 1 ? "***" : v.slice(0, Math.min(at, 2)) + "***" + v.slice(at);
  }
  if (field === "qq" || field === "weibo") return v.length <= 3 ? "*".repeat(v.length) : "*".repeat(v.length - 3) + v.slice(-3);
  if (["name", "nickname", "receiver", "contact"].includes(field)) return v.length === 1 ? "*" : "*" + Array.from(v).slice(-1).join("");
  if (field === "car") return v.length <= 2 ? v[0] + "*" : v.slice(0, 2) + "*".repeat(v.length - 2);
  if (field === "address" || field === "company") return v.slice(0, 2) + "****";
  return v;
}
let db;
try {
  db = new DatabaseSync(workerData.path, { readOnly: true, enableExtensions: false });
  db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 1000; PRAGMA cache_size = -8192; PRAGMA mmap_size = 0;");
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('person', 'source')").all();
  const personColumns = new Set(db.prepare("PRAGMA table_info(person)").all().map((c) => c.name));
  const sourceColumns = new Set(db.prepare("PRAGMA table_info(source)").all().map((c) => c.name));
  if (tables.length !== 2 || !fields.filter((f) => f !== "source").every((f) => personColumns.has(f)) || !personColumns.has("source_id") || !sourceColumns.has("id") || !sourceColumns.has("source")) throw new Error("invalid schema");
  // 上游 person 可以使用隐式 rowid，也可以显式声明 rowid。
  db.prepare("SELECT rowid FROM person LIMIT 0").all();
  if (workerData.operation === "status") {
    parentPort.postMessage({ ok: true, value: null });
  } else {
    const query = workerData.query;
    let frontier = Object.fromEntries(identities.map((f) => [f, new Set()]));
    const visited = Object.fromEntries(identities.map((f) => [f, new Set()]));
    function add(target, field, value) {
      if (value === null || value === undefined || !String(value).trim()) return;
      const v = String(value).trim();
      target[field].add(v);
      if (field === "id") { target[field].add(v.toUpperCase()); target[field].add(v.toLowerCase()); }
    }
    add(frontier, query.type, query.q);
    const records = new Map();
    let truncated = false;
    let depthReached = 0;
    const columns = fields.filter((f) => f !== "source").map((f) => 'substr(p."' + f + '", 1, 512) AS "' + f + '"').join(", ");
    search: for (let depth = 0; depth < 2; depth += 1) {
      if (!identities.some((f) => frontier[f].size)) break;
      depthReached = depth + 1;
      const next = Object.fromEntries(identities.map((f) => [f, new Set()]));
      for (const field of identities) {
        const values = [...frontier[field]].filter((v) => !visited[field].has(v));
        if (!values.length) continue;
        values.forEach((v) => visited[field].add(v));
        const statement = db.prepare('SELECT p.rowid AS _rowid, ' + columns + ', substr(s.source, 1, 256) AS source FROM person p LEFT JOIN source s ON p.source_id = s.id WHERE p."' + field + '" IN (' + values.map(() => "?").join(",") + ') LIMIT 65');
        statement.setReadBigInts(true);
        for (const row of statement.all(...values)) {
          const key = String(row._rowid);
          if (records.has(key)) continue;
          if (records.size >= 64) { truncated = true; break search; }
          records.set(key, row);
          for (const identity of identities) add(next, identity, row[identity]);
        }
      }
      frontier = Object.fromEntries(identities.map((f) => [f, new Set([...next[f]].filter((v) => !visited[f].has(v)))]));
    }
    const aggregated = Object.fromEntries(fields.map((f) => [f, [...new Set([...records.values()].map((row) => mask(f, row[f])).filter(Boolean))].sort()]));
    parentPort.postMessage({ ok: true, value: { type: query.type, queryMasked: mask(query.type, query.q), matched: records.size > 0, recordCount: records.size, truncated, depthReached, fields: aggregated } });
  }
} catch {
  // 数据库错误可能含 SQL 或文件路径，不向父线程发送原始异常。
  parentPort.postMessage({ ok: false });
} finally {
  if (db) db.close();
  parentPort.close();
}
`;

export interface LeakCheckOptions {
  dataDir: string;
  dbPath?: string;
  gatewayEnabled?: boolean;
  timeoutMs?: number;
}

export class LeakCheck {
  readonly gatewayEnabled: boolean;
  private readonly path: string;
  private readonly explicitlyConfigured: boolean;
  private readonly timeoutMs: number;
  private readonly workers = new Set<Worker>();
  private closed = false;

  constructor(options: LeakCheckOptions) {
    this.explicitlyConfigured = Boolean(options.dbPath?.trim());
    this.path = this.explicitlyConfigured ? resolve(options.dbPath!.trim()) : join(options.dataDir, "leak-check", "leak-check.db");
    this.gatewayEnabled = options.gatewayEnabled ?? false;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async status(): Promise<LeakCheckStatus> {
    const status: LeakCheckStatus = {
      state: "unconfigured", configured: this.explicitlyConfigured || existsSync(this.path), ready: false,
      message: "未配置获授权的数据源；请设置 CODING_HUB_LEAK_CHECK_DB 或放置兼容的本地数据库",
      version: "3.0.0", upstream: "https://github.com/garinasset/leak-check", supportedTypes: LEAK_CHECK_TYPES,
      gatewayEnabled: this.gatewayEnabled, limits: { maxDepth: 2, maxRecords: 64, queriesPerMinute: 30 },
      privacy: { localOnly: true, maskedOnly: true, queryHistory: false },
    };
    if (!status.configured) return status;
    try {
      await this.run("status");
      return { ...status, state: "ready", ready: true, message: "本地数据源可用；仅返回脱敏结果，不保存查询记录" };
    } catch {
      return { ...status, state: "error", message: "数据源不可用：请在服务器检查文件权限、兼容表结构及查询超时；不会自动创建空库" };
    }
  }

  async query(value: unknown): Promise<LeakCheckResult> {
    const query = detectLeakCheckQuery(value);
    if (!existsSync(this.path)) throw new LeakCheckError("未配置可用的本地数据源，不能据此判断是否泄漏", 503);
    return this.run("query", query) as Promise<LeakCheckResult>;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.workers].map((worker) => worker.terminate()));
  }

  private run(operation: "status" | "query", query?: LeakCheckQuery): Promise<unknown> {
    if (this.closed) return Promise.reject(new LeakCheckError("工具已停止", 503));
    if (this.workers.size >= 4) return Promise.reject(new LeakCheckError("查询繁忙，请稍后重试", 503));
    return new Promise((resolveValue, reject) => {
      const worker = new Worker(WORKER_SOURCE, {
        eval: true, workerData: { path: this.path, operation, query },
        resourceLimits: { maxOldGenerationSizeMb: 64 },
      });
      this.workers.add(worker);
      let settled = false;
      const finish = (error?: LeakCheckError, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.workers.delete(worker);
        void worker.terminate();
        if (error) reject(error); else resolveValue(value);
      };
      const timer = setTimeout(() => finish(new LeakCheckError("本地查询超时，请检查数据源索引后重试", 504)), this.timeoutMs);
      worker.once("message", (message: { ok: boolean; value?: unknown }) => {
        finish(message.ok ? undefined : new LeakCheckError("本地数据源不可用，请检查文件权限或表结构", 503), message.value);
      });
      worker.once("error", () => finish(new LeakCheckError("本地查询失败，请检查服务器运行环境", 503)));
      worker.once("exit", () => finish(new LeakCheckError("本地查询已停止", 503)));
    });
  }
}
