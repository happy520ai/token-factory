/**
 * 智能路由观测读取器（只读）。
 *
 * 目标：给路由策略（RoutingPolicy）提供一份「账号 × 模型」的近期表现快照，
 * 让策略能在同模型候选账号之间避开高错误率 / 低速度的账号。
 *
 * 数据纪律：
 * - 只读：node:sqlite 以 readOnly 打开，绝不创建数据库、绝不写入数据库；
 *   文件不存在 / 表不存在 / 打开或查询失败一律降级为 available=false + note。
 * - 只读聚合，不碰 prompt / payload / response body，不返回任何请求内容。
 * - 只扫描有界窗口 [now - windowMs, now]，未来时间戳一律丢弃。
 * - 口径与 workboard 保持一致：
 *   · 错误 = HTTP status >= 400 或 error 非空（HTTP 200 也可能内嵌错误）；
 *   · 成功 = HTTP 200..399 且 error 为空；
 *   · status 0 / cancelled / 未知且无 error 既不算成功也不算错误，只计入请求数，
 *     且不更新 lastUsedAt（避免新产生的未知行把旧的成功统计「保鲜」）；
 *   · 速度 = Σcompletion_tokens × 1000 ÷ Σ(duration_ms - first_response_ms)，
 *     只统计成功、duration_ms > first_response_ms > 0、completion_tokens >= 64 的样本；
 *   · 缺少旧 schema 的速度/错误列时，已知的成功/错误照常统计，速度与均值保持
 *     null（「缺测」不等于 0）。
 * - 聚合键：account_id 原样（精确匹配），model 去除首尾空白后转小写。
 */

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** 单个账号 × 模型的窗口内观测。 */
export interface RoutingObservation {
  /** 账号 ID（原样，不做大小写/空白归一）。 */
  accountId: string;
  /** 模型名（trim + 小写归一后的聚合键）。 */
  model: string;
  /** 窗口内参与统计的请求数（含未知状态行，不含探测行/缺失账号模型行）。 */
  requests: number;
  /** HTTP 200..399 且无 error 的请求数。 */
  successes: number;
  /** HTTP >= 400 或 error 非空的请求数。 */
  errors: number;
  /** 401/402/403 的错误请求数。 */
  credentialErrors: number;
  /** 429/502/503 的错误请求数。 */
  capacityErrors: number;
  /** Route-level failures (credential/model/timeout/rate/5xx); client-shaped 4xx are excluded. */
  availabilityErrors?: number;
  /** 有效首响应样本数（成功且首响应时间有效，不依赖 token 读数）。 */
  firstResponseSamples: number;
  /** 有效速度样本数（成功且时长、token 均有效）。 */
  speedSamples: number;
  /** 成功请求的平均首响应时间（ms）；无有效样本为 null。 */
  avgFirstResponseMs: number | null;
  /** 窗口内总 completion_tokens ÷ 总有效生成时长；无有效样本为 null。 */
  tokensPerSecond: number | null;
  /** 最近一次「已归类为成功或错误」的请求时间；无此类行为 null。 */
  lastUsedAt: number | null;
  /**
   * 成功且提示 ≥ LONG_PROMPT_TOKENS 的请求数（缓存证据的分母）；缺列或无样本为 0。
   * 可选字段：旧调用方构造的观测没有它，按「缺测」处理。
   */
  longPromptSamples?: number;
  /** 其中上游报告了缓存读取（cache_read_tokens > 0）的请求数。 */
  cachedPromptSamples?: number;
}

/**
 * 能体现前缀缓存的最短提示长度。短提示通常低于上游的缓存门槛，
 * 不能当作「不缓存」的证据。
 */
export const LONG_PROMPT_TOKENS = 4096;
/** Tiny completions distort TPS; keep them for reliability/TTFT but not speed. */
export const MIN_SPEED_COMPLETION_TOKENS = 64;

/** 读取结果；available=false 时 rows 为空、note 给出可读原因。 */
export interface RoutingObservationsSnapshot {
  available: boolean;
  rows: RoutingObservation[];
  note: string | null;
}

/** Agent2API 明细表名。 */
const REQUESTS_TABLE = "requests";
/** 没有这些列就无法归属账号/模型或判断时间窗口。 */
const REQUIRED_COLUMNS = ["account_id", "model", "status", "ts"] as const;
/** 旧库可能缺失的可选列；缺失时对应指标记为 null 而不是 0。 */
const OPTIONAL_COLUMNS = [
  "error",
  "is_test",
  "duration_ms",
  "first_response_ms",
  "completion_tokens",
  "prompt_tokens",
  "cache_read_tokens",
] as const;

const CREDENTIAL_STATUSES = new Set([401, 402, 403]);
const CAPACITY_STATUSES = new Set([429, 502, 503]);
const AVAILABILITY_STATUSES = new Set([401, 402, 403, 404, 408, 429]);

/** 诊断信息最大长度，避免把底层长报文原样抛给调用方。 */
const NOTE_MAX_LENGTH = 240;

