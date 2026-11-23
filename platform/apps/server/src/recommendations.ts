import type { Agent2ApiAdapter } from "@coding-hub/engines";

/**
 * 每日推荐：给用户一个「今天用哪个模型」的候选清单。
 *
 * 与 `RoutingPolicy` 的分工：路由策略在引擎侧自动选路（用户无感），这里把
 * 同一批事实翻译成给人看的建议——哪个模型、优先走哪个账号、为什么。
 *
 * 打分是「均衡」而非「纯省钱」：临期积分的紧急度占大头，但可用账号数
 * （分摊能力）也计入，避免把所有流量压到一个快到期账号上拖慢速度。
 * 纯函数 `rankModels` 不碰 IO，便于单测。
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** 这些状态下账号不可能成为推荐头部（与路由策略的判定保持一致）。 */
const HARD_BLOCKED = new Set(["limiter", "cooldown", "disabled", "no-credentials"]);

/** 分摊能力在此饱和：可用账号再多也不再加分。 */
const SPREAD_FULL_ACCOUNTS = 5;
/** 单个临期账号的剩余积分在此饱和（避免一个巨量账号主导排序）。 */
const VOLUME_FULL_CREDITS = 100;
/** 权重：临期紧急度 > 分摊能力 > 积分量。 */
const WEIGHT_URGENCY = 0.5;
const WEIGHT_SPREAD = 0.3;
const WEIGHT_VOLUME = 0.2;

/** 结果缓存时长：页面轮询/多次刷新不应反复打引擎。 */
const CACHE_TTL_MS = 60_000;
/** 推荐窗口默认值（天）：足够覆盖月度套餐，又不至于把「还有一个月」当成火烧眉毛。 */
const DEFAULT_WINDOW_DAYS = 30;
/** 每次评估最多查多少个模型的候选队列（引擎 HTTP 有成本）。 */
const DEFAULT_MAX_MODELS = 200;
/** 候选并发：太高会给引擎压力，太低刷新会慢。 */
const QUEUE_CONCURRENCY = 8;

export interface RecommendationOptions {
  /**
   * 推荐窗口：多少天内到期的积分算「临期」。
   *
   * 与路由策略的 `PLATFORM_EXPIRY_PRIORITY_DAYS`（默认 3 天）刻意不同——
   * 路由是「马上要失效的应急」，推荐是「这几天该先烧谁」，窗口太短会让大部分
   * 日子都退化成「无临期」。默认 30 天，可用 PLATFORM_RECOMMEND_WINDOW_DAYS 覆盖。
   */
  expiryDays?: number;
  /** 返回多少个候选（默认 5，前端要求至少 3）。 */
  limit?: number;
  /** 每次评估的模型上限。 */
  maxModels?: number;
  /** 客户端实际在调的模型（为空则退回目录前 maxModels 个）。 */
  trackedModels?: () => string[];
}

export interface AccountFacts {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
  /** 该账号剩余积分合计（未上报为 null）。 */
  remaining: number | null;
  /** 仍有余额的积分包里最早到期时间。 */
  soonestExpiry: number | null;
}

export interface QueueEntryFacts {
  id: string;
  provider: string;
  state: string;
}

export interface QueueFacts {
  ordered: QueueEntryFacts[];
  blocked: QueueEntryFacts[];
}

export interface RecommendedAccount {
  id: string;
  name: string;
  provider: string;
  remaining: number;
  expiresAt: number;
}

export interface RecommendedModel {
  model: string;
  providers: string[];
  reason: string;
  score: number;
  /** 0..1，越接近 1 越快到期。 */
  urgency: number;
  /** 该模型可用（未被限流/禁用）的账号数。 */
  availableAccounts: number;
  expiringAccounts: RecommendedAccount[];
  soonestExpiry: number | null;
  /** expiry = 靠临期账号烧积分；spread = 无临期，按可用性推荐。 */
  mode: "expiry" | "spread";
}

export interface RecommendationsSnapshot {
  generatedAt: number;
  mode: "expiry" | "spread";
  expiryDays: number;
  items: RecommendedModel[];
  /** 临期账号总数（用于说明覆盖面）。 */
  expiringAccounts: number;
  note: string;
}

type Log = (level: "info" | "warn", message: string) => void;

interface RawAccount {
  id?: unknown;
  provider?: unknown;
  name?: unknown;
  displayName?: unknown;
  nickname?: unknown;
  enabled?: unknown;
}

interface RawUsageRow {
  id?: unknown;
  usage?: unknown;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    : [];
}

/**
 * 把引擎原始数据折算成每个账号的剩余积分与最早到期时间。
 *
 * 与 `RoutingPolicy.apply` 的口径一致：只统计 `remain > 0` 的积分包，
 * `available` 仅在没有任何积分包时兜底。
 */
