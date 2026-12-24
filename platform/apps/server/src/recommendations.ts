import type { Agent2ApiAdapter } from "@coding-hub/engines";
import {
  MODEL_CAPABILITY_LIMIT,
  compareModelSpeed,
  modelCapabilityRank,
  observedModelSpeed,
  type ModelSpeed,
} from "./model-performance.js";
import type { RoutingObservation, RoutingObservationsSnapshot } from "./routing-observations.js";

/**
 * 每日推荐：给用户一个「今天用哪个模型」的候选清单。
 *
 * 与 `RoutingPolicy` 的分工：路由策略在引擎侧自动选路（用户无感），这里把
 * 同一批事实翻译成给人看的建议——哪个模型、优先走哪个账号、为什么。
 *
 * 排序口径（本版本）：只在「能力榜 Top40 的确切发行版」里选模型（不扩展到同族
 * 变体），随后按实测速度三级排序：**① TPS 降序 → ② 首响应 TTFT 升序 → ③ 两者都
 * 缺测才退回旧的「临期紧急度 > 分摊能力 > 积分量」打分**。TPS 与 TTFT 是独立证据
 * （缺 token 读数不影响 TTFT，反之亦然），任一项已测都排在全缺测之前。
 * 速度证据是被动读取的路由观测，绝不主动发起探测，且只认当前可用账号。
 * 纯函数 `rankModels` 不碰 IO，便于单测。
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** 这些状态下账号不可能成为推荐头部（与路由策略的判定保持一致）。 */
const HARD_BLOCKED = new Set(["limiter", "cooldown", "disabled", "concurrency", "no-credentials"]);

function availableQueueEntries(queue: QueueFacts, enabledAccountIds: ReadonlySet<string>): QueueEntryFacts[] {
  return queue.ordered.filter((entry) => enabledAccountIds.has(entry.id) && !HARD_BLOCKED.has(entry.state));
}

function observationModelKey(model: string): string {
  return model.trim().toLowerCase();
}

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
/**
 * 速度证据回看窗口（毫秒）。
 *
 * 与 `RoutingPolicy` 的 `performance.windowMs` 默认值、以及
 * `model-performance` 的 `SPEED_WINDOW_MS` 对齐（均为 24h），保证「推荐」和
 * 「路由」看到的是同一批观测行。
 */