type RawRow = Record<string, unknown>;

function unavailable(note: string): RoutingObservationsSnapshot {
  return { available: false, rows: [], note: note.slice(0, NOTE_MAX_LENGTH) };
}

/** 把 SQLite 动态类型收敛成有限数字；空串 / null / NaN / Infinity 均为 null。 */
function numberOrNull(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 文本化账号/模型字段；null/undefined 视为空。 */
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return "";
}

/** 内部累加器（输出时会转成 RoutingObservation）。 */
interface Accumulator {
  accountId: string;
  model: string;
  requests: number;
  successes: number;
  errors: number;
  credentialErrors: number;
  capacityErrors: number;
  availabilityErrors: number;
  speedSamples: number;
  firstResponseSum: number;
  firstResponseCount: number;
  generatedTokens: number;
  generatedMs: number;
  lastUsedAt: number | null;
  longPromptSamples: number;
  cachedPromptSamples: number;
}

function newAccumulator(accountId: string, model: string): Accumulator {
  return {
    accountId,
    model,
    requests: 0,
    successes: 0,
    errors: 0,
    credentialErrors: 0,
    capacityErrors: 0,
    availabilityErrors: 0,
    speedSamples: 0,
    firstResponseSum: 0,
    firstResponseCount: 0,
    generatedTokens: 0,
    generatedMs: 0,
    lastUsedAt: null,
    longPromptSamples: 0,
    cachedPromptSamples: 0,
  };
}

function toObservation(acc: Accumulator): RoutingObservation {
  return {
    accountId: acc.accountId,
    model: acc.model,
    requests: acc.requests,
    successes: acc.successes,
    errors: acc.errors,
    credentialErrors: acc.credentialErrors,
    capacityErrors: acc.capacityErrors,
    availabilityErrors: acc.availabilityErrors,
    firstResponseSamples: acc.firstResponseCount,
    speedSamples: acc.speedSamples,
    avgFirstResponseMs:
      acc.firstResponseCount > 0 ? acc.firstResponseSum / acc.firstResponseCount : null,
    tokensPerSecond:
      acc.speedSamples > 0 && acc.generatedMs > 0
        ? (acc.generatedTokens * 1000) / acc.generatedMs
        : null,
    lastUsedAt: acc.lastUsedAt,
    longPromptSamples: acc.longPromptSamples,
    cachedPromptSamples: acc.cachedPromptSamples,
  };
}

