/**
 * 工作看板（work board）后端。
 *
 * 一块看板回答两个问题：
 * 1. 谁在供模型 —— 账号 × 模型的供给关系、跑了多少、成功率/速度如何；
 * 2. 刚才发生了什么 —— 窗口内的请求明细（成功/错误/进行中）。
 *
 * 数据来源与口径纪律（宁可标「缺测」，也不编数）：
 * - Agent2API 引擎明细（requests 表）是主口径：带账号、token、TTFB、错误文本。
 * - 平台网关记录（gateway_requests）只有 ts/token_id/engine/model/status/ms/stream，
 *   没有账号、没有 token、没有 TTFT。它与 Agent2API 明细重叠，所以只取其中
 *   Magpie 侧（Magpie 没有明细库）；Agent2API 的网关行被丢弃以免重复计数。
 * - 实时行来自网关层（内存上限 1000），只有模型/引擎，没有账号归属，
 *   因此绝不摊到账号统计里，只进明细列表与 summary.active。
 * - Magpie 只有 provider 级身份（模型前缀），没有单 key 账号归属。
 * - is_test = 1 是引擎自己的探测行，全部排除。
 * - 缺文件 / 缺列 / 上游不可用 → 写 notes 降级说明，不伪造数据。
 *
 * 统计口径：
 * - 速度 = completion_tokens / (duration_ms - first_response_ms)，只统计正时长样本；
 *   这是「首个响应字节之后仍在生成」的近似，不是严格的首 token 时间。
 * - TTFB 来自引擎的 first_response_ms，是首响应字节时间，不冒充首 token 时间。
 * - 全部 SQL 参数化，窗口/分页有界，不做无界历史扫描。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import type { MeshAccountRow, MeshSnapshot } from "./mesh.js";
import type { PlatformService } from "./service.js";
import { buildWorkBoardHistory } from "./workboard-history.js";
import { liveGatewayRequests, subscribeGatewayLive } from "./workboard-live.js";
import type {
  WorkBoardAccountRow,
  WorkBoardEngine,
  WorkBoardEngineFilter,
  WorkBoardHistory,
  WorkBoardHistoryGrain,
  WorkBoardLastUsedSource,
  WorkBoardQuery,
  WorkBoardRequest,
  WorkBoardSnapshot,
  WorkBoardStatusFilter,
  WorkBoardSummary,
  WorkBoardSupply,
  WorkBoardWindow,
} from "./workboard-types.js";

export type {
  WorkBoardAccountRow,
  WorkBoardEngine,
  WorkBoardEngineFilter,
  WorkBoardHistory,
  WorkBoardHistoryGrain,
  WorkBoardLastUsedSource,
  WorkBoardQuery,
  WorkBoardRequest,
  WorkBoardSnapshot,
  WorkBoardStatusFilter,
  WorkBoardSummary,
  WorkBoardSupply,
  WorkBoardWindow,
} from "./workboard-types.js";

/** 单页最大条数。 */
export const WORKBOARD_MAX_LIMIT = 100;
/** 默认单页条数。 */
export const WORKBOARD_DEFAULT_LIMIT = 50;
/** 最大偏移量：避免有人用巨大 offset 把服务端变成排序机。 */
export const WORKBOARD_MAX_OFFSET = 10_000;
/** 供给关系条数上限。 */
export const WORKBOARD_MAX_SUPPLIES = 500;
/** 错误摘要最大长度。 */
const ERROR_MAX_LENGTH = 240;
/** 全历史 last-used 聚合每 5 分钟刷新，避免看板轮询反复扫描大表。 */
const LAST_USED_CACHE_TTL_MS = 5 * 60_000;
const LAST_USED_CACHE_LIMIT = 8;
/** 调度网冷计算会串并行查询许多模型队列，首次等待必须有上界。 */
const WORKBOARD_MESH_WAIT_MS = 750;

type LastUsedIndex = Map<string, { lastTs: number | null }>;
interface LastUsedCacheEntry {
  at: number;
  value: LastUsedIndex;
}
const agent2ApiLastUsedCache = new Map<string, LastUsedCacheEntry>();
const gatewayLastUsedCache = new Map<string, LastUsedCacheEntry>();

const WINDOWS: readonly (1 | 24 | 168)[] = [1, 24, 168];
const HISTORY_GRAINS: readonly WorkBoardHistoryGrain[] = ["hour", "day", "week", "month", "year"];
const ENGINES: readonly WorkBoardEngineFilter[] = ["all", "agent2api", "magpie"];
const STATUSES: readonly WorkBoardStatusFilter[] = ["all", "success", "error", "active"];

/** 参数非法；路由层翻译成 400。 */
export class WorkBoardQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkBoardQueryError";
  }
}

// ── 参数解析 ────────────────────────────────────────────────────────────────

export interface WorkBoardHistoryQuery {
  grain: WorkBoardHistoryGrain;
  from: string;
  to: string;
  engine: "all" | WorkBoardEngine;
  model: string | null;
}