export function buildAccountFacts(
  accounts: RawAccount[],
  usage: RawUsageRow[],
  now: number,
): AccountFacts[] {
  const credits = new Map<string, { soonestExpiry: number | null; remaining: number | null }>();
  for (const row of usage) {
    const id = str(row.id);
    if (!id) continue;
    const usageRecord = record(row.usage);
    if (!usageRecord) {
      credits.set(id, { soonestExpiry: null, remaining: null });
      continue;
    }
    let soonestExpiry: number | null = null;
    let remaining: number | null = null;
    for (const pack of list(usageRecord.credits)) {
      const remain = num(pack.remain);
      if (remain === null || remain <= 0) continue;
      remaining = (remaining ?? 0) + remain;
      const expiry = num(pack.expireAt);
      if (expiry && expiry > now && (soonestExpiry === null || expiry < soonestExpiry)) {
        soonestExpiry = expiry;
      }
    }
    const available = num(usageRecord.available);
    if (remaining === null && available !== null) remaining = available;
    credits.set(id, { soonestExpiry, remaining });
  }

  return accounts
    .map((account) => {
      const id = str(account.id);
      const facts = credits.get(id);
      return {
        id,
        provider: str(account.provider) || "agent2api",
        name: str(account.displayName) || str(account.name) || str(account.nickname) || id,
        enabled: bool(account.enabled, true),
        remaining: facts?.remaining ?? null,
        soonestExpiry: facts?.soonestExpiry ?? null,
      };
    })
    .filter((account) => account.id);
}

/**
 * 纯打分逻辑：输入账号事实 + 每个模型的候选队列，输出推荐清单。
 *
 * 有临期账号时只推荐「确实有临期账号可用」的模型（否则积分烧不掉）；
 * 结果不足 `limit` 时用纯分摊候选补齐，让页面永远有得选。
 */
