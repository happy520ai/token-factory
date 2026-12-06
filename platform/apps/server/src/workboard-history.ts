import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EngineId } from "./engine-catalog.js";
import type { WorkBoardHistoryGrain, WorkBoardHistoryPoint } from "./workboard-types.js";

const MAX_POINTS: Record<WorkBoardHistoryGrain, number> = {
  hour: 26,
  day: 366 * 5,
  week: 53 * 10,
  month: 12 * 20,
  year: 30,
};

export interface WorkBoardHistoryInput {
  grain: WorkBoardHistoryGrain;
  from: string;
  to: string;
  engine: "all" | EngineId;
  model: string | null;
  now?: number;
}

export interface WorkBoardDailyUsage {
  date: string;
  engine: EngineId;
  requests: number;
  successes: number;
  tokens: number;
  cacheHitTokens: number;
}

export interface WorkBoardHistoryResult {
  grain: WorkBoardHistoryGrain;
  from: string;
  to: string;
  generatedAt: number;
  points: WorkBoardHistoryPoint[];
  notes: string[];
}

const a2aDbPath = (dataDir: string): string => join(dataDir, "engines", "agent2api", "agent2api.db");

function parseDate(value: string, field: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${field} 必须使用 YYYY-MM-DD`);
  const date = new Date(`${value}T00:00:00`);
  if (!Number.isFinite(date.getTime()) || formatDay(date) !== value) {
    throw new Error(`${field} 不是有效日期`);
  }
  return date;
}

function formatDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function point(bucket: string): WorkBoardHistoryPoint {
  return {
    bucket,
    requests: 0,
    successes: 0,
    errors: 0,
    inputTokens: null,
    cacheReadTokens: null,
    outputTokens: null,
    totalTokens: null,
    measuredUsageRequests: 0,
    missingUsageRequests: 0,
  };
}

function nextBucket(date: Date, grain: WorkBoardHistoryGrain): Date {
  const next = new Date(date);
  if (grain === "hour") next.setHours(next.getHours() + 1, 0, 0, 0);
  else if (grain === "day") next.setDate(next.getDate() + 1);
  else if (grain === "week") next.setDate(next.getDate() + 7);
  else if (grain === "month") next.setMonth(next.getMonth() + 1, 1);
  else next.setFullYear(next.getFullYear() + 1, 0, 1);
  return next;
}

function bucketStart(date: Date, grain: WorkBoardHistoryGrain): Date {
  const start = new Date(date);
  if (grain === "hour") start.setMinutes(0, 0, 0);
  else if (grain === "day") start.setHours(0, 0, 0, 0);
  else if (grain === "week") {
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  } else if (grain === "month") start.setHours(0, 0, 0, 0), start.setDate(1);
  else start.setHours(0, 0, 0, 0), start.setMonth(0, 1);
  return start;
}

function bucketKey(date: Date, grain: WorkBoardHistoryGrain): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  if (grain === "hour") return `${formatDay(date)}T${String(date.getHours()).padStart(2, "0")}:00`;
  if (grain === "day") return formatDay(date);
  if (grain === "month") return `${year}-${month}`;
  if (grain === "year") return String(year);
  return formatDay(date);
}

function addUsage(target: WorkBoardHistoryPoint, values: Record<string, unknown>): void {
  const requests = Number(values.requests ?? 0);
  const successes = Number(values.successes ?? 0);
  const errors = Number(values.errors ?? 0);
  target.requests += Number.isFinite(requests) ? requests : 0;
  target.successes += Number.isFinite(successes) ? successes : 0;
  target.errors += Number.isFinite(errors) ? errors : 0;

  const usageRequests = Number(values.usage_requests ?? 0);
  const measuredSuccesses = Number(values.measured_successes ?? successes) || 0;
  target.missingUsageRequests += Math.max(0, measuredSuccesses - (Number.isFinite(usageRequests) ? usageRequests : 0));
  const input = values.input_tokens == null ? null : Number(values.input_tokens);
  const cache = values.cache_tokens == null ? null : Number(values.cache_tokens);
  const output = values.output_tokens == null ? null : Number(values.output_tokens);
  const total = values.total_tokens == null ? null : Number(values.total_tokens);
  const valid = Number.isFinite(usageRequests) && usageRequests > 0;
  if (valid) {
    target.measuredUsageRequests += usageRequests;
    if (input !== null && Number.isFinite(input)) target.inputTokens = (target.inputTokens ?? 0) + input;
    if (cache !== null && Number.isFinite(cache)) target.cacheReadTokens = (target.cacheReadTokens ?? 0) + cache;
    if (output !== null && Number.isFinite(output)) target.outputTokens = (target.outputTokens ?? 0) + output;
    if (total !== null && Number.isFinite(total)) target.totalTokens = (target.totalTokens ?? 0) + total;
  }
}

function safeDb(path: string, table: string, required: string[]): DatabaseSync | null {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!exists) { db.close(); return null; }
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
    if (required.some((column) => !columns.has(column))) { db.close(); return null; }
    return db;
  } catch {
    return null;
  }
}

/** Build a bounded, zero-filled calendar series from local Agent2API rows and platform gateway measurements. */
export async function buildWorkBoardHistory(
  dataDir: string,
  input: WorkBoardHistoryInput,
  dailyUsage?: () => Promise<WorkBoardDailyUsage[]>,
): Promise<WorkBoardHistoryResult> {
  const fromDate = parseDate(input.from, "from");
  const toDate = parseDate(input.to, "to");
  if (fromDate > toDate) throw new Error("from 不能晚于 to");
  const daySpan = Math.floor((Date.UTC(toDate.getFullYear(), toDate.getMonth(), toDate.getDate()) - Date.UTC(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate())) / 86_400_000) + 1;
  if (input.grain === "hour" && daySpan > 1) throw new Error("小时粒度只能查询单个自然日");
  if (input.grain === "day" && daySpan > 366 * 5) throw new Error(`日粒度最多查询 ${366 * 5} 天`);
  if (input.grain === "week" && daySpan > 53 * 7 * 10) throw new Error("周粒度最多查询 10 年");
  if (input.grain === "month" && daySpan > 366 * 20) throw new Error("月粒度最多查询 20 年");
  if (input.grain === "year" && daySpan > 366 * 30) throw new Error("年粒度最多查询 30 年");
  const fromStart = bucketStart(fromDate, input.grain);
  const toStart = bucketStart(toDate, input.grain);
  if (input.grain === "hour") toStart.setHours(23, 0, 0, 0);
  const buckets: WorkBoardHistoryPoint[] = [];
  const byKey = new Map<string, WorkBoardHistoryPoint>();
  let cursor = fromStart;
  while (cursor <= toStart && buckets.length <= MAX_POINTS[input.grain]) {
    const key = bucketKey(cursor, input.grain);
    const item = point(key);
    buckets.push(item);
    byKey.set(key, item);
    cursor = nextBucket(cursor, input.grain);
  }
  if (!buckets.length || buckets.length > MAX_POINTS[input.grain]) throw new Error(`该粒度最多查询 ${MAX_POINTS[input.grain]} 个时间点`);

  const notes: string[] = [];
  const grain = input.grain;
  const agent2ApiByBucket = new Map<string, WorkBoardHistoryPoint>();
  const a2a = input.engine === "magpie" ? null : safeDb(a2aDbPath(dataDir), "requests", [
    "ts", "status", "is_test",
  ]);
  if (input.engine !== "magpie" && !a2a) notes.push("Agent2API 请求历史不可用；历史记录缺失");
  const gateway = input.engine === "agent2api" ? null : safeDb(join(dataDir, "platform.db"), "gateway_requests", [
    "ts", "engine", "model", "status",
  ]);
  if (input.engine !== "agent2api" && !gateway) notes.push("平台网关历史不可用；Magpie 请求记录缺失");

  const fromTs = fromStart.getTime();
  const untilTs = input.grain === "hour"
    ? new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate() + 1).getTime()
    : nextBucket(toStart, grain).getTime();
  const whereA2a = ["ts >= ?", "ts < ?", "is_test = 0"];
  const paramsA2a: Array<number | string> = [fromTs, untilTs];
  if (a2a) {
    const columns = new Set((a2a.prepare("PRAGMA table_info(requests)").all() as Array<{ name: string }>).map((row) => row.name));
    const cache = columns.has("cache_read_tokens") ? "cache_read_tokens" : "NULL";
    const prompt = columns.has("prompt_tokens") ? "prompt_tokens" : "NULL";
    const completion = columns.has("completion_tokens") ? "completion_tokens" : "NULL";
    const total = columns.has("total_tokens") ? "total_tokens" : "NULL";
    const error = columns.has("error") ? "error" : "NULL";
    const model = columns.has("model") ? "model" : "''";
    const clientModel = columns.has("client_model") ? "client_model" : model;
    const upstreamModel = columns.has("upstream_model") ? "upstream_model" : model;
    if (input.model && columns.has("model")) {
      whereA2a.push(`(${model} = ? OR ${clientModel} = ? OR ${upstreamModel} = ?)`);
      paramsA2a.push(input.model, input.model, input.model);
    }
    const format = grain === "hour" ? "%Y-%m-%dT%H:00" : grain === "day" ? "%Y-%m-%d" : grain === "month" ? "%Y-%m" : grain === "year" ? "%Y" : null;
    const group = format
      ? `strftime('${format}', ts / 1000, 'unixepoch', 'localtime')`
      : "date(ts / 1000, 'unixepoch', 'localtime', '-' || ((strftime('%w', ts / 1000, 'unixepoch', 'localtime') + 6) % 7) || ' days')";
    try {
      const rows = a2a.prepare(
        `SELECT ${group} AS bucket, COUNT(*) AS requests, ` +
        `SUM(CASE WHEN CAST(status AS INTEGER) >= 400 OR (${error} IS NOT NULL AND ${error} <> '') THEN 1 ELSE 0 END) AS errors, ` +
        `SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 AND (${error} IS NULL OR ${error} = '') THEN 1 ELSE 0 END) AS successes, ` +
        `SUM(CASE WHEN ${prompt} IS NOT NULL THEN MAX(0, ${prompt} - COALESCE(${cache}, 0)) END) AS input_tokens, ` +
        `SUM(${cache}) AS cache_tokens, SUM(${completion}) AS output_tokens, ` +
        `SUM(CASE WHEN ${total} IS NOT NULL THEN ${total} WHEN ${prompt} IS NOT NULL OR ${completion} IS NOT NULL THEN COALESCE(${prompt}, 0) + COALESCE(${completion}, 0) ELSE NULL END) AS total_tokens, ` +
        `SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 AND (${error} IS NULL OR ${error} = '') AND (COALESCE(${total}, 0) > 0 OR COALESCE(${prompt}, 0) > 0 OR COALESCE(${completion}, 0) > 0 OR COALESCE(${cache}, 0) > 0) THEN 1 ELSE 0 END) AS usage_requests, ` +
        `SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 AND (${error} IS NULL OR ${error} = '') THEN 1 ELSE 0 END) AS measured_successes ` +
        `FROM requests WHERE ${whereA2a.join(" AND ")} GROUP BY bucket`,
      ).all(...paramsA2a) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const key = String(row.bucket ?? "");
        const source = point(key);
        if (!byKey.has(key)) continue;
        addUsage(source, row);
        agent2ApiByBucket.set(key, source);
        const target = byKey.get(key);
        if (target) addUsage(target, row);
      }
    } catch {
      notes.push("Agent2API 请求历史字段不完整；仅显示能读取的请求数据");
    }
    a2a.close();
  }

  const gatewayRequestsByBucket = new Map<string, number>();
  const gatewaySuccessesByBucket = new Map<string, number>();
  const gatewayErrorsByBucket = new Map<string, number>();
  const gatewayMeasuredByBucket = new Map<string, WorkBoardHistoryPoint>();
  if (gateway) {
    const columns = new Set((gateway.prepare("PRAGMA table_info(gateway_requests)").all() as Array<{ name: string }>).map((row) => row.name));
    const cache = columns.has("cache_read_tokens") ? "cache_read_tokens" : "NULL";
    const inputTokens = columns.has("input_tokens") ? "input_tokens" : "NULL";
    const outputTokens = columns.has("output_tokens") ? "output_tokens" : "NULL";
    const totalTokens = columns.has("total_tokens") ? "total_tokens" : "NULL";
    const format = grain === "hour" ? "%Y-%m-%dT%H:00" : grain === "day" ? "%Y-%m-%d" : grain === "month" ? "%Y-%m" : grain === "year" ? "%Y" : null;
    const group = format
      ? `strftime('${format}', ts / 1000, 'unixepoch', 'localtime')`
      : "date(ts / 1000, 'unixepoch', 'localtime', '-' || ((strftime('%w', ts / 1000, 'unixepoch', 'localtime') + 6) % 7) || ' days')";
    const where = ["ts >= ?", "ts < ?", "engine = 'magpie'"];
    const params: Array<number | string> = [fromTs, untilTs];
    if (input.model) { where.push("model = ?"); params.push(input.model); }
    try {
      const rows = gateway.prepare(
        `SELECT ${group} AS bucket, COUNT(*) AS requests, ` +
        "SUM(CASE WHEN CAST(status AS INTEGER) >= 400 THEN 1 ELSE 0 END) AS errors, " +
        "SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 THEN 1 ELSE 0 END) AS successes, " +
        `SUM(${inputTokens}) AS input_tokens, SUM(${cache}) AS cache_tokens, SUM(${outputTokens}) AS output_tokens, SUM(${totalTokens}) AS total_tokens, ` +
        `SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 AND (COALESCE(${inputTokens}, 0) > 0 OR COALESCE(${cache}, 0) > 0 OR COALESCE(${outputTokens}, 0) > 0 OR COALESCE(${totalTokens}, 0) > 0) THEN 1 ELSE 0 END) AS usage_requests, ` +
        `SUM(CASE WHEN CAST(status AS INTEGER) >= 200 AND CAST(status AS INTEGER) < 400 AND ${inputTokens} = 0 AND ${outputTokens} = 0 AND ${totalTokens} = 0 AND ${cache} = 0 THEN 1 ELSE 0 END) AS explicit_zero_requests ` +
        `FROM gateway_requests WHERE ${where.join(" AND ")} GROUP BY bucket`,
      ).all(...params) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const key = String(row.bucket ?? "");
        const target = byKey.get(key);
        if (!target) continue;
        const requests = Number(row.requests ?? 0);
        const successes = Number(row.successes ?? 0);
        const errors = Number(row.errors ?? 0);
        gatewayRequestsByBucket.set(key, (gatewayRequestsByBucket.get(key) ?? 0) + requests);
        gatewaySuccessesByBucket.set(key, (gatewaySuccessesByBucket.get(key) ?? 0) + successes);
        gatewayErrorsByBucket.set(key, (gatewayErrorsByBucket.get(key) ?? 0) + errors);
        const source = point(key);
        addUsage(source, row);
        gatewayMeasuredByBucket.set(key, source);
        addUsage(target, row);
      }
    } catch {
      notes.push("平台网关历史只包含请求与耗时，Token 拆分缺测");
    }
    gateway.close();
    if (!columns.has("total_tokens")) notes.push("Magpie 历史 token/cache 只从平台开始持久化后可查；旧记录缺测");
  }

  if (input.engine !== "agent2api" && !input.model && grain !== "hour" && dailyUsage) {
    try {
      const dailyRows = await dailyUsage();
      const dailyByBucket = new Map<string, { requests: number; successes: number; tokens: number; cacheHitTokens: number }>();
      for (const row of dailyRows) {
        if (row.engine !== "magpie" || row.date < input.from || row.date > input.to) continue;
        const date = parseDate(row.date, "usage date");
        const key = bucketKey(bucketStart(date, grain), grain);
        if (!byKey.has(key)) continue;
        const daily = dailyByBucket.get(key) ?? { requests: 0, successes: 0, tokens: 0, cacheHitTokens: 0 };
        daily.requests += row.requests;
        daily.successes += row.successes;
        daily.tokens += row.tokens;
        daily.cacheHitTokens += row.cacheHitTokens;
        dailyByBucket.set(key, daily);
      }
      for (const [key, daily] of dailyByBucket) {
        const target = byKey.get(key);
        if (!target) continue;
        const agent2 = agent2ApiByBucket.get(key);
        const gatewayRequests = gatewayRequestsByBucket.get(key) ?? 0;
        const gatewaySuccesses = gatewaySuccessesByBucket.get(key) ?? 0;
        const gatewayErrors = gatewayErrorsByBucket.get(key) ?? 0;
        const magpie = gatewayMeasuredByBucket.get(key);
        const magpieHasMeasuredUsage = (magpie?.measuredUsageRequests ?? 0) > 0;

        if (agent2 || gatewayRequests > 0) {
          target.requests = (agent2?.requests ?? 0) + Math.max(gatewayRequests, daily.requests);
          target.successes = (agent2?.successes ?? 0) + Math.max(gatewaySuccesses, daily.successes);
          target.errors = (agent2?.errors ?? 0) + Math.max(gatewayErrors, daily.requests - daily.successes);
        } else {
          target.requests = daily.requests;
          target.successes = daily.successes;
          target.errors = Math.max(0, daily.requests - daily.successes);
        }

        if (magpieHasMeasuredUsage) {
          target.inputTokens = (agent2?.inputTokens ?? 0) + (magpie?.inputTokens ?? 0);
          target.cacheReadTokens = (agent2?.cacheReadTokens ?? 0) + (magpie?.cacheReadTokens ?? 0);
          target.outputTokens = (agent2?.outputTokens ?? 0) + (magpie?.outputTokens ?? 0);
          target.totalTokens = (agent2?.totalTokens ?? 0) + (magpie?.totalTokens ?? 0);
          target.measuredUsageRequests = (agent2?.measuredUsageRequests ?? 0) + (magpie?.measuredUsageRequests ?? 0);
        } else {
          target.inputTokens = (agent2?.inputTokens ?? 0) + Math.max(0, daily.tokens - daily.cacheHitTokens);
          target.cacheReadTokens = (agent2?.cacheReadTokens ?? 0) + daily.cacheHitTokens;
          target.outputTokens = agent2?.outputTokens ?? null;
          target.totalTokens = (agent2?.totalTokens ?? 0) + daily.tokens;
          target.measuredUsageRequests = (agent2?.measuredUsageRequests ?? 0) + daily.requests;
          notes.push("Magpie 日历史用量来源为 daily usage 快照；旧记录输出 Token 拆分缺测");
        }
        target.missingUsageRequests = Math.max(0, target.requests - target.measuredUsageRequests);
      }
    } catch {
      notes.push("Magpie daily usage 历史快照不可用");
    }
  }
  for (const item of buckets) item.missingUsageRequests = Math.max(item.missingUsageRequests, item.requests - item.measuredUsageRequests);
  return {
    grain,
    from: input.from,
    to: input.to,
    generatedAt: input.now ?? Date.now(),
    points: buckets,
    notes: [...new Set(notes)],
  };
}