const SPEED_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface RecommendationOptions {
  /**
   * 推荐窗口：多少天内到期的积分算「临期」。
   *
   * 与路由策略的 `PLATFORM_EXPIRY_PRIORITY_DAYS`（默认 7 天）刻意不同——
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
  /**
   * 被动读取「账号 × 确切模型」的近期观测（与路由策略的 `observations` 同签名）。
   *
   * 缺省或返回不可用时，所有模型的速度都视为「未测」，排序退回临期/分摊口径；
   * 绝不因为这里没接上而去主动打模型探测。
   */
  observations?: (windowMs: number) => RoutingObservationsSnapshot;
  /** Credit usage timestamps older than this are unknown, never expiry evidence. */
  creditMaxAgeMs?: number;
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
  /** 能力榜名次（1..40）；推荐清单内恒为确切入榜的发行版。 */
  capabilityRank?: number;
  /** 实测本地生成 TPS（样本加权均值）；未测为 null（缺测不等于 0）。 */
  tokensPerSecond?: number | null;
  /** 参与 TPS 均值的有效速度样本数；0 表示未测。 */
  speedSamples?: number;
  /** 实测平均首响应（ms）；无有效样本为 null。 */
  avgFirstResponseMs?: number | null;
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
  at?: unknown;
  lastSuccessAt?: unknown;
  error?: unknown;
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
  creditMaxAgeMs = DAY_MS,
): AccountFacts[] {
  const maxAgeMs = Number.isFinite(creditMaxAgeMs) && creditMaxAgeMs > 0 ? creditMaxAgeMs : DAY_MS;
  const credits = new Map<string, { soonestExpiry: number | null; remaining: number | null }>();
  for (const row of usage) {
    const id = str(row.id);
    if (!id) continue;
    const usageRecord = record(row.usage);
    const at = num(row.lastSuccessAt ?? row.at);
    const staleOrFailed = Boolean(row.error || usageRecord?.error) || usageRecord === null ||
      at === null || at <= 0 || at > now || now - at > maxAgeMs;
    if (staleOrFailed || !usageRecord) {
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
 * 纯打分逻辑：输入账号事实 + 每个模型的候选队列（+ 可选观测行），输出推荐清单。
 *
 * 口径：
 * 1. 只保留能力榜 Top40 的确切发行版（`modelCapabilityRank` 非空），同族变体不放宽；
 * 2. 一个可用账号都没有的模型直接排除（引擎侧已被限流/禁用，推荐只会误导）；
 * 3. 速度按 `compareModelSpeed` 三级降序排：**TPS 降序 → TTFT 升序 → 全缺测殿后**。
 *    TPS 与 TTFT 互相独立（缺 token 读数不影响 TTFT 证据，反之亦然）；速度证据
 *    （`observedModelSpeed`）严格限定在该模型「当前可用」的账号集合内，被排除/
 *    限流/禁用的账号既不贡献样本也不参与打分；
 * 4. TPS 与 TTFT 都并列（含两者皆未测）时，才退回旧的「临期优先 → 分摊打分」。
 *
 * 排序/证据年龄以调用方传入的 `now` 为准。引擎侧在**扫描完成后**才读观测并打分、
 * 并以完成时刻作为快照时间戳，慢扫描期间过期的积分包与陈旧观测不会被当成新鲜证据。
 * 不主动发起任何模型探测：观测行由调用方以被动读取的快照传入。
 */
export function rankModels(input: {
  now: number;
  expiryDays: number;
  limit: number;
  accounts: AccountFacts[];
  queues: Map<string, QueueFacts>;
  observations?: readonly RoutingObservation[];
}): RecommendedModel[] {
  const windowMs = Math.max(1, input.expiryDays) * DAY_MS;
  const windowEnd = input.now + windowMs;
  const enabled = new Set(input.accounts.filter((account) => account.enabled).map((account) => account.id));
  const expiring = new Map<string, AccountFacts>();
  for (const account of input.accounts) {
    if (!account.enabled) continue;
    const expiry = account.soonestExpiry;
    if (expiry === null || expiry > windowEnd) continue;
    expiring.set(account.id, account);
  }
  const observations = input.observations ?? [];

  // 带内部排序元组的候选；tier 0 = 有临期头部，tier 1 = 纯分摊。
  const scored: Array<{ item: RecommendedModel; speed: ModelSpeed; tier: 0 | 1 }> = [];
  for (const [model, queue] of input.queues) {
    // 硬性入榜门槛：必须是能力榜 Top40 的确切发行版，绝不放宽到同族变体。
    const capabilityRank = modelCapabilityRank(model);
    if (capabilityRank === null) continue;

    const entries = [...queue.ordered, ...queue.blocked];
    const providers = [...new Set(entries.map((entry) => entry.provider).filter(Boolean))];
    const available = availableQueueEntries(queue, enabled);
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

    // 速度证据只认本模型「当前可用」的账号：被排除/限流/禁用的账号一律跳过。
    const eligibleAccountIds = new Set(available.map((entry) => entry.id));
    const speed = observedModelSpeed(model, observations, input.now, eligibleAccountIds);

    const item: RecommendedModel = {
      model,
      providers,
      reason: `${describeSpeed(speed)}：${
        mode === "expiry"
          ? `优先烧临期积分：${heads
              .map((entry) => expiring.get(entry.id)?.name ?? entry.id)
              .join("、")} ${formatExpiry(soonestExpiry, input.now)}到期；另有 ${available.length} 个可用账号可分摊`
          : `无临期积分：${available.length} 个账号可分摊，按可用性推荐`
      }`,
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
      capabilityRank,
      tokensPerSecond: speed.tokensPerSecond,
      speedSamples: speed.speedSamples,
      avgFirstResponseMs: speed.avgFirstResponseMs,
    };
    scored.push({ item, speed, tier: heads.length ? 0 : 1 });
  }

  // 速度三级排序：TPS 降序 → TTFT 升序 → 两项都并列（含都缺测）才退回临期 tier 与打分。
  // `compareModelSpeed` 已实现前两级，这里只在它返回 0 时继续往下比。
  scored.sort((left, right) => {
    const speed = compareModelSpeed(left.speed, right.speed);
    if (speed !== 0) return speed;
    if (left.tier !== right.tier) return left.tier - right.tier;
    // 同分时可用账号多者优先：同样划算的模型，能分摊的更快。
    return (
      right.item.score - left.item.score ||
      right.item.availableAccounts - left.item.availableAccounts ||
      left.item.model.localeCompare(right.item.model)
    );
  });

  const merged: RecommendedModel[] = [];
  for (const entry of scored) {
    if (merged.length >= input.limit) break;
    merged.push(entry.item);
  }
  return merged;
}

/** 把速度证据翻成一句诚实的推荐语前缀（未测明确标注，绝不写成 0）。 */
function describeSpeed(speed: ModelSpeed): string {
  const tps = speed.tokensPerSecond !== null
    ? `实测 ${speed.tokensPerSecond.toFixed(1)} t/s（${speed.speedSamples} 样本）`
    : null;
  // TPS 与首响应是互相独立的证据：缺 token 读数时 TTFT 仍然可用，不能一概说成未测。
  const ttft = speed.avgFirstResponseMs !== null
    ? `首响应 ${Math.round(speed.avgFirstResponseMs)} ms`
    : null;
  if (tps && ttft) return `${tps}，${ttft}`;
  if (tps) return tps;
  if (ttft) return `TPS 未测，${ttft}`;
  return "速度未测";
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
interface RecommendationComputeResult {
  data: RecommendationsSnapshot;
  /** Private sidecar from the same completed queue sweep; never exposed in API snapshots. */
  availableAccountIdsByModel: ReadonlyMap<string, ReadonlySet<string>>;
}

export class RecommendationEngine {
  private cache: {
    at: number;
    data: RecommendationsSnapshot;
    availableAccountIdsByModel: ReadonlyMap<string, ReadonlySet<string>>;
  } | null = null;
  private inFlight: Promise<RecommendationsSnapshot> | null = null;
  /** Per-model passive queue eligibility, independently refreshed for gateway-only deployments. */
  private readonly eligibilityCache = new Map<string, { at: number; ids: ReadonlySet<string> }>();
  private eligibilityInFlight: Promise<void> | null = null;

  constructor(
    private readonly adapter: Agent2ApiAdapter,
    private readonly log: Log,
    readonly options: RecommendationOptions,
  ) {}

  /** Routing must never start the expensive recommendation sweep on a failed request. */
  cachedSnapshot(): RecommendationsSnapshot | null {
    // 与下游 `selectModelFallbacks` 的准入规则保持一致：年龄锚定快照自己的
    // `generatedAt`，且时钟回拨让 `generatedAt` 落到未来时不再供出旧快照。
    const age = this.cache ? Date.now() - this.cache.at : Infinity;
    return this.cache && age >= 0 && age < CACHE_TTL_MS ? this.cache.data : null;
  }

  /**
   * Exact currently eligible Agent2API account ids, reused only from a fresh,
   * completed queue sweep. `undefined` means the model was not completely scanned.
   */
  eligibleAccountIds(model: string, now = Date.now()): ReadonlySet<string> | undefined {
    const key = observationModelKey(model);
    let selected: { at: number; ids: ReadonlySet<string> } | null = null;
    const targeted = this.eligibilityCache.get(key);
    if (targeted) {
      const age = now - targeted.at;
      if (age >= 0 && age < CACHE_TTL_MS) selected = targeted;
    }
    const snapshotAge = this.cache ? now - this.cache.at : Infinity;
    const snapshotIds = this.cache?.availableAccountIdsByModel.get(key);
    if (snapshotIds !== undefined && snapshotAge >= 0 && snapshotAge < CACHE_TTL_MS &&
      (!selected || this.cache!.at > selected.at)) {
      selected = { at: this.cache!.at, ids: snapshotIds };
    }
    return selected ? new Set(selected.ids) : undefined;
  }

  /**
   * Refresh passive account eligibility for a small set of scored releases.
   * Callers use this from a background cadence; request selection never starts
   * the queue sweep and never waits for it.
   */
  refreshEligibility(models: readonly string[]): Promise<void> {
    const unique = new Map<string, string>();
    for (const value of models) {
      const model = value.trim();
      const key = observationModelKey(model);
      if (model && modelCapabilityRank(model) !== null && !unique.has(key)) unique.set(key, model);
    }
    const now = Date.now();
    const pending = [...unique.entries()]
      .filter(([key]) => !this.hasFreshEligibility(key, now))
      .slice(0, MODEL_CAPABILITY_LIMIT)
      .map(([key, model]) => ({ key, model }));
    if (pending.length === 0) return Promise.resolve();
    // The full recommendation sweep already computes the same account-sidecar.
    // Let it finish rather than adding a second concurrent queue load.
    if (this.inFlight) return this.inFlight.then(() => undefined);
    if (this.eligibilityInFlight) return this.eligibilityInFlight;
    const refresh = this.refreshEligibilityBatch(pending).finally(() => {
      if (this.eligibilityInFlight === refresh) this.eligibilityInFlight = null;
    });
    this.eligibilityInFlight = refresh;
    return refresh;
  }

  private hasFreshEligibility(key: string, now: number): boolean {
    const targeted = this.eligibilityCache.get(key);
    if (targeted) {
      const age = now - targeted.at;
      if (age >= 0 && age < CACHE_TTL_MS) return true;
    }
    const snapshotAge = this.cache ? now - this.cache.at : Infinity;
    return this.cache !== null && snapshotAge >= 0 && snapshotAge < CACHE_TTL_MS &&
      this.cache.availableAccountIdsByModel.has(key);
  }

  private async refreshEligibilityBatch(models: Array<{ key: string; model: string }>): Promise<void> {
    try {
      const rawAccounts = await this.adapter.accountRecords();
      const enabledAccountIds = new Set((rawAccounts as RawAccount[])
        .filter((account) => bool(account.enabled, true))
        .map((account) => str(account.id))
        .filter(Boolean));
      const rows = await mapLimit(models, QUEUE_CONCURRENCY, async ({ key, model }) => {
        try {
          const queue = record(await this.adapter.routingQueue(model));
          if (!queue || !Array.isArray(queue.ordered) || !Array.isArray(queue.blocked)) return null;
          const facts: QueueFacts = {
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
          };
          return {
            key,
            at: Date.now(),
            ids: new Set(availableQueueEntries(facts, enabledAccountIds).map((entry) => entry.id)),
          };
        } catch {
          return null;
        }
      });
      for (const row of rows) {
        if (row) this.rememberEligibility(row.key, row.ids, row.at);
      }
    } catch (error) {
      this.log("warn", `smart-route eligibility refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private rememberEligibility(key: string, ids: ReadonlySet<string>, at: number): void {
    const current = this.eligibilityCache.get(key);
    if (!current || current.at <= at) this.eligibilityCache.set(key, { at, ids });
    const now = Date.now();
    for (const [entryKey, entry] of this.eligibilityCache) {
      const age = now - entry.at;
      if (age < 0 || age >= CACHE_TTL_MS) this.eligibilityCache.delete(entryKey);
    }
    const maxEntries = MODEL_CAPABILITY_LIMIT * 8;
    while (this.eligibilityCache.size > maxEntries) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [entryKey, entry] of this.eligibilityCache) {
        if (entry.at < oldestAt) {
          oldestKey = entryKey;
          oldestAt = entry.at;
        }
      }
      if (oldestKey === null) break;
      this.eligibilityCache.delete(oldestKey);
    }
  }

  snapshot(force = false): Promise<RecommendationsSnapshot> {
    const age = this.cache ? Date.now() - this.cache.at : Infinity;
    if (!force && this.cache && age >= 0 && age < CACHE_TTL_MS) {
      return Promise.resolve(this.cache.data);
    }
    if (!force && this.inFlight) return this.inFlight;
    const pending: Promise<RecommendationsSnapshot> = this.compute()
      .then(({ data, availableAccountIdsByModel }) => {
        // 强刷之后，较早的查询不能覆盖新结果。缓存年龄直接锚在快照自己的
        // `generatedAt` 上（完成时刻），不再另读一次时钟：`cachedSnapshot()`
        // 与下游 `selectModelFallbacks` 的临期证据准入（generatedAt 起算 60s）
        // 看到的是同一段年龄，慢扫描不会再出现「缓存还新、临期证据已老」。
        if (this.inFlight === pending) this.cache = { at: data.generatedAt, data, availableAccountIdsByModel };
        return data;
      })
      .catch((error: Error): RecommendationsSnapshot => {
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
      })
      .finally(() => {
        if (this.inFlight === pending) this.inFlight = null;
      });
    this.inFlight = pending;
    return pending;
  }

  private async compute(): Promise<RecommendationComputeResult> {
    const expiryDays = Math.max(1, this.options.expiryDays ?? DEFAULT_WINDOW_DAYS);
    const limit = Math.max(1, this.options.limit ?? 5);
    const maxModels = Math.max(1, this.options.maxModels ?? DEFAULT_MAX_MODELS);

    const [rawAccounts, rawUsage, models] = await Promise.all([
      this.adapter.accountRecords(),
      this.adapter.usageResults(),
      this.adapter.models(),
    ]);
    const enabledAccountIds = new Set((rawAccounts as RawAccount[])
      .filter((account) => bool(account.enabled, true))
      .map((account) => str(account.id))
      .filter(Boolean));
    const catalogIds = models.map((model) => model.id.trim()).filter(Boolean);
    // 先按能力榜 Top40 的确切发行版过滤目录（同族变体不放宽），再做 maxModels 截断。
    const rankedCatalog = catalogIds.filter((id) => modelCapabilityRank(id) !== null);

    // 优先评估客户端真正在调的模型，但**不被它饿死**：tracked 命中排前，
    // 其余入榜目录追加在后，再统一截断到 maxModels，保证好模型始终进候选。
    const tracked = (this.options.trackedModels?.() ?? []).map((id) => id.trim().toLowerCase());
    const trackedHits = tracked.length
      ? rankedCatalog.filter((id) => tracked.includes(id.toLowerCase()))
      : [];
    const rest = rankedCatalog.filter((id) => !trackedHits.includes(id));
    const scope = [...trackedHits, ...rest];
    const candidates = scope.filter((id) => !/image/i.test(id)).slice(0, maxModels);

    // 被动观测：只读快照，绝不主动打模型探测。读取推迟到队列扫描完成之后
    // （见下方 completedAt），保证证据年龄与快照时间戳同锚一个时刻；读取失败
    // 一律降级为「速度未测」。
    let observations: RoutingObservationsSnapshot;

    const queues = new Map<string, QueueFacts>();
    const availableAccountIdsByModel = new Map<string, ReadonlySet<string>>();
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
      const facts: QueueFacts = {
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
      };
      queues.set(row.model, facts);
      availableAccountIdsByModel.set(
        observationModelKey(row.model),
        new Set(availableQueueEntries(facts, enabledAccountIds).map((entry) => entry.id)),
      );
    }

    // 证据与快照的年龄统一锚定在**扫描完成时刻**：慢扫描（每模型 routingQueue
    // 可达 10s 超时）期间老去的观测样本会被正确判过期，扫描中新产生的样本则
    // 不再被开扫时刻的 `now` 误杀。读取放在队列扫描之后，保证拿到的是最新快照。
    const completedAt = Date.now();
    const accounts = buildAccountFacts(
      rawAccounts as RawAccount[],
      rawUsage as RawUsageRow[],
      completedAt,
      this.options.creditMaxAgeMs,
    );
    try {
      observations = this.options.observations?.(SPEED_WINDOW_MS) ?? {
        available: false,
        rows: [],
        note: "未接入路由观测",
      };
    } catch (error) {
      observations = {
        available: false,
        rows: [],
        note: `路由观测读取失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const items = rankModels({
      now: completedAt,
      expiryDays,
      limit,
      accounts,
      queues,
      observations: observations.available ? observations.rows : [],
    });
    const expiringAccounts = accounts.filter(
      (account) =>
        account.enabled &&
        account.soonestExpiry !== null &&
        account.soonestExpiry <= completedAt + expiryDays * DAY_MS,
    ).length;
    const mode: RecommendationsSnapshot["mode"] = items.some((item) => item.mode === "expiry")
      ? "expiry"
      : "spread";
    const measured = items.filter((item) => item.tokensPerSecond != null || item.avgFirstResponseMs != null).length;
    const speedNote = measured > 0
      ? `已按实测速度排序（${measured}/${items.length} 个有速度样本）`
      : observations.available
        ? "暂无满足门槛的实测速度样本"
        : "路由观测不可用，速度未参与排序";
    const note = mode === "expiry"
      ? `仅在能力榜 Top${MODEL_CAPABILITY_LIMIT} 内推荐；${speedNote}；${expiringAccounts} 个账号有 ${expiryDays} 天内到期的积分，优先走临期账号`
      : `仅在能力榜 Top${MODEL_CAPABILITY_LIMIT} 内推荐；${speedNote}；当前没有 ${expiryDays} 天内到期的积分，按可用账号数推荐以分摊`;

    if (items.length) {
      this.log("info", `recommendations: ${items.length} 个候选（${mode}）· ${note}`);
    }
    return {
      data: { generatedAt: completedAt, mode, expiryDays, items, expiringAccounts, note },
      availableAccountIdsByModel,
    };
  }
}