export function rankModels(input: {
  now: number;
  expiryDays: number;
  limit: number;
  accounts: AccountFacts[];
  queues: Map<string, QueueFacts>;
}): RecommendedModel[] {
  const windowMs = Math.max(1, input.expiryDays) * DAY_MS;
  const windowEnd = input.now + windowMs;
  const enabled = new Map(input.accounts.filter((account) => account.enabled).map((account) => [account.id, account]));
  const expiring = new Map<string, AccountFacts>();
  for (const account of input.accounts) {
    if (!account.enabled) continue;
    const expiry = account.soonestExpiry;
    if (expiry === null || expiry > windowEnd) continue;
    expiring.set(account.id, account);
  }
  const expiryItems: RecommendedModel[] = [];
  const spreadItems: RecommendedModel[] = [];
  for (const [model, queue] of input.queues) {
    const entries = [...queue.ordered, ...queue.blocked];
    const providers = [...new Set(entries.map((entry) => entry.provider).filter(Boolean))];
    const available = queue.ordered.filter(
      (entry) => enabled.has(entry.id) && !HARD_BLOCKED.has(entry.state),
    );
    const heads = available.filter((entry) => expiring.has(entry.id));
    // 一个可用账号都没有的模型放进推荐只会误导（引擎侧已被限流/禁用）。
    if (available.length === 0) continue;

    const soonestExpiry = heads.length
      ? Math.min(...heads.map((entry) => expiring.get(entry.id)?.soonestExpiry ?? Infinity))
      : null;
    const urgency = soonestExpiry === null
      ? 0
      : clamp01(1 - (soonestExpiry - input.now) / windowMs);
    const spread = Math.min(1, available.length / SPREAD_FULL_ACCOUNTS);
    const volume = heads.length
      ? clamp01(
          heads.reduce((sum, entry) => sum + (expiring.get(entry.id)?.remaining ?? 0), 0)
            / (VOLUME_FULL_CREDITS * heads.length),
        )
      : 0;
    const score = WEIGHT_URGENCY * urgency + WEIGHT_SPREAD * spread + WEIGHT_VOLUME * volume;
    const mode: RecommendedModel["mode"] = heads.length ? "expiry" : "spread";

    const item: RecommendedModel = {
      model,
      providers,
      reason:
        mode === "expiry"
          ? `优先烧临期积分：${heads
              .map((entry) => expiring.get(entry.id)?.name ?? entry.id)
              .join("、")} ${formatExpiry(soonestExpiry, input.now)}到期；另有 ${available.length} 个可用账号可分摊`
          : `无临期积分：${available.length} 个账号可分摊，按可用性推荐`,
      score,
      urgency,
      availableAccounts: available.length,
      expiringAccounts: heads
        .map((entry) => {
          const account = expiring.get(entry.id);
          return {
            id: entry.id,
            name: account?.name ?? entry.id,
            provider: entry.provider,
            remaining: account?.remaining ?? 0,
            expiresAt: account?.soonestExpiry ?? 0,
          };
        })
        .sort((left, right) => left.expiresAt - right.expiresAt),
      soonestExpiry,
      mode,
    };
    // 临期候选优先；不足 limit 时用纯分摊候选补齐，保证页面永远有得选。
    (heads.length ? expiryItems : spreadItems).push(item);
  }

  // 同分时可用账号多者优先：同样划算的模型，能分摊的更快。
  const byScore = (left: RecommendedModel, right: RecommendedModel): number =>
    right.score - left.score ||
    right.availableAccounts - left.availableAccounts ||
    left.model.localeCompare(right.model);
  expiryItems.sort(byScore);
  spreadItems.sort(byScore);

  const merged: RecommendedModel[] = [];
  for (const item of [...expiryItems, ...spreadItems]) {
    if (merged.length >= input.limit) break;
    merged.push(item);
  }
  return merged;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** 「今天 / 明天 / N 天后」——比毫秒时间戳更适合放进推荐语。 */
function formatExpiry(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return "";
  const days = Math.ceil((expiresAt - now) / DAY_MS);
  if (days <= 0) return "今天";
  if (days === 1) return "明天";
  return `${days} 天后`;
}

/** 顺序执行但限制并发，避免一次性打爆引擎。 */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      const item = items[index];
      if (item === undefined) break;
      results.push(await task(item));
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * 推荐引擎：拉取账号额度与模型候选队列，调用 `rankModels` 得出快照。
 *
 * 结果缓存 `CACHE_TTL_MS`，页面轮询不会反复打引擎；「立即刷新」传 force。
 */
export class RecommendationEngine {
  private cache: { at: number; data: RecommendationsSnapshot } | null = null;

  constructor(
    private readonly adapter: Agent2ApiAdapter,
    private readonly log: Log,
    readonly options: RecommendationOptions,
  ) {}

  snapshot(force = false): Promise<RecommendationsSnapshot> {
    if (!force && this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) {
      return Promise.resolve(this.cache.data);
    }
    return this.compute()
      .then((data) => {
        this.cache = { at: Date.now(), data };
        return data;
      })
      .catch((error: Error) => {
        // 失败不缓存，下次刷新可重试；把原因带回页面而不是抛 500。
        this.log("warn", `recommendations: ${error.message}`);
        return {
          generatedAt: Date.now(),
          mode: "spread",
          expiryDays: this.options.expiryDays ?? DEFAULT_WINDOW_DAYS,
          items: [],
          expiringAccounts: 0,
          note: `推荐计算失败：${error.message}`,
        };
      });
  }

  private async compute(): Promise<RecommendationsSnapshot> {
    const now = Date.now();
    const expiryDays = Math.max(1, this.options.expiryDays ?? DEFAULT_WINDOW_DAYS);
    const limit = Math.max(1, this.options.limit ?? 5);
    const maxModels = Math.max(1, this.options.maxModels ?? DEFAULT_MAX_MODELS);

    const [rawAccounts, rawUsage, models] = await Promise.all([
      this.adapter.accountRecords(),
      this.adapter.usageResults(),
      this.adapter.models(),
    ]);
    const accounts = buildAccountFacts(rawAccounts as RawAccount[], rawUsage as RawUsageRow[], now);

    // 优先评估客户端真正在调的模型；没有流量数据时退回目录头部，保证有输出。
    const catalogIds = models.map((model) => model.id.trim()).filter(Boolean);
    const tracked = (this.options.trackedModels?.() ?? []).map((id) => id.trim().toLowerCase());
    const scope = tracked.length
      ? catalogIds.filter((id) => tracked.includes(id.toLowerCase()))
      : catalogIds.slice(0, maxModels);
    const candidates = scope.filter((id) => !/image/i.test(id)).slice(0, maxModels);

    const queues = new Map<string, QueueFacts>();
    const rows = await mapLimit(candidates, QUEUE_CONCURRENCY, async (model) => {
      try {
        return { model, queue: await this.adapter.routingQueue(model) };
      } catch {
        return null;
      }
    });
    for (const row of rows) {
      if (!row) continue;
      const queue = record(row.queue);
      if (!queue) continue;
      queues.set(row.model, {
        ordered: list(queue.ordered).map((entry) => ({
          id: str(entry.id),
          provider: str(entry.provider),
          state: str(entry.state),
        })),
        blocked: list(queue.blocked).map((entry) => ({
          id: str(entry.id),
          provider: str(entry.provider),
          state: str(entry.state),
        })),
      });
    }

    const items = rankModels({ now, expiryDays, limit, accounts, queues });
    const expiringAccounts = accounts.filter(
      (account) =>
        account.enabled &&
        account.soonestExpiry !== null &&
        account.soonestExpiry <= now + expiryDays * DAY_MS,
    ).length;
    const mode: RecommendationsSnapshot["mode"] = items.some((item) => item.mode === "expiry")
      ? "expiry"
      : "spread";
    const note = mode === "expiry"
      ? `${expiringAccounts} 个账号有 ${expiryDays} 天内到期的积分；推荐优先走临期账号，可用账号多者优先以兼顾速度`
      : `当前没有 ${expiryDays} 天内到期的积分；按可用账号数推荐，优先分摊避免单账号变慢`;

    if (items.length) {
      this.log("info", `recommendations: ${items.length} 个候选（${mode}）· ${note}`);
    }
    return { generatedAt: now, mode, expiryDays, items, expiringAccounts, note };
  }
}