/** 读取表列名；表固定为 requests，不接受外部拼表名。 */
function readColumns(db: DatabaseSync): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${REQUESTS_TABLE})`).all() as RawRow[];
  const columns = new Set<string>();
  for (const row of rows) {
    const name = row.name;
    if (typeof name === "string") columns.add(name);
  }
  return columns;
}

/**
 * 构造一次有界查询。
 *
 * 旧 schema 缺列时用 NULL 占位，保证聚合逻辑单一路径：
 * error 为 NULL → 无内嵌错误；速度字段为 NULL → 缺测（最终输出 null）。
 */
function readWindowRows(
  db: DatabaseSync,
  columns: Set<string>,
  since: number,
  now: number,
): RawRow[] {
  const has = (name: string): boolean => columns.has(name);
  const select = [
    "account_id AS account_id",
    "model AS model",
    "status AS status",
    "ts AS ts",
    has("error") ? "error AS error" : "NULL AS error",
    has("is_test") ? "is_test AS is_test" : "0 AS is_test",
    has("duration_ms") ? "duration_ms AS duration_ms" : "NULL AS duration_ms",
    has("first_response_ms") ? "first_response_ms AS first_response_ms" : "NULL AS first_response_ms",
    has("completion_tokens")
      ? "completion_tokens AS completion_tokens"
      : "NULL AS completion_tokens",
    has("prompt_tokens") ? "prompt_tokens AS prompt_tokens" : "NULL AS prompt_tokens",
    has("cache_read_tokens") ? "cache_read_tokens AS cache_read_tokens" : "NULL AS cache_read_tokens",
  ].join(", ");
  const where = ["ts >= ?", "ts <= ?"];
  if (has("is_test")) where.push("COALESCE(is_test, 0) = 0");
  const sql =
    `SELECT ${select} FROM ${REQUESTS_TABLE} WHERE ${where.join(" AND ")}`;
  return db.prepare(sql).all(since, now) as RawRow[];
}

/**
 * 读取账号 × 模型的窗口观测（同步、只读、单次查询）。
 *
 * @param dbPath Agent2API 明细库路径（只读打开；文件不存在返回不可用）。
 * @param windowMs 回看窗口（毫秒），必须是有限正数。
 * @param now 窗口右端点，默认当前时间；未来时间戳不会进入统计。
 */
export function readRoutingObservations(
  dbPath: string,
  windowMs: number,
  now = Date.now(),
): RoutingObservationsSnapshot {
  if (typeof dbPath !== "string" || !dbPath.trim()) {
    return unavailable("requests 数据源不可用：未配置数据库路径");
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    return unavailable("观测窗口无效：windowMs 必须是有限正数");
  }
  if (!Number.isFinite(now)) {
    return unavailable("观测时钟无效：now 必须是有限时间戳");
  }
  const since = now - windowMs;
  if (!Number.isFinite(since)) {
    return unavailable("观测窗口越界：now - windowMs 不是有限时间戳");
  }
  if (!existsSync(dbPath)) {
    return unavailable("requests 数据文件不存在，路由观测不可用");
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(REQUESTS_TABLE);
    if (!table) {
      return unavailable("requests 表不存在，路由观测不可用");
    }

    const columns = readColumns(db);
    const missing = REQUIRED_COLUMNS.filter((column) => !columns.has(column));
    if (missing.length > 0) {
      return unavailable(
        `requests 表缺少必要列（${missing.join(", ")}），路由观测不可用`,
      );
    }

    const rawRows = readWindowRows(db, columns, since, now);
    const groups = new Map<string, Accumulator>();

    for (const row of rawRows) {
      // SQL 已经限定窗口；这里再兜底一次，防止驱动/类型异常把未来行带进来。
      const ts = numberOrNull(row.ts);
      if (ts === null || ts < since || ts > now) continue;

      // is_test=1 是引擎探测行：SQL 已过滤；缺列时这里是 0，不会误伤。
      if (numberOrNull(row.is_test) === 1) continue;

      const rawAccount = textOf(row.account_id);
      if (!rawAccount.trim()) continue; // 无账号归属，不能摊给任何账号。
      const accountId = rawAccount; // 精确匹配：不 trim、不改大小写。

      const model = textOf(row.model).trim().toLowerCase();
      if (!model) continue; // 无模型归属，无法用于路由。

      const key = JSON.stringify([accountId, model]);
      let acc = groups.get(key);
      if (!acc) {
        acc = newAccumulator(accountId, model);
        groups.set(key, acc);
      }

      acc.requests += 1;

      const status = numberOrNull(row.status);
      const statusCode = status === null ? null : Math.trunc(status);
      // 与 workboard 的 SQL 口径一致：error 只要非空（含空白文本）就算失败。
      const hasErrorText = typeof row.error === "string" && row.error !== "";
      const httpError = statusCode !== null && statusCode >= 400;
      const success =
        statusCode !== null &&
        statusCode >= 200 &&
        statusCode < 400 &&
        !hasErrorText;
      const error = httpError || hasErrorText;

      if (success) acc.successes += 1;
      if (error) {
        acc.errors += 1;
        if (statusCode !== null && (statusCode >= 500 || AVAILABILITY_STATUSES.has(statusCode))) {
          acc.availabilityErrors += 1;
        }
        if (statusCode !== null && CREDENTIAL_STATUSES.has(statusCode)) {
          acc.credentialErrors += 1;
        }
        if (statusCode !== null && CAPACITY_STATUSES.has(statusCode)) {
          acc.capacityErrors += 1;
        }
      }

      // lastUsedAt 只认已归类的成功/错误行：status 0/未知的新行不刷新它。
      if (success || error) {
        acc.lastUsedAt = acc.lastUsedAt === null ? ts : Math.max(acc.lastUsedAt, ts);
      }

      if (!success) continue;

      const firstResponseMs = numberOrNull(row.first_response_ms);
      const durationMs = numberOrNull(row.duration_ms);
      const completionTokens = numberOrNull(row.completion_tokens);
      // Agent2API 的 prompt_tokens 已包含缓存读取部分（OpenAI 口径）。
      const promptTokens = numberOrNull(row.prompt_tokens);
      if (promptTokens !== null && promptTokens >= LONG_PROMPT_TOKENS) {
        acc.longPromptSamples += 1;
        const cacheRead = numberOrNull(row.cache_read_tokens);
        if (cacheRead !== null && cacheRead > 0) acc.cachedPromptSamples += 1;
      }

      if (firstResponseMs !== null && firstResponseMs > 0) {
        acc.firstResponseSum += firstResponseMs;
        acc.firstResponseCount += 1;
      }
      if (
        firstResponseMs !== null &&
        firstResponseMs > 0 &&
        durationMs !== null &&
        durationMs > firstResponseMs &&
        completionTokens !== null &&
        completionTokens >= MIN_SPEED_COMPLETION_TOKENS
      ) {
        acc.speedSamples += 1;
        acc.generatedTokens += completionTokens;
        acc.generatedMs += durationMs - firstResponseMs;
      }
    }

    const rows = Array.from(groups.values(), toObservation).sort((left, right) => {
      if (left.accountId !== right.accountId) {
        return left.accountId < right.accountId ? -1 : 1;
      }
      if (left.model !== right.model) return left.model < right.model ? -1 : 1;
      return 0;
    });
    return { available: true, rows, note: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return unavailable(`requests 数据源读取失败：${message}`);
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响已经得到的只读结果。
    }
  }
}