function localDateString(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function parseWorkBoardHistoryQuery(raw: Record<string, unknown> | undefined | null, now = Date.now()): WorkBoardHistoryQuery {
  const source = raw ?? {};
  const grainText = textOf(source.grain) ?? "day";
  if (!HISTORY_GRAINS.includes(grainText as WorkBoardHistoryGrain)) {
    throw new WorkBoardQueryError("grain 必须是 hour / day / week / month / year 之一");
  }
  const today = localDateString(new Date(now));
  const to = boundedText(source.to, "to") ?? today;
  const fromDefault = new Date(now);
  fromDefault.setHours(0, 0, 0, 0);
  if (grainText === "hour") fromDefault.setDate(fromDefault.getDate());
  else if (grainText === "week") fromDefault.setDate(fromDefault.getDate() - 27);
  else if (grainText === "month") fromDefault.setMonth(fromDefault.getMonth() - 11);
  else if (grainText === "year") fromDefault.setFullYear(fromDefault.getFullYear() - 4);
  else fromDefault.setDate(fromDefault.getDate() - 29);
  const from = boundedText(source.from, "from") ?? localDateString(fromDefault);
  const validDate = (value: string): boolean => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00`);
    return Number.isFinite(date.getTime()) && localDateString(date) === value;
  };
  if (!validDate(from) || !validDate(to)) throw new WorkBoardQueryError("from/to 必须是有效的 YYYY-MM-DD 本地日期");
  if (from > to) throw new WorkBoardQueryError("from 不能晚于 to");
  const engineText = textOf(source.engine) ?? "all";
  if (!ENGINES.includes(engineText as WorkBoardEngineFilter)) throw new WorkBoardQueryError("engine 必须是 all / agent2api / magpie 之一");
  return { grain: grainText as WorkBoardHistoryGrain, from, to, engine: engineText as "all" | WorkBoardEngine, model: boundedText(source.model, "model") };
}

function textOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    const last = value[value.length - 1];
    return last === undefined ? null : textOf(last);
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function integerOf(value: unknown): number | null {
  const text = textOf(value);
  if (text === null) return null;
  const trimmed = text.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function boundedText(value: unknown, field: string): string | null {
  const text = textOf(value);
  if (text === null) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.length > 256) throw new WorkBoardQueryError(`${field} 长度不能超过 256`);
  return trimmed;
}

/**
 * 把查询串规整成带边界校验的查询对象。
 *
 * 非法参数一律抛 WorkBoardQueryError（→ 400），不做静默兜底，
 * 否则调用方会拿到一份「看起来对、其实是默认窗口」的数据。
 */
export function parseWorkBoardQuery(raw: Record<string, unknown> | undefined | null): WorkBoardQuery {
  const source = raw ?? {};

  const hoursRaw = textOf(source.hours);
  let hours: WorkBoardWindow = 24;
  if (hoursRaw?.trim() === "today") {
    hours = "today";
  } else if (hoursRaw !== null && hoursRaw.trim() !== "") {
    const parsed = integerOf(hoursRaw);
    if (parsed === null || !WINDOWS.includes(parsed as 1 | 24 | 168)) {
      throw new WorkBoardQueryError(`hours 必须是 today / ${WINDOWS.join(" / ")} 之一`);
    }
    hours = parsed as 1 | 24 | 168;
  }

  const engineRaw = textOf(source.engine);
  let engine: WorkBoardEngineFilter = "all";
  if (engineRaw !== null && engineRaw.trim() !== "") {
    const value = engineRaw.trim();
    if (!ENGINES.includes(value as WorkBoardEngineFilter)) {
      throw new WorkBoardQueryError("engine 必须是 all / agent2api / magpie 之一");
    }
    engine = value as WorkBoardEngineFilter;
  }

  const statusRaw = textOf(source.status);
  let status: WorkBoardStatusFilter = "all";
  if (statusRaw !== null && statusRaw.trim() !== "") {
    const value = statusRaw.trim();
    if (!STATUSES.includes(value as WorkBoardStatusFilter)) {
      throw new WorkBoardQueryError("status 必须是 all / success / error / active 之一");
    }
    status = value as WorkBoardStatusFilter;
  }

  const limitRaw = textOf(source.limit);
  let limit = WORKBOARD_DEFAULT_LIMIT;
  if (limitRaw !== null && limitRaw.trim() !== "") {
    const parsed = integerOf(limitRaw);
    if (parsed === null || parsed < 1 || parsed > WORKBOARD_MAX_LIMIT) {
      throw new WorkBoardQueryError(`limit 必须是 1~${WORKBOARD_MAX_LIMIT} 的整数`);
    }
    limit = parsed;
  }

  const offsetRaw = textOf(source.offset);
  let offset = 0;
  if (offsetRaw !== null && offsetRaw.trim() !== "") {
    const parsed = integerOf(offsetRaw);
    if (parsed === null || parsed < 0 || parsed > WORKBOARD_MAX_OFFSET) {
      throw new WorkBoardQueryError(`offset 必须是 0~${WORKBOARD_MAX_OFFSET} 的整数`);
    }
    offset = parsed;
  }

  return {
    hours,
    engine,
    accountId: boundedText(source.accountId, "accountId"),
    model: boundedText(source.model, "model"),
    status,
    limit,
    offset,
  };
}

// ── 脱敏 ────────────────────────────────────────────────────────────────────

/**
 * 错误文本摘要：去掉凭证、去掉上游原文正文、限长。
 *
 * 引擎的 error 列里出现过 Bearer <token>、AppId:xxx、sk-xxx 这类内容，
 * 看板会把它原样透给前端，所以必须先脱敏；上游原文（响应正文片段）一律截断。
 */
export function redactErrorText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text) return null;
  // 正文标记可能出现在开头（cut === 0），此时整条都是正文，整段丢弃。
  const cut = text.search(/(上游原文|响应正文|请求正文|response body|request body|raw body)/i);
  if (cut >= 0) {
    const head = text.slice(0, cut).trim();
    text = head ? `${head} …` : "";
  }
  if (!text) return null;
  text = text
    .replace(/(bearer\s+)([A-Za-z0-9\-._~+/=]{6,})/gi, "$1***")
    .replace(/\b(?:sk|rk|pk|ak)[-_][A-Za-z0-9\-._]{8,}/gi, "***")
    .replace(
      /\b(api[_-]?key|apikey|access[_-]?key|secret|token|password|passwd|authorization|cookie|appid|app[_-]?secret|access[_-]?keyid)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;)"'\]}]+)/gi,
      "$1$2***",
    )
    // 形如 AppId:**Kn2m 的掩码凭证：整段替换。
    .replace(/\b(appid|app_id|appsecret|app_secret)\b(\s*[:=]\s*)(\*+[A-Za-z0-9*._-]*)/gi, "$1$2***")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "***");
  if (text.length > ERROR_MAX_LENGTH) text = `${text.slice(0, ERROR_MAX_LENGTH)}…`;
  return text;
}

// ── 状态判定 ────────────────────────────────────────────────────────────────

type RequestState = WorkBoardRequest["state"];

/**
 * 状态判定：HTTP 码优先，其次错误文本。
 *
 * 引擎里存在 status = 200 但 error 非空（响应流未完整下发）的行——它们不是成功。
 * 状态缺失（status = 0）且无错误文本时判为 unknown，既不算成功也不算失败。
 */
export function classifyRequest(status: number | null, error: string | null): RequestState {
  if (status !== null && status >= 400) return "error";
  if (error) return "error";
  if (status !== null && status >= 200 && status < 400) return "success";
  return "unknown";
}

/** SQL 侧与 classifyRequest 等价的错误条件。 */
const SQL_ERROR = "(CAST(status AS INTEGER) >= 400 OR (error IS NOT NULL AND error <> ''))";
/** SQL 侧与 classifyRequest 等价的成功条件。 */
const SQL_SUCCESS =
  "(CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 AND (error IS NULL OR error = ''))";
/** 有效生成窗口：completion_tokens 为正，且 duration 严格大于首响应时间（正时长）。 */
const SQL_GEN = "(completion_tokens > 0 AND duration_ms > first_response_ms)";

function numberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function intOrNull(value: unknown): number | null {
  const parsed = numberOrNull(value);
  return parsed === null ? null : Math.trunc(parsed);
}

// ── 依赖注入 ────────────────────────────────────────────────────────────────

/** 看板的外部依赖；测试可以注入临时数据库路径与假的账号/实时源。 */
export interface WorkBoardDeps {
  /** Agent2API 明细库（requests 表）。 */
  agent2apiDbPath: string | null;
  /** 平台库（gateway_requests 表）。 */
  platformDbPath: string | null;
  /** 账号清单 + 候选队列（通常来自调度网缓存）。 */
  mesh: () => Promise<MeshSnapshot>;
  /** 可立即返回最近一次计算结果；供慢刷新时 stale-while-revalidate。 */
  meshStale?: () => MeshSnapshot | null;
  /** 实时请求（网关层）。 */
  live: () => WorkBoardRequest[];
  /** 时钟，便于测试固定时间。 */
  now?: () => number;
}

async function meshWithin(
  load: () => Promise<MeshSnapshot>,
  stale: (() => MeshSnapshot | null) | undefined,
  waitMs: number,
  now: number,
): Promise<{ snapshot: MeshSnapshot | null; staleAgeMs: number | null }> {
  const current = stale?.() ?? null;
  const pending: Promise<{ snapshot: MeshSnapshot | null; error: Error | null }> = load().then(
    (snapshot) => ({ snapshot, error: null }),
    (error: unknown) => ({ snapshot: null, error: error instanceof Error ? error : new Error(String(error)) }),
  );
  if (current) {
    return { snapshot: current, staleAgeMs: Math.max(0, now - current.generatedAt) };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  const result = await Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
  if (!result) return { snapshot: null, staleAgeMs: null };
  if (result.error) throw result.error;
  return { snapshot: result.snapshot, staleAgeMs: null };
}

interface Row {
  request: WorkBoardRequest;
  ts: number;
  /** 排序优先级：live(0) → agent2api(1) → gateway(2)。 */
  rank: number;
  /** 同 ts 时的次级序号（越大越靠前）。 */
  seq: number;
}

interface Scope {
  where: string[];
  params: SqlParam[];
}

/** node:sqlite 允许绑定的参数类型（与 SQLInputValue 对齐）。 */
type SqlParam = null | number | bigint | string | Uint8Array;

/** Agent2API 明细的作用域：窗口 + 排除探测行 + 模型/账号过滤。 */
function scopeForAgent2Api(query: WorkBoardQuery, since: number, until: number): Scope {
  const where = ["ts >= ?", "ts < ?", "is_test = 0"];
  const params: SqlParam[] = [since, until];
  if (query.model) {
    where.push("(model = ? OR client_model = ? OR upstream_model = ?)");
    params.push(query.model, query.model, query.model);
  }
  if (query.accountId) {
    where.push("account_id = ?");
    params.push(query.accountId);
  }
  return { where, params };
}

/**
 * 平台网关记录的作用域。
 *
 * 只取 engine = 'magpie'：Agent2API 的网关行与引擎明细重叠（会重复计数），
 * direct（语音直连）不属于账号供给体系。
 *
 * 网关层**没有账号维度**，因此带 accountId 筛选时 Magpie 侧一律排除：
 * Magpie 只有 provider 级身份，把它摊到某个具体账号下是编造归属。
 */
function scopeForGateway(query: WorkBoardQuery, since: number, until: number): Scope {
  const where = ["ts >= ?", "ts < ?", "engine = ?"];
  const params: SqlParam[] = [since, until, "magpie"];
  if (query.model) {
    where.push("model = ?");
    params.push(query.model);
  }
  if (query.accountId) {
    // 没有账号归属可匹配：排除全部网关行。
    where.push("1 = 0");
  }
  return { where, params };
}

/** 网关层的状态条件：gateway_requests 没有 error 列，只能按状态码判。 */
const SQL_GW_ERROR = "(CAST(status AS INTEGER) >= 400)";
const SQL_GW_SUCCESS = "(CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400)";

/**
 * 状态筛选在 SQL 侧的条件。
 *
 * 两种来源的表结构不同：Agent2API 明细有 error 列（200 也可能是失败），
 * 网关层没有 error 列，只能按状态码判。混用会直接 SQL 报错。
 * active 只存在于实时行，历史行一律不匹配。
 */
function statusClause(
  filter: WorkBoardStatusFilter,
  source: "agent2api" | "gateway",
): { sql: string; params: SqlParam[] } {
  if (filter === "success") {
    return { sql: source === "agent2api" ? SQL_SUCCESS : SQL_GW_SUCCESS, params: [] };
  }
  if (filter === "error") {
    return { sql: source === "agent2api" ? SQL_ERROR : SQL_GW_ERROR, params: [] };
  }
  if (filter === "active") return { sql: "1 = 0", params: [] };
  return { sql: "1 = 1", params: [] };
}

function liveScoped(row: WorkBoardRequest, query: WorkBoardQuery): boolean {
  if (query.engine === "agent2api" && row.engine !== "agent2api") return false;
  if (query.engine === "magpie" && row.engine !== "magpie") return false;
  if (query.model && row.model !== query.model) return false;
  // 实时行没有账号归属，账号筛选下不出现，也绝不摊入账号统计。
  if (query.accountId) return false;
  return true;
}

function liveVisible(row: WorkBoardRequest, query: WorkBoardQuery): boolean {
  if (!liveScoped(row, query)) return false;
  if (query.status === "all") return true;
  return row.state === query.status;
}

// ── 采集 ────────────────────────────────────────────────────────────────────

interface UsageAggregate {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  measuredUsageRequests: number;
}

interface Agent2ApiAggregate extends UsageAggregate {
  requests: number;
  errors: number;
  successes: number;
  msSum: number;
  msCount: number;
  ttftSum: number;
  ttftCount: number;
  genTokens: number;
  genMs: number;
}

interface GatewayAggregate extends UsageAggregate {
  requests: number;
  errors: number;
  successes: number;
  msSum: number;
  msCount: number;
}

const EMPTY_USAGE: UsageAggregate = {
  inputTokens: null,
  cacheReadTokens: null,
  outputTokens: null,
  totalTokens: null,
  measuredUsageRequests: 0,
};
const EMPTY_A2A: Agent2ApiAggregate = {
  ...EMPTY_USAGE,
  requests: 0,
  errors: 0,
  successes: 0,
  msSum: 0,
  msCount: 0,
  ttftSum: 0,
  ttftCount: 0,
  genTokens: 0,
  genMs: 0,
};
const EMPTY_GW: GatewayAggregate = { ...EMPTY_USAGE, requests: 0, errors: 0, successes: 0, msSum: 0, msCount: 0 };

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((row) => row.name === column);
}

function readAgent2ApiAggregate(db: DatabaseSync, scope: Scope): Agent2ApiAggregate {
  const cacheSql = hasColumn(db, "requests", "cache_read_tokens") ? "cache_read_tokens" : "NULL";
  const sql =
    "SELECT COUNT(*) AS requests, " +
    `SUM(CASE WHEN ${SQL_ERROR} THEN 1 ELSE 0 END) AS errors, ` +
    `SUM(CASE WHEN ${SQL_SUCCESS} THEN 1 ELSE 0 END) AS successes, ` +
    "SUM(CASE WHEN duration_ms > 0 THEN duration_ms ELSE 0 END) AS ms_sum, " +
    "SUM(CASE WHEN duration_ms > 0 THEN 1 ELSE 0 END) AS ms_count, " +
    "SUM(CASE WHEN first_response_ms > 0 THEN first_response_ms ELSE 0 END) AS ttft_sum, " +
    "SUM(CASE WHEN first_response_ms > 0 THEN 1 ELSE 0 END) AS ttft_count, " +
    `SUM(CASE WHEN ${SQL_GEN} THEN completion_tokens ELSE 0 END) AS gen_tokens, ` +
    `SUM(CASE WHEN ${SQL_GEN} THEN duration_ms - first_response_ms ELSE 0 END) AS gen_ms, ` +
    `SUM(CASE WHEN prompt_tokens IS NOT NULL THEN MAX(0, prompt_tokens - COALESCE(${cacheSql}, 0)) END) AS input_tokens, ` +
    `SUM(${cacheSql}) AS cache_tokens, SUM(completion_tokens) AS output_tokens, ` +
    "SUM(total_tokens) AS total_tokens, " +
    `SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 AND (error IS NULL OR error = '') AND (COALESCE(prompt_tokens, 0) > 0 OR COALESCE(completion_tokens, 0) > 0 OR COALESCE(total_tokens, 0) > 0 OR COALESCE(${cacheSql}, 0) > 0) THEN 1 ELSE 0 END) AS usage_requests ` +
    `FROM requests WHERE ${scope.where.join(" AND ")}`;
  const row = db.prepare(sql).get(...scope.params) as Record<string, unknown> | undefined;
  if (!row) return { ...EMPTY_A2A };
  const measuredUsageRequests = numberOrNull(row.usage_requests) ?? 0;
  return {
    requests: numberOrNull(row.requests) ?? 0,
    errors: numberOrNull(row.errors) ?? 0,
    successes: numberOrNull(row.successes) ?? 0,
    msSum: numberOrNull(row.ms_sum) ?? 0,
    msCount: numberOrNull(row.ms_count) ?? 0,
    ttftSum: numberOrNull(row.ttft_sum) ?? 0,
    ttftCount: numberOrNull(row.ttft_count) ?? 0,
    genTokens: numberOrNull(row.gen_tokens) ?? 0,
    genMs: numberOrNull(row.gen_ms) ?? 0,
    inputTokens: measuredUsageRequests ? numberOrNull(row.input_tokens) : null,
    cacheReadTokens: hasColumn(db, "requests", "cache_read_tokens") ? numberOrNull(row.cache_tokens) : null,
    outputTokens: measuredUsageRequests ? numberOrNull(row.output_tokens) : null,
    totalTokens: measuredUsageRequests ? numberOrNull(row.total_tokens) : null,
    measuredUsageRequests,
  };
}

/**
 * 按 status 筛选后的明细条数（分页 total 用）。
 *
 * summary 用的是**窗口口径**（不受 status 影响），而 requests.total 必须与
 * 当前 items 的筛选一致，否则前端翻页会拿到空页。
 */
function countAgent2ApiRows(db: DatabaseSync, scope: Scope, status: WorkBoardStatusFilter): number {
  const clause = statusClause(status, "agent2api");
  const sql =
    `SELECT COUNT(*) AS n FROM requests WHERE ${scope.where.join(" AND ")} AND ${clause.sql}`;
  const row = db.prepare(sql).get(...scope.params, ...clause.params) as Record<string, unknown> | undefined;
  return numberOrNull(row?.n) ?? 0;
}

function countGatewayRows(db: DatabaseSync, scope: Scope, status: WorkBoardStatusFilter): number {
  const clause = statusClause(status, "gateway");
  const sql =
    `SELECT COUNT(*) AS n FROM gateway_requests WHERE ${scope.where.join(" AND ")} AND ${clause.sql}`;
  const row = db.prepare(sql).get(...scope.params, ...clause.params) as Record<string, unknown> | undefined;
  return numberOrNull(row?.n) ?? 0;
}

function readGatewayAggregate(db: DatabaseSync, scope: Scope): GatewayAggregate {
  const inputColumn = hasColumn(db, "gateway_requests", "input_tokens") ? "input_tokens" : "NULL";
  const cacheColumn = hasColumn(db, "gateway_requests", "cache_read_tokens") ? "cache_read_tokens" : "NULL";
  const outputColumn = hasColumn(db, "gateway_requests", "output_tokens") ? "output_tokens" : "NULL";
  const totalColumn = hasColumn(db, "gateway_requests", "total_tokens") ? "total_tokens" : "NULL";
  const sql =
    "SELECT COUNT(*) AS requests, " +
    "SUM(CASE WHEN CAST(status AS INTEGER) >= 400 THEN 1 ELSE 0 END) AS errors, " +
    "SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 THEN 1 ELSE 0 END) AS successes, " +
    "SUM(CASE WHEN ms > 0 THEN ms ELSE 0 END) AS ms_sum, " +
    "SUM(CASE WHEN ms > 0 THEN 1 ELSE 0 END) AS ms_count, " +
    `SUM(${inputColumn}) AS input_tokens, SUM(${cacheColumn}) AS cache_tokens, ` +
    `SUM(${outputColumn}) AS output_tokens, SUM(${totalColumn}) AS total_tokens, ` +
    `SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 AND (COALESCE(${inputColumn}, 0) > 0 OR COALESCE(${outputColumn}, 0) > 0 OR COALESCE(${totalColumn}, 0) > 0 OR COALESCE(${cacheColumn}, 0) > 0) THEN 1 ELSE 0 END) AS usage_requests ` +
    `FROM gateway_requests WHERE ${scope.where.join(" AND ")}`;
  const row = db.prepare(sql).get(...scope.params) as Record<string, unknown> | undefined;
  if (!row) return { ...EMPTY_GW };
  const measuredUsageRequests = numberOrNull(row.usage_requests) ?? 0;
  return {
    requests: numberOrNull(row.requests) ?? 0,
    errors: numberOrNull(row.errors) ?? 0,
    successes: numberOrNull(row.successes) ?? 0,
    msSum: numberOrNull(row.ms_sum) ?? 0,
    msCount: numberOrNull(row.ms_count) ?? 0,
    inputTokens: measuredUsageRequests ? numberOrNull(row.input_tokens) : null,
    cacheReadTokens: hasColumn(db, "gateway_requests", "cache_read_tokens") ? numberOrNull(row.cache_tokens) : null,
    outputTokens: measuredUsageRequests ? numberOrNull(row.output_tokens) : null,
    totalTokens: measuredUsageRequests ? numberOrNull(row.total_tokens) : null,
    measuredUsageRequests,
  };
}

function readAgent2ApiRows(
  db: DatabaseSync,
  scope: Scope,
  status: WorkBoardStatusFilter,
  take: number,
): Row[] {
  const clause = statusClause(status, "agent2api");
  const cacheColumn = hasColumn(db, "requests", "cache_read_tokens") ? "cache_read_tokens" : "NULL";
  const sql =
    "SELECT row_id, id, ts, model, client_model, upstream_model, account_id, account_name, provider, " +
    `status, duration_ms, first_response_ms, attempts, error, prompt_tokens, ${cacheColumn} AS cache_read_tokens, completion_tokens, total_tokens ` +
    `FROM requests WHERE ${scope.where.join(" AND ")} AND ${clause.sql} ` +
    "ORDER BY ts DESC, row_id DESC LIMIT ?";
  const rows = db.prepare(sql).all(...scope.params, ...clause.params, take) as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => {
    const ts = numberOrNull(row.ts) ?? 0;
    const rowStatus = intOrNull(row.status);
    const error = redactErrorText(row.error);
    const durationMs = numberOrNull(row.duration_ms);
    const firstResponseMs = numberOrNull(row.first_response_ms);
    const completionTokens = numberOrNull(row.completion_tokens);
    const generationMs =
      durationMs !== null && firstResponseMs !== null && durationMs > firstResponseMs
        ? durationMs - firstResponseMs
        : null;
    const upstream = typeof row.upstream_model === "string" ? row.upstream_model.trim() : "";
    const client = typeof row.client_model === "string" ? row.client_model.trim() : "";
    const model = typeof row.model === "string" ? row.model.trim() : "";
    const rawId = typeof row.id === "string" ? row.id.trim() : "";
    const rowId = numberOrNull(row.row_id);
    const fallbackId = rowId ?? ts;
    return {
      request: {
        id: rawId || fallbackId,
        source: "agent2api",
        ts,
        engine: "agent2api",
        provider: typeof row.provider === "string" && row.provider.trim() ? row.provider.trim() : null,
        accountId:
          typeof row.account_id === "string" && row.account_id.trim() ? row.account_id.trim() : null,
        accountName:
          typeof row.account_name === "string" && row.account_name.trim() ? row.account_name.trim() : null,
        model: model || client,
        upstreamModel: upstream || null,
        status: rowStatus,
        state: classifyRequest(rowStatus, typeof row.error === "string" ? row.error.trim() || null : null),
        ms: durationMs !== null && durationMs > 0 ? durationMs : null,
        ttftMs: firstResponseMs !== null && firstResponseMs > 0 ? firstResponseMs : null,
        inputTokens: numberOrNull(row.prompt_tokens) === null
          ? null
          : Math.max(0, (numberOrNull(row.prompt_tokens) ?? 0) - (numberOrNull(row.cache_read_tokens) ?? 0)),
        cacheReadTokens: numberOrNull(row.cache_read_tokens),
        outputTokens: completionTokens,
        totalTokens: numberOrNull(row.total_tokens),
        tokensPerSecond:
          completionTokens !== null &&
          completionTokens > 0 &&
          generationMs !== null &&
          generationMs > 0
            ? (completionTokens / generationMs) * 1000
            : null,
        attempts: numberOrNull(row.attempts),
        error,
        stream: null,
      },
      ts,
      rank: 1,
      seq: fallbackId,
    } satisfies Row;
  });
}

function readGatewayRows(
  db: DatabaseSync,
  scope: Scope,
  status: WorkBoardStatusFilter,
  take: number,
): Row[] {
  const clause = statusClause(status, "gateway");
  const inputColumn = hasColumn(db, "gateway_requests", "input_tokens") ? "input_tokens" : "NULL";
  const cacheColumn = hasColumn(db, "gateway_requests", "cache_read_tokens") ? "cache_read_tokens" : "NULL";
  const outputColumn = hasColumn(db, "gateway_requests", "output_tokens") ? "output_tokens" : "NULL";
  const totalColumn = hasColumn(db, "gateway_requests", "total_tokens") ? "total_tokens" : "NULL";
  const sql =
    `SELECT id, ts, engine, model, status, ms, stream, ${inputColumn} AS input_tokens, ${cacheColumn} AS cache_read_tokens, ${outputColumn} AS output_tokens, ${totalColumn} AS total_tokens ` +
    `FROM gateway_requests WHERE ${scope.where.join(" AND ")} AND ${clause.sql} ` +
    "ORDER BY ts DESC, id DESC LIMIT ?";
  const rows = db.prepare(sql).all(...scope.params, ...clause.params, take) as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => {
    const ts = numberOrNull(row.ts) ?? 0;
    const rowStatus = intOrNull(row.status);
    const ms = numberOrNull(row.ms);
    const engineText = typeof row.engine === "string" ? row.engine.trim() : "";
    const engine: WorkBoardRequest["engine"] =
      engineText === "magpie" || engineText === "agent2api" ? engineText : "unknown";
    const id = numberOrNull(row.id);
    const fallbackId = id ?? ts;
    return {
      request: {
        id: fallbackId,
        source: "gateway",
        ts,
        engine,
        provider: null,
        accountId: null,
        accountName: null,
        model: typeof row.model === "string" ? row.model : "",
        upstreamModel: null,
        status: rowStatus,
        state: classifyRequest(rowStatus, null),
        ms: ms !== null && ms > 0 ? ms : null,
        ttftMs: null,
        inputTokens: numberOrNull(row.input_tokens),
        cacheReadTokens: numberOrNull(row.cache_read_tokens),
        outputTokens: numberOrNull(row.output_tokens),
        totalTokens: numberOrNull(row.total_tokens),
        tokensPerSecond: null,
        attempts: null,
        error: null,
        stream: numberOrNull(row.stream) === 1,
      },
      ts,
      rank: 2,
      seq: fallbackId,
    } satisfies Row;
  });
}

interface SupplyRow {
  accountId: string;
  accountName: string;
  provider: string;
  model: string;
  requests: number;
  errors: number;
  successes: number;
  msSum: number;
  msCount: number;
  ttftSum: number;
  ttftCount: number;
  genTokens: number;
  genMs: number;
  outputTokens: number;
  lastTs: number | null;
}

function readAgent2ApiSupplies(db: DatabaseSync, scope: Scope): SupplyRow[] {
  const sql =
    "SELECT account_id, MAX(account_name) AS account_name, MAX(provider) AS provider, model, " +
    "COUNT(*) AS requests, " +
    `SUM(CASE WHEN ${SQL_ERROR} THEN 1 ELSE 0 END) AS errors, ` +
    `SUM(CASE WHEN ${SQL_SUCCESS} THEN 1 ELSE 0 END) AS successes, ` +
    "SUM(CASE WHEN duration_ms > 0 THEN duration_ms ELSE 0 END) AS ms_sum, " +
    "SUM(CASE WHEN duration_ms > 0 THEN 1 ELSE 0 END) AS ms_count, " +
    "SUM(CASE WHEN first_response_ms > 0 THEN first_response_ms ELSE 0 END) AS ttft_sum, " +
    "SUM(CASE WHEN first_response_ms > 0 THEN 1 ELSE 0 END) AS ttft_count, " +
    `SUM(CASE WHEN ${SQL_GEN} THEN completion_tokens ELSE 0 END) AS gen_tokens, ` +
    `SUM(CASE WHEN ${SQL_GEN} THEN duration_ms - first_response_ms ELSE 0 END) AS gen_ms, ` +
    "SUM(completion_tokens) AS output_tokens, MAX(ts) AS last_ts " +
    `FROM requests WHERE ${scope.where.join(" AND ")} AND account_id <> '' ` +
    "GROUP BY account_id, model";
  const rows = db.prepare(sql).all(...scope.params) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    accountId: typeof row.account_id === "string" ? row.account_id : "",
    accountName: typeof row.account_name === "string" ? row.account_name : "",
    provider: typeof row.provider === "string" ? row.provider : "",
    model: typeof row.model === "string" ? row.model : "",
    requests: numberOrNull(row.requests) ?? 0,
    errors: numberOrNull(row.errors) ?? 0,
    successes: numberOrNull(row.successes) ?? 0,
    msSum: numberOrNull(row.ms_sum) ?? 0,
    msCount: numberOrNull(row.ms_count) ?? 0,
    ttftSum: numberOrNull(row.ttft_sum) ?? 0,
    ttftCount: numberOrNull(row.ttft_count) ?? 0,
    genTokens: numberOrNull(row.gen_tokens) ?? 0,
    genMs: numberOrNull(row.gen_ms) ?? 0,
    outputTokens: numberOrNull(row.output_tokens) ?? 0,
    lastTs: numberOrNull(row.last_ts),
  }));
}

interface GatewaySupplyRow {
  model: string;
  requests: number;
  errors: number;
  successes: number;
  msSum: number;
  msCount: number;
  lastTs: number | null;
}

function readGatewaySupplies(db: DatabaseSync, scope: Scope): GatewaySupplyRow[] {
  const sql =
    "SELECT model, COUNT(*) AS requests, " +
    "SUM(CASE WHEN CAST(status AS INTEGER) >= 400 THEN 1 ELSE 0 END) AS errors, " +
    "SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 THEN 1 ELSE 0 END) AS successes, " +
    "SUM(CASE WHEN ms > 0 THEN ms ELSE 0 END) AS ms_sum, " +
    "SUM(CASE WHEN ms > 0 THEN 1 ELSE 0 END) AS ms_count, " +
    "MAX(ts) AS last_ts " +
    `FROM gateway_requests WHERE ${scope.where.join(" AND ")} GROUP BY model`;
  const rows = db.prepare(sql).all(...scope.params) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    model: typeof row.model === "string" ? row.model : "",
    requests: numberOrNull(row.requests) ?? 0,
    errors: numberOrNull(row.errors) ?? 0,
    successes: numberOrNull(row.successes) ?? 0,
    msSum: numberOrNull(row.ms_sum) ?? 0,
    msCount: numberOrNull(row.ms_count) ?? 0,
    lastTs: numberOrNull(row.last_ts),
  }));
}

/**
 * Agent2API 账号的绝对最近使用时间（全历史、非探测行）。
 *
 * 只取本地明细库，不受看板查询窗口 / status / model 过滤影响——
 * mesh 缓存里的 lastUsedAt 只有 30 天窗口，无法代表账号的真实最后一次使用。
 * 没有账号归属（account_id 为空）的行不计入。
 */
function readAgent2ApiLastUsed(
  db: DatabaseSync,
): Map<string, { lastTs: number | null }> {
  const sql =
    "SELECT account_id, MAX(ts) AS last_ts FROM requests " +
    "WHERE is_test = 0 AND account_id <> '' GROUP BY account_id";
  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
  const result = new Map<string, { lastTs: number | null }>();
  for (const row of rows) {
    const accountId = typeof row.account_id === "string" ? row.account_id.trim() : "";
    if (!accountId) continue;
    result.set(accountId, { lastTs: numberOrNull(row.last_ts) });
  }
  return result;
}

/**
 * Magpie 各 provider 的绝对最近使用时间（gateway_requests，engine='magpie'）。
 *
 * 网关层没有账号维度，只能取 provider 级事实（模型名前缀），
 * 因此只代表网关 provider 池，不摊到任何单 key 账号名下。
 */
function readGatewayProviderLastUsed(
  db: DatabaseSync,
): Map<string, { lastTs: number | null }> {
  const sql =
    "SELECT model, MAX(ts) AS last_ts FROM gateway_requests " +
    "WHERE engine = 'magpie' AND model <> '' GROUP BY model";
  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
  const result = new Map<string, { lastTs: number | null }>();
  for (const row of rows) {
    const model = typeof row.model === "string" ? row.model.trim() : "";
    if (!model) continue;
    const provider = providerOfModel(model);
    const prior = result.get(provider);
    const lastTs = numberOrNull(row.last_ts);
    // 一个 provider 可能有多个模型，取其中最近的一条。
    if (!prior || (lastTs !== null && (prior.lastTs === null || lastTs > prior.lastTs))) {
      result.set(provider, { lastTs });
    }
  }
  return result;
}

/**
 * 取所有账号的绝对最近使用事实：Agent2API 明细优先，Magpie 回退 provider 池。
 *
 * 证据来源标注在 lastUsedSource：
 * - Agent2API 有明细行（即使时间为 null）→ agent2api；
 * - 只有 Magpie provider 记录 → gateway；
 * - 两边都没有 → lastUsedAt=null、lastUsedSource=null（不伪造天数）。
 */
function cachedLastUsed(
  cache: Map<string, LastUsedCacheEntry>,
  path: string | null,
  read: () => LastUsedIndex,
  now: number,
): LastUsedIndex {
  if (!path) return new Map();
  const current = cache.get(path);
  if (current && now - current.at < LAST_USED_CACHE_TTL_MS) {
    // Refresh insertion order for bounded LRU eviction.
    cache.delete(path);
    cache.set(path, current);
    return current.value;
  }
  const value = read();
  cache.delete(path);
  cache.set(path, { at: now, value });
  while (cache.size > LAST_USED_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  return value;
}

function buildLastUsedFacts(
  accounts: MeshAccountRow[],
  a2aDb: DatabaseSync | null,
  gwDb: DatabaseSync | null,
  a2aPath: string | null,
  gwPath: string | null,
  notes: string[],
  now: number,
): Map<string, { lastUsedAt: number | null; lastUsedSource: WorkBoardLastUsedSource | null }> {
  const a2aByAccount =
    a2aDb
      ? safeRead(
          () => cachedLastUsed(agent2ApiLastUsedCache, a2aPath, () => readAgent2ApiLastUsed(a2aDb as DatabaseSync), now),
          "账号最近使用（Agent2API 明细）读取失败",
          notes,
          new Map<string, { lastTs: number | null }>(),
        )
      : new Map<string, { lastTs: number | null }>();
  const gatewayByProvider =
    gwDb
      ? safeRead(
          () => cachedLastUsed(gatewayLastUsedCache, gwPath, () => readGatewayProviderLastUsed(gwDb as DatabaseSync), now),
          "账号最近使用（平台网关）读取失败",
          notes,
          new Map<string, { lastTs: number | null }>(),
        )
      : new Map<string, { lastTs: number | null }>();

  const facts = new Map<
    string,
    { lastUsedAt: number | null; lastUsedSource: WorkBoardLastUsedSource | null }
  >();
  for (const account of accounts) {
    const a2a = a2aByAccount.get(account.id);
    if (a2a) {
      facts.set(account.id, { lastUsedAt: a2a.lastTs, lastUsedSource: "agent2api" });
      continue;
    }
    if (account.engine === "magpie") {
      // mesh 的 magpie 账号 provider 字段固定为 "magpie"，真正的 provider id 在 id 后缀里
      // （与 readGatewaySupplies 的 `magpie:${provider}` 口径一致）。
      const provider = account.id.startsWith("magpie:")
        ? account.id.slice("magpie:".length)
        : account.provider;
      const gateway = gatewayByProvider.get(provider);
      if (gateway) {
        facts.set(account.id, { lastUsedAt: gateway.lastTs, lastUsedSource: "gateway" });
        continue;
      }
    }
    facts.set(account.id, { lastUsedAt: null, lastUsedSource: null });
  }
  return facts;
}

// ── 装配 ────────────────────────────────────────────────────────────────────

function ratio(successes: number, errors: number): number | null {
  const total = successes + errors;
  if (total <= 0) return null;
  return successes / total;
}

function average(sum: number, count: number): number | null {
  if (count <= 0) return null;
  return sum / count;
}

function speed(genTokens: number, genMs: number): number | null {
  if (genTokens <= 0 || genMs <= 0) return null;
  return (genTokens / genMs) * 1000;
}

function sumMeasured(left: number | null, right: number | null): number | null {
  if (left === null && right === null) return null;
  return (left ?? 0) + (right ?? 0);
}

/** 从模型名里取 provider 前缀（Magpie 的 xingchi/gpt-6.1-sol → xingchi）。 */
function providerOfModel(model: string): string {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : model;
}

interface MeshCell {
  accountId: string;
  model: string;
  name: string;
  provider: string;
  state: string;
  blocked: boolean;
}

interface MeshFacts {
  accounts: MeshAccountRow[];
  byId: Map<string, MeshAccountRow>;
  cells: Map<string, MeshCell>;
}

/** 复合键用 JSON 编码，避免分隔符与账号/模型 id 冲突。 */
function pairKey(left: string, right: string): string {
  return JSON.stringify([left, right]);
}

function meshFacts(snapshot: MeshSnapshot | null): MeshFacts {
  const byId = new Map<string, MeshAccountRow>();
  const cells = new Map<string, MeshCell>();
  if (snapshot) {
    for (const account of snapshot.accounts) byId.set(account.id, account);
    for (const model of snapshot.models ?? []) {
      for (const cell of model.accounts ?? []) {
        cells.set(pairKey(cell.accountId, model.model.toLowerCase()), {
          accountId: cell.accountId,
          model: model.model,
          name: cell.name,
          provider: cell.provider,
          state: cell.state,
          blocked: cell.blocked,
        });
      }
    }
  }
  return { accounts: snapshot?.accounts ?? [], byId, cells };
}

function supplyKey(engine: string, accountId: string, model: string): string {
  return JSON.stringify([engine, accountId, model]);
}

/**
 * 纯聚合：把两个数据库 + 账号清单 + 实时行装配成一份看板快照。
 *
 * 不依赖 Fastify、不依赖真实路径，测试可以注入临时 SQLite 文件。
 */
export async function buildWorkBoardSnapshot(
  deps: WorkBoardDeps,
  query: WorkBoardQuery,
): Promise<WorkBoardSnapshot> {
  const notes: string[] = [];
  const now = deps.now ? deps.now() : Date.now();
  const until = now;
  const localTodayStart = new Date(now);
  localTodayStart.setHours(0, 0, 0, 0);
  const since = query.hours === "today" ? localTodayStart.getTime() : now - query.hours * 60 * 60 * 1000;

  const a2aScope = scopeForAgent2Api(query, since, until);
  const gwScope = scopeForGateway(query, since, until);
  const useAgent2Api = query.engine !== "magpie";
  const useGateway = query.engine !== "agent2api";

  let a2aDb: DatabaseSync | null = null;
  let gwDb: DatabaseSync | null = null;
  try {
    // ── 打开并校验数据源（逐源独立：一个源坏了，另一个照常）──
    const a2aSource = openSource(deps.agent2apiDbPath, "requests", [
      "row_id",
      "id",
      "ts",
      "model",
      "client_model",
      "upstream_model",
      "account_id",
      "account_name",
      "status",
      "duration_ms",
      "first_response_ms",
      "attempts",
      "error",
      "prompt_tokens",
      "completion_tokens",
      "total_tokens",
      "provider",
      "is_test",
    ]);
    if (a2aSource.error) notes.push(a2aSource.error);
    a2aDb = a2aSource.db;

    const gwSource = openSource(deps.platformDbPath, "gateway_requests", [
      "id",
      "ts",
      "engine",
      "model",
      "status",
      "ms",
      "stream",
    ]);
    if (gwSource.error) notes.push(gwSource.error);
    gwDb = gwSource.db;

    // ── 实时行（网关层，没有账号归属）──
    let liveRows: WorkBoardRequest[] = [];
    try {
      liveRows = deps.live() ?? [];
    } catch (error) {
      notes.push(`实时请求读取失败：${(error as Error).message}`);
    }
    const liveScopedRows = liveRows.filter((row) => liveScoped(row, query));
    const liveVisibleRows = liveScopedRows.filter((row) => liveVisible(row, query));

    // ── 窗口级统计（SQL 聚合，不用分页记录算）──
    // 每个来源独立 try：某一源旧 schema / busy 锁失败时降级，另一个照常出数。
    const a2aAggregate =
      useAgent2Api && a2aDb
        ? safeRead(
            () => readAgent2ApiAggregate(a2aDb as DatabaseSync, a2aScope),
            "Agent2API 请求明细聚合失败",
            notes,
            { ...EMPTY_A2A },
          )
        : { ...EMPTY_A2A };
    const gwAggregate =
      useGateway && gwDb
        ? safeRead(
            () => readGatewayAggregate(gwDb as DatabaseSync, gwScope),
            "平台网关记录聚合失败",
            notes,
            { ...EMPTY_GW },
          )
        : { ...EMPTY_GW };

    const summary: WorkBoardSummary = {
      accounts: 0,
      models: 0,
      trafficAccounts: 0,
      requests: a2aAggregate.requests + gwAggregate.requests + liveScopedRows.length,
      errors: a2aAggregate.errors + gwAggregate.errors,
      successRate: ratio(
        a2aAggregate.successes + gwAggregate.successes,
        a2aAggregate.errors + gwAggregate.errors,
      ),
      avgMs: average(
        a2aAggregate.msSum + gwAggregate.msSum,
        a2aAggregate.msCount + gwAggregate.msCount,
      ),
      avgTtftMs: average(a2aAggregate.ttftSum, a2aAggregate.ttftCount),
      tokensPerSecond: speed(a2aAggregate.genTokens, a2aAggregate.genMs),
      inputTokens: sumMeasured(a2aAggregate.inputTokens, gwAggregate.inputTokens),
      cacheReadTokens: sumMeasured(a2aAggregate.cacheReadTokens, gwAggregate.cacheReadTokens),
      outputTokens: sumMeasured(a2aAggregate.outputTokens, gwAggregate.outputTokens),
      totalTokens: sumMeasured(a2aAggregate.totalTokens, gwAggregate.totalTokens),
      measuredUsageRequests: a2aAggregate.measuredUsageRequests + gwAggregate.measuredUsageRequests + liveScopedRows.filter((row) => row.totalTokens !== null).length,
      missingUsageRequests: Math.max(0, a2aAggregate.requests + gwAggregate.requests - a2aAggregate.measuredUsageRequests - gwAggregate.measuredUsageRequests),
      successes: a2aAggregate.successes + gwAggregate.successes,
      active: liveScopedRows.length,
    };

    // ── 账号清单（复用调度网缓存，不重新刷所有队列）──
    let meshSnapshot: MeshSnapshot | null = null;
    try {
      const meshResult = await meshWithin(deps.mesh, deps.meshStale, WORKBOARD_MESH_WAIT_MS, now);
      meshSnapshot = meshResult.snapshot;
      if (meshResult.staleAgeMs !== null && meshResult.staleAgeMs > 0) {
        notes.push(`账号状态使用 ${Math.floor(meshResult.staleAgeMs / 1000)} 秒前的调度网快照，后台正在刷新`);
      } else if (!meshSnapshot) {
        notes.push("调度网快照仍在后台刷新；当前看板暂缺账号状态与候选队列，请稍后刷新");
      }
    } catch (error) {
      notes.push(`账号清单读取失败，账号状态与候选队列缺失：${(error as Error).message}`);
    }
    const facts = meshFacts(meshSnapshot);

    // ── 供给关系 ──
    const supplies: WorkBoardSupply[] = [];
    const seenSupply = new Set<string>();
    const trafficModels = new Set<string>();

    if (useAgent2Api && a2aDb) {
      const a2aSupplies = safeRead(
        () => readAgent2ApiSupplies(a2aDb as DatabaseSync, a2aScope),
        "Agent2API 供给关系读取失败",
        notes,
        [] as SupplyRow[],
      );
      for (const row of a2aSupplies) {
        if (!row.accountId || !row.model) continue;
        trafficModels.add(row.model.toLowerCase());
        const account = facts.byId.get(row.accountId);
        const cell = facts.cells.get(pairKey(row.accountId, row.model.toLowerCase()));
        supplies.push({
          engine: "agent2api",
          accountId: row.accountId,
          accountName: row.accountName || cell?.name || account?.name || row.accountId,
          provider: row.provider || cell?.provider || account?.provider || "agent2api",
          model: row.model,
          enabled: account?.enabled ?? true,
          blocked: cell?.blocked ?? false,
          state: cell?.state ?? "unknown",
          requests: row.requests,
          errors: row.errors,
          successRate: ratio(row.successes, row.errors),
          avgMs: average(row.msSum, row.msCount),
          avgTtftMs: average(row.ttftSum, row.ttftCount),
          tokensPerSecond: speed(row.genTokens, row.genMs),
          outputTokens: row.outputTokens,
          lastUsedAt: row.lastTs,
        });
        seenSupply.add(supplyKey("agent2api", row.accountId, row.model));
      }
    }

    if (useGateway && gwDb) {
      const gwSupplies = safeRead(
        () => readGatewaySupplies(gwDb as DatabaseSync, gwScope),
        "平台网关记录供给关系读取失败",
        notes,
        [] as GatewaySupplyRow[],
      );
      for (const row of gwSupplies) {
        if (!row.model) continue;
        const provider = providerOfModel(row.model);
        const accountId = `magpie:${provider}`;
        const account = facts.byId.get(accountId);
        supplies.push({
          engine: "magpie",
          accountId,
          accountName: account?.name || provider,
          provider,
          model: row.model,
          enabled: account?.enabled ?? true,
          blocked: false,
          state: "provider",
          requests: row.requests,
          errors: row.errors,
          successRate: ratio(row.successes, row.errors),
          avgMs: average(row.msSum, row.msCount),
          avgTtftMs: null,
          tokensPerSecond: null,
          outputTokens: null,
          lastUsedAt: row.lastTs,
        });
        seenSupply.add(supplyKey("magpie", accountId, row.model));
      }
    }

    // 候选队列里有、但窗口内没跑量的账号×模型：也算「能供」，请求数为 0。
    if (useAgent2Api) {
      for (const cell of facts.cells.values()) {
        if (!trafficModels.has(cell.model.toLowerCase())) continue;
        const key = supplyKey("agent2api", cell.accountId, cell.model);
        if (seenSupply.has(key)) continue;
        seenSupply.add(key);
        const account = facts.byId.get(cell.accountId);
        supplies.push({
          engine: "agent2api",
          accountId: cell.accountId,
          accountName: cell.name || account?.name || cell.accountId,
          provider: cell.provider || account?.provider || "agent2api",
          model: cell.model,
          enabled: account?.enabled ?? true,
          blocked: cell.blocked,
          state: cell.state,
          requests: 0,
          errors: 0,
          successRate: null,
          avgMs: null,
          avgTtftMs: null,
          tokensPerSecond: null,
          outputTokens: null,
          lastUsedAt: null,
        });
      }
    }

    supplies.sort(
      (left, right) =>
        right.requests - left.requests ||
        left.model.localeCompare(right.model) ||
        left.accountId.localeCompare(right.accountId),
    );
    const truncatedSupplies = supplies.length > WORKBOARD_MAX_SUPPLIES;
    const keptSupplies = truncatedSupplies ? supplies.slice(0, WORKBOARD_MAX_SUPPLIES) : supplies;
    if (truncatedSupplies) {
      notes.push(`供给关系超过 ${WORKBOARD_MAX_SUPPLIES} 条，已按请求量截断`);
    }

    const trafficAccountIds = new Set(keptSupplies.map((row) => row.accountId));
    summary.trafficAccounts = trafficAccountIds.size;
    summary.models = new Set(keptSupplies.map((row) => row.model)).size;
    // 接入账号总数取调度网账号表（含窗口内零流量的账号）；账号清单读不到时
    // 才退回窗口口径，避免把「没流量」误报成「没有这个账号」。
    const knownAccounts = facts.accounts.filter(
      (account) =>
        (query.engine === "all" || account.engine === query.engine) &&
        (!query.accountId || account.id === query.accountId),
    );
    summary.accounts = knownAccounts.length > 0 ? knownAccounts.length : trafficAccountIds.size;

    // ── 明细分页（跨来源合并排序）──
    const take = query.offset + query.limit;
    const rows: Row[] = [];
    if (useAgent2Api && a2aDb) {
      rows.push(
        ...safeRead(
          () => readAgent2ApiRows(a2aDb as DatabaseSync, a2aScope, query.status, take),
          "Agent2API 请求明细读取失败",
          notes,
          [] as Row[],
        ),
      );
    }
    if (useGateway && gwDb) {
      rows.push(
        ...safeRead(
          () => readGatewayRows(gwDb as DatabaseSync, gwScope, query.status, take),
          "平台网关记录明细读取失败",
          notes,
          [] as Row[],
        ),
      );
    }
    let liveSequence = 0;
    for (const row of liveVisibleRows) {
      liveSequence += 1;
      rows.push({ request: row, ts: row.ts, rank: 0, seq: liveSequence });
    }
    rows.sort((left, right) => right.ts - left.ts || left.rank - right.rank || right.seq - left.seq);
    const items = rows.slice(query.offset, query.offset + query.limit).map((row) => row.request);

    // total 必须与 items 的筛选口径一致（status 过滤后的条数），
    // 否则前端翻页会拿到空页；summary 仍是窗口口径，不受 status 影响。
    const a2aTotal =
      useAgent2Api && a2aDb
        ? safeRead(
            () => countAgent2ApiRows(a2aDb as DatabaseSync, a2aScope, query.status),
            "Agent2API 请求计数失败",
            notes,
            0,
          )
        : 0;
    const gwTotal =
      useGateway && gwDb
        ? safeRead(
            () => countGatewayRows(gwDb as DatabaseSync, gwScope, query.status),
            "平台网关记录计数失败",
            notes,
            0,
          )
        : 0;
    const total = a2aTotal + gwTotal + liveVisibleRows.length;

    // ── 说明 ──
    notes.push(
      "Agent2API 的网关层记录与引擎明细重叠，已只取引擎明细，未重复计数；平台网关记录只取 Magpie 侧",
    );
    notes.push(
      "速度口径：窗口内总 completion_tokens ÷ 总生成时长（duration_ms − first_response_ms），只统计正时长样本；TTFB 是引擎上报的首响应字节时间，不是严格的首 token 时间",
    );
    notes.push(
      "实时请求只在网关层采集（内存上限 1000 条），账号归属由历史完成记录确定，未摊入账号统计",
    );
    notes.push("Magpie 只有 provider 级身份（模型前缀），没有单 key 账号归属");
    if (query.accountId) {
      notes.push(
        "按 accountId 筛选时已排除 Magpie 与实时行：网关层没有账号维度，摊到某个账号下属于编造归属",
      );
    }
    const unknownCount = a2aAggregate.requests - a2aAggregate.errors - a2aAggregate.successes;
    if (unknownCount > 0) {
      notes.push(
        `有 ${unknownCount} 条 Agent2API 记录缺少可判定的状态，按未知处理（既不计成功也不计失败）`,
      );
    }
    notes.push(`统计窗口限定在最近 ${query.hours} 小时，未扫描窗口之外的历史`);
    notes.push("汇总统计按窗口口径（不受 status 分页筛选影响），明细列表与 requests.total 受 status 筛选影响");
    notes.push(
      "账号总数取调度网账号表（含窗口内零流量与停用账号）；能供模型但窗口内没跑量的账号不会出现在供给矩阵里，其数量见 trafficAccounts",
    );
    notes.push(
      `账号 lastUsedAt 是绝对最近使用时间：Agent2API 取本地明细全历史非探测行的 MAX(ts)，Magpie 取网关 engine='magpie' 的 provider MAX(ts)；结果缓存 ${LAST_USED_CACHE_TTL_MS / 1000} 秒，不受统计窗口限制，lastUsedSource 标注证据来源，无记录为 null`,
    );

    const accounts = query.accountId
      ? facts.accounts.filter((account) => account.id === query.accountId)
      : facts.accounts;
    // 拷贝账号行，补绝对最近使用事实；不改动 mesh 缓存里的原对象。
    const lastUsedFacts = buildLastUsedFacts(
      accounts,
      a2aDb,
      gwDb,
      deps.agent2apiDbPath,
      deps.platformDbPath,
      notes,
      now,
    );
    const accountRows: WorkBoardAccountRow[] = accounts.map((account) => {
      const fact = lastUsedFacts.get(account.id) ?? { lastUsedAt: null, lastUsedSource: null };
      return {
        ...account,
        lastUsedAt: fact.lastUsedAt,
        lastUsedSource: fact.lastUsedSource,
      };
    });

    return {
      generatedAt: now,
      since,
      until,
      summary,
      accounts: accountRows,
      supplies: keptSupplies,
      requests: { items, total, limit: query.limit, offset: query.offset },
      notes,
    };
  } finally {
    try {
      a2aDb?.close();
    } catch {
      /* 关闭只读句柄失败不影响结果。 */
    }
    try {
      gwDb?.close();
    } catch {
      /* 同上。 */
    }
  }
}

/** 一个数据源的打开结果：db 为 null 表示该源不可用，error 是给用户看的说明。 */
interface SourceResult {
  db: DatabaseSync | null;
  error: string | null;
}

/**
 * 打开只读数据库并校验表与列。
 *
 * 旧 schema（缺列）与缺表都算「该源不可用」，写进 notes 而不是让整个请求 500。
 */
function openSource(path: string | null, table: string, columns: string[]): SourceResult {
  if (!path) {
    return { db: null, error: `${table} 数据源不可用（未配置路径）` };
  }
  if (!existsSync(path)) {
    return { db: null, error: `${table} 数据文件不存在，该来源的明细与供给关系缺失` };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (!hasTable) {
      db.close();
      return { db: null, error: `数据库缺少 ${table} 表，该来源的明细与供给关系不可用` };
    }
    const present = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    const missing = columns.filter((column) => !present.has(column));
    if (missing.length) {
      db.close();
      return {
        db: null,
        error: `${table} 表缺少列（${missing.join(", ")}），该来源的明细与供给关系不可用`,
      };
    }
    return { db, error: null };
  } catch (error) {
    try {
      db?.close();
    } catch {
      /* 关闭失败不影响降级。 */
    }
    return { db: null, error: `${table} 数据源打开失败：${(error as Error).message}` };
  }
}

/** 单个来源的读取包装：失败只降级该来源，并写 notes。 */
function safeRead<T>(read: () => T, label: string, notes: string[], fallback: T): T {
  try {
    return read();
  } catch (error) {
    notes.push(`${label}：${(error as Error).message}`);
    return fallback;
  }
}

// ── 路由 ────────────────────────────────────────────────────────────────────

/** 从平台服务构造看板依赖（路由层使用）。 */
export function createWorkBoardDeps(service: PlatformService): WorkBoardDeps {
  const dataDir = service.config.dataDir;
  return {
    agent2apiDbPath: join(dataDir, "engines", "agent2api", "agent2api.db"),
    platformDbPath: join(dataDir, "platform.db"),
    mesh: async () => service.mesh.snapshot(false),
    meshStale: () => service.mesh.stale(),
    live: () => liveGatewayRequests(service) as WorkBoardRequest[],
  };
}

/**
 * 注册工作看板路由：GET /api/workboard。
 *
 * 参数：hours(1/24/168，默认 24)、engine(all|agent2api|magpie)、accountId、
 * model、status(all|success|error|active)、limit(默认 50，上限 100)、offset。
 */
export function registerWorkboardRoutes(app: FastifyInstance, service: PlatformService): void {
  app.get("/api/workboard/history", async (request, reply) => {
    try {
      const query = parseWorkBoardHistoryQuery(request.query as Record<string, unknown> | undefined);
      const dataDir = service.config.dataDir;
      return await buildWorkBoardHistory(dataDir, query, async () => {
        const dailyDays = service.store.listUsageDaily("magpie", 7_500);
        return dailyDays.filter((row) => row.date >= query.from && row.date <= query.to).map((row) => ({
          date: row.date,
          engine: row.engine,
          requests: row.requests,
          successes: row.successes,
          tokens: row.tokens,
          cacheHitTokens: row.cacheHitTokens,
        }));
      });
    } catch (error) {
      if (error instanceof WorkBoardQueryError) return reply.code(400).send({ error: error.message });
      if (error instanceof Error && /必须|不能晚于|最多查询|只能查询|不是有效日期/.test(error.message)) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });
  // Completion notifications contain only metadata, never prompt/key/generated text.
  // Historical snapshots remain authoritative for measured token usage.
  app.get("/api/workboard/live/stream", async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    reply.raw.write("retry: 2000\n\n");
    const unsubscribe = subscribeGatewayLive(service, (update) => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(`id: ${update.sequence}\nevent: ${update.kind}\ndata: ${JSON.stringify(update)}\n\n`);
      }
    });
    const heartbeat = setInterval(() => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.write(": heartbeat\n\n");
    }, 15_000);
    const close = (): void => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    request.raw.once("close", close);
    reply.raw.once("close", close);
    reply.raw.once("error", close);
  });
  app.get("/api/workboard", async (request, reply) => {
    let query: WorkBoardQuery;
    try {
      query = parseWorkBoardQuery(request.query as Record<string, unknown> | undefined);
    } catch (error) {
      if (error instanceof WorkBoardQueryError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
    return buildWorkBoardSnapshot(createWorkBoardDeps(service), query);
  });
}
