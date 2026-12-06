import type { Agent2ApiAdapter, EngineModel } from "@coding-hub/engines";
import type { RoutingObservation, RoutingObservationsSnapshot } from "./routing-observations.js";

export interface RoutingPerformanceOptions {
  windowMs?: number;
  minSamples?: number;
  minSuccessRate?: number;
  maxFirstResponseMs?: number;
  minTokensPerSecond?: number;
}

export const DEFAULT_ROUTING_PERFORMANCE = {
  windowMs: 24 * 60 * 60 * 1000,
  minSamples: 5,
  minSuccessRate: 0.8,
  maxFirstResponseMs: 15_000,
  minTokensPerSecond: 40,
};

export interface RoutingPerformanceState {
  windowMs: number;
  minSamples: number;
  minSuccessRate: number;
  maxFirstResponseMs: number;
  minTokensPerSecond: number;
  available: boolean;
  note: string | null;
}

export interface RoutingAccountAssessment {
  accountId: string;
  accountName: string;
  state: "pass" | "unverified" | "degraded";
  reasons: string[];
  samples: number;
  successRate: number | null;
  avgFirstResponseMs: number | null;
  tokensPerSecond: number | null;
}

export interface RoutingPolicyOptions {
  /** Credits expiring within this many days are routed with priority. */
  expiryDays: number;
  intervalMs: number;
  enabled: boolean;
  /**
   * Strategy used when nobody is expiring (`spread` mode).
   *
   * Defaults to `rotate`: requests are shared across every account that can
   * serve the model, so no account sits idle. Balance alone would throw away
   * prompt-prefix caching (each turn lands on a different cold account), which
   * is why `spreadSticky` defaults to `session` — see below.
   */
  spreadStrategy?: "order" | "rotate";
  /**
   * How long a session stays pinned to the account it first used.
   *
   * Rotation only pays off if consecutive turns of one conversation keep
   * hitting the same account: the context prefix is identical every turn, so
   * pinning restores full cache reuse while different sessions still spread
   * over the fleet. `session` uses the client's `x-session-id` when present
   * and the engine's content hash otherwise; the gateway stamps the header
   * itself when the client does not send one.
   */
  spreadSticky?: "off" | "auto" | "session" | "turn";
  /**
   * Models the client actually calls, most-used first. The policy only manages
   * these: the engine caps per-model profiles at 500 while advertising ~880
   * models, so sweeping everything both failed en masse and starved the SQLite
   * writer. Absent means "manage everything up to maxModels" (fresh install).
   * Called once per sweep so the scope follows live traffic.
   */
  trackedModels?: () => string[];
  /** Cap on how many models the sweep may touch per pass. */
  maxModels?: number;
  /**
   * Upper bound on queue reads in flight per batch. Clamped to [1, 8]:
   * the engine's own concurrency guard trips well below unbounded fan-out,
   * and writes stay strictly serial regardless of this setting.
   */
  queueConcurrency?: number;
  /** Passive account × exact-model observations; never sends model probes. */
  observations?: (windowMs: number) => RoutingObservationsSnapshot;
  /** Safety floors only: eligible accounts are still ordered by expiry. */
  performance?: RoutingPerformanceOptions;
  /** Older quota snapshots cannot establish expiry priority, never exhaustion. */
  creditMaxAgeMs?: number;
  /** An administrator-selected account, restored from the control-plane store. */
  preferredAccountId?: string | null;
  /** Persist before changing the active preference; a failed save leaves it intact. */
  savePreferredAccount?: (accountId: string | null) => void;
}

export type RoutingPolicyMode = "manual" | "expiry" | "spread" | "idle" | "error";

export class RoutingPreferenceError extends Error {}

export interface RoutingPolicyModelState {
  model: string;
  strategy: "order" | "rotate";
  /** The manually preferred account when it can serve this model. */
  preferredAccountId?: string | null;
  /** Providers that can serve this model (from the engine queue). */
  providers: string[];
  /**
   * Accounts taken out of the rotation because they measured below a safety
   * floor. They keep their credits and stay usable as manual overflow; the
   * engine simply stops routing to them for this model.
   */
  excluded: number;
  /** Accounts inside the expiry window that this model can use. */
  expiring: number;
  /** Degraded accounts remain eligible for overflow, not expiry promotion. */
  guarded?: number;
  unverified?: number;
  assessments?: RoutingAccountAssessment[];
}

export interface RoutingPolicyExpiringAccount {
  id: string;
  name: string;
  provider: string;
  expiresAt: number;
}

export interface RoutingPolicySnapshot {
  enabled: boolean;
  preferredAccountId: string | null;
  expiryDays: number;
  intervalMs: number;
  mode: RoutingPolicyMode;
  running: boolean;
  lastRunAt: number | null;
  lastError: string | null;
  updatedAt: number | null;
  /** Accounts with credits expiring inside the window (empty = spread mode). */
  expiring: RoutingPolicyExpiringAccount[];
  models: RoutingPolicyModelState[];
  /** How many models the last sweep considered (tracked scope or maxModels). */
  scopeSize: number;
  /** Models whose routing queue could not be read in the last sweep. */
  queueFailed: number;
  performance?: RoutingPerformanceState;
  creditWarnings?: Array<{ accountId: string; accountName: string; reason: string }>;
}

type Log = (level: "info" | "warn", message: string) => void;

interface AccountRecord {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
}

interface CreditFacts {
  /** Earliest expiry (ms) among packs that still hold a balance. */
  soonestExpiry: number | null;
  /** Remaining credits across packs (null when the account reports none). */
  remaining: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_EXPIRY_PRIORITY_DAYS = 7;
/** How long a model whose profile write was rejected stays out of the sweep. */
const REJECT_RETRY_MS = 30 * 60 * 1000;
/**
 * Upper bound on background queue reads in flight per sweep.
 *
 * The queue endpoint is one HTTP GET per model (~880 candidates); serial reads
 * made a 500-model sweep take tens of minutes. Four keeps the engine warm
 * without tripping its own concurrency guard, and writes stay strictly serial
 * so the SQLite writer is never contended.
 */
const QUEUE_CONCURRENCY = 4;
const MAX_QUEUE_CONCURRENCY = 8;

/** Clamp the per-batch queue-read fan-out (1 = serial, 8 = hard ceiling). */
function queueConcurrencyOf(options: RoutingPolicyOptions): number {
  const raw = options.queueConcurrency;
  if (raw === undefined || !Number.isFinite(raw)) return QUEUE_CONCURRENCY;
  return Math.max(1, Math.min(MAX_QUEUE_CONCURRENCY, Math.floor(raw)));
}

/** Shared input snapshot so consecutive/parallel prepares read the pool once. */
interface FleetSnapshot {
  /** Read completion time and earliest boundary of the cached facts. */
  at: number;
  validUntil: number;
  accounts: Array<Record<string, unknown>>;
  usage: Array<Record<string, unknown>>;
  models: EngineModel[];
  observations: RoutingObservationsSnapshot;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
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

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function performanceSettings(options: RoutingPerformanceOptions = {}): RoutingPerformanceState {
  const bounded = (value: number | undefined, fallback: number, min: number, max: number): number =>
    value !== undefined && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  return {
    windowMs: bounded(options.windowMs, DEFAULT_ROUTING_PERFORMANCE.windowMs, 60_000, 7 * DAY_MS),
    minSamples: Math.round(bounded(options.minSamples, DEFAULT_ROUTING_PERFORMANCE.minSamples, 1, 1000)),
    minSuccessRate: bounded(options.minSuccessRate, DEFAULT_ROUTING_PERFORMANCE.minSuccessRate, 0, 1),
    maxFirstResponseMs: bounded(options.maxFirstResponseMs, DEFAULT_ROUTING_PERFORMANCE.maxFirstResponseMs, 0, 300_000),
    minTokensPerSecond: bounded(options.minTokensPerSecond, DEFAULT_ROUTING_PERFORMANCE.minTokensPerSecond, 0, 1000),
    available: false,
    note: null,
  };
}

function assessAccount(
  account: AccountRecord,
  observation: RoutingObservation | undefined,
  settings: RoutingPerformanceState,
  now: number,
): RoutingAccountAssessment {
  const assessment: RoutingAccountAssessment = {
    accountId: account.id,
    accountName: account.name,
    state: "unverified",
    reasons: [],
    samples: 0,
    successRate: null,
    avgFirstResponseMs: null,
    tokensPerSecond: null,
  };
  if (!settings.available || !observation || observation.lastUsedAt === null ||
      observation.lastUsedAt < now - settings.windowMs || observation.lastUsedAt > now) {
    assessment.reasons.push(settings.available ? "暂无近期有效样本" : "观测数据不可用");
    return assessment;
  }
  // Unknown/cancelled status is not success and must not dilute real failures.
  const samples = observation.successes + observation.errors;
  assessment.samples = samples;
  assessment.successRate = samples > 0 ? observation.successes / samples : null;
  assessment.avgFirstResponseMs = observation.avgFirstResponseMs;
  assessment.tokensPerSecond = observation.tokensPerSecond;
  if (samples < settings.minSamples) {
    assessment.reasons.push(`有效样本不足 ${settings.minSamples} 次`);
    return assessment;
  }
  if (assessment.successRate !== null && assessment.successRate < settings.minSuccessRate) {
    assessment.reasons.push("近期成功率低于底线");
  }
  const firstResponseVerified = settings.maxFirstResponseMs === 0 ||
    (observation.firstResponseSamples >= settings.minSamples && observation.avgFirstResponseMs !== null);
  const generationVerified = settings.minTokensPerSecond === 0 ||
    (observation.speedSamples >= settings.minSamples && observation.tokensPerSecond !== null);
  const speedVerified = firstResponseVerified && generationVerified;
  // Apply each measured floor independently: missing token data cannot hide
  // a measured slow first response, and vice versa.
  if (firstResponseVerified && settings.maxFirstResponseMs > 0 && observation.avgFirstResponseMs !== null &&
      observation.avgFirstResponseMs > settings.maxFirstResponseMs) {
    assessment.reasons.push("平均首响应超过底线");
  }
  if (generationVerified && settings.minTokensPerSecond > 0 && observation.tokensPerSecond !== null &&
      observation.tokensPerSecond < settings.minTokensPerSecond) {
    assessment.reasons.push("生成速度低于底线");
  }
  if (assessment.reasons.length) {
    assessment.state = "degraded";
  } else if (!speedVerified) {
    assessment.reasons.push("速度样本不足，保留临期优先");
  } else {
    assessment.state = "pass";
  }
  return assessment;
}

/**
 * Per-service routing policy for the Agent2API pool.
 *
 * Two modes, recomputed on an interval:
 *
 * - `expiry` — at least one healthy carrier of a model holds credits that
 *   expire inside the window. Those accounts are moved to the front through
 *   the engine's native `accountOrder` (per provider), while every other
 *   account stays eligible and simply follows as overflow. Expiring balance is
 *   preferred, but a rate-limited / saturated / failed expiring account never
 *   removes the normal standby pool.
 * - `spread` — nobody expires soon (or every expiring carrier is hard-blocked).
 *   The strategy comes from `spreadStrategy` (default `rotate`, so requests are
 *   shared across every eligible account) and sessions are pinned per
 *   `spreadSticky` (default `session`) to keep prompt-prefix caching effective.
 *   Set `order` + `off` to go back to "head account until it breaks".
 *
 * The engine has no native two-tier mode, so the tiers are expressed as
 * per-model routing profiles (`accountOrder` + `strategy`) — not as
 * `excludedAccounts`, which would drop the overflow pool. Profiles are only
 * written when the computed shape changes, and a failed write (for example a
 * model occupied by a custom routing group) is logged, never fatal.
 *
 * Profile cleanup is intentionally not performed: the engine's queue endpoint
 * returns the effective strategy/sticky and candidate plan, but not the raw
 * per-model profile (`accountOrder` / `excludedAccounts` / `providers`). There
 * is therefore no safe way to prove that a same-named profile is still the one
 * this policy wrote — an admin may have edited it afterwards. Removing it
 * would risk deleting user configuration, so stale profiles are left in place
 * until a verifiable ownership/read-back mechanism exists.
 */
export class RoutingPolicy {
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private running = false;
  private lastRunAt: number | null = null;
  private lastError: string | null = null;
  private updatedAt: number | null = null;
  private mode: RoutingPolicyMode = "idle";
  private expiring: RoutingPolicyExpiringAccount[] = [];
  private creditWarnings: NonNullable<RoutingPolicySnapshot["creditWarnings"]> = [];
  private models: RoutingPolicyModelState[] = [];
  private applied = new Map<string, string>();
  /** Model id → epoch ms before which a failed profile write is not retried. */
  private rejected = new Map<string, number>();
  /** Serialize timer/manual/request evaluations so older writes cannot win. */
  private inFlight: Promise<void> | null = null;
  /** First-request preparation and its bounded freshness/negative cache. */
  private preparing = new Map<string, Promise<boolean>>();
  private evaluatedAt = new Map<string, number>();
  /** Models whose last prepare failed; they get a short negative window. */
  private prepareFailedAt = new Set<string>();
  private readyExpiring = new Set<string>();
  /**
   * Shared fleet snapshot (accounts/usage/models/observations) with a
   * single-flight load. A sweep and concurrent/serial prepares of different
   * models reuse it instead of re-reading the pool: the three endpoints are
   * identical for every model in the same interval, and a 129-account read of
   * `/api/accounts` alone took 8.1 s.
   */
  private snapshotCache: { at: number; value: FleetSnapshot } | null = null;
  private snapshotInFlight: Promise<FleetSnapshot> | null = null;
  /** bumped by invalidate(); a stale load must not backfill the cache. */
  private snapshotEpoch = 0;
  /** Facts may expire before the regular per-model freshness window ends. */
  private evaluatedUntil = new Map<string, number>();
  /** How many models the last sweep actually considered. */
  private scopeSize = 0;
  /** Queue reads that failed in the last sweep (observable, reset each pass). */
  private queueFailed = 0;
  private preferredAccountId: string | null;
  private performanceState: RoutingPerformanceState = {
    ...DEFAULT_ROUTING_PERFORMANCE,
    available: false,
    note: null,
  };

  constructor(
    private readonly adapter: Agent2ApiAdapter,
    private readonly log: Log,
    readonly options: RoutingPolicyOptions,
  ) {
    this.performanceState = performanceSettings(options.performance);
    this.preferredAccountId = typeof options.preferredAccountId === "string"
      ? options.preferredAccountId.trim() || null
      : null;
  }

  async setPreferredAccount(accountId: string | null): Promise<RoutingPolicySnapshot> {
    if (accountId !== null) {
      if (typeof accountId !== "string" || !accountId.trim()) {
        throw new RoutingPreferenceError("accountId must be a non-empty string or null");
      }
      accountId = accountId.trim();
      const accounts = await this.adapter.accountRecords();
      const account = accounts.find((item) => str(item.id) === accountId);
      if (!account || !bool(account.enabled, true)) {
        throw new RoutingPreferenceError("账号不存在或已停用，无法设为优先账号");
      }
    }
    this.options.savePreferredAccount?.(accountId);
    this.preferredAccountId = accountId;
    this.invalidate();
    // Include models prepared outside the traffic sweep when clearing/switching.
    this.preferenceModels = new Set([
      ...this.preferenceModels,
      ...this.models.filter((model) => model.preferredAccountId).map((model) => model.model.toLowerCase()),
    ]);
    this.rejected.clear();
    return this.runNow();
  }

  /** Previously overridden models must also have their profiles restored. */
  private preferenceModels = new Set<string>();

  start(): void {
    if (!this.options.enabled || this.timer) return;
    this.stopped = false;
    // The engines boot alongside the control plane; a short first delay lets
    // them become healthy instead of logging a failed first evaluation.
    this.schedule(10_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule(this.lastError ? 10_000 : this.options.intervalMs));
    }, delayMs);
    this.timer.unref();
  }

  snapshot(): RoutingPolicySnapshot {
    return {
      enabled: this.options.enabled,
      preferredAccountId: this.preferredAccountId,
      expiryDays: this.options.expiryDays,
      intervalMs: this.options.intervalMs,
      mode: this.mode,
      running: this.running,
      lastRunAt: this.lastRunAt,
      lastError: this.lastError,
      updatedAt: this.updatedAt,
      expiring: this.expiring,
      models: this.models,
      scopeSize: this.scopeSize,
      queueFailed: this.queueFailed,
      performance: this.performanceState,
      creditWarnings: this.creditWarnings,
    };
  }

  /** Force one evaluation (the admin API and tests call this directly). */
  async runNow(): Promise<RoutingPolicySnapshot> {
    // Refresh only this evaluation; a queued prepare can reuse its new facts.
    await this.tick(undefined, true);
    return this.snapshot();
  }

  /**
   * Drop every cached fact so the next evaluation (sweep or prepare) re-reads
   * the pool. Call after administrative changes — accounts added/removed,
   * credits granted, providers renamed. Old in-flight loads may still return
   * to their original caller, but they can no longer backfill this cache nor
   * grant expiry priority computed from the pre-change world.
   */
  invalidate(): void {
    this.snapshotCache = null;
    this.snapshotInFlight = null;
    this.snapshotEpoch += 1;
    // Expiry conclusions and per-model freshness were derived from the old
    // pool; keeping them could pin traffic to accounts that no longer exist.
    this.readyExpiring.clear();
    this.evaluatedAt.clear();
    this.evaluatedUntil.clear();
    this.prepareFailedAt.clear();
  }

  /**
   * Single-flight fleet read with a TTL bounded by `intervalMs`.
   *
   * - Consecutive or parallel prepares of different models share one read.
   * - Failures are never cached as success: a rejected load stays rejected and
   *   only the outer `tick` decides how it surfaces.
   * - The TTL is `min(intervalMs, creditMaxAgeMs/4)` so a cached snapshot ages
   *   out well before a quota reading could be mistaken for fresh.
   */
  private async fleet(force = false): Promise<FleetSnapshot> {
    const now = Date.now();
    if (!force && this.snapshotCache && now < this.snapshotCache.value.validUntil) {
      return this.snapshotCache.value;
    }
    if (this.snapshotInFlight) return this.snapshotInFlight;
    const epoch = this.snapshotEpoch;
    const load = (async () => {
      const [accounts, usage, models] = await Promise.all([
        this.adapter.accountRecords(),
        this.adapter.usageResults(),
        this.adapter.models(),
      ]);
      const settings = performanceSettings(this.options.performance);
      let observations: RoutingObservationsSnapshot;
      try {
        observations = this.options.observations?.(settings.windowMs) ?? {
          available: false, rows: [], note: "未接入近期调用观测，保留临期优先",
        };
      } catch {
        observations = { available: false, rows: [], note: "近期调用观测读取失败，保留临期优先" };
      }
      const at = Date.now();
      const configuredMaxAge = this.options.creditMaxAgeMs ?? DAY_MS;
      const maxAge = Number.isFinite(configuredMaxAge) && configuredMaxAge > 0 ? configuredMaxAge : DAY_MS;
      let validUntil = at + Math.max(0, Math.min(this.options.intervalMs, Math.floor(maxAge / 4)));
      const boundary = (time: number | null) => {
        if (time !== null && time > at) validUntil = Math.min(validUntil, time);
      };
      for (const row of usage) {
        const observedAt = num(row.lastSuccessAt ?? row.at);
        if (observedAt !== null && observedAt > 0) {
          boundary(observedAt > at ? observedAt : observedAt + maxAge + 1);
        }
        for (const pack of list(record(row.usage)?.credits)) {
          const expiry = num(pack.expireAt);
          boundary(expiry);
          if (expiry !== null) boundary(expiry - this.options.expiryDays * DAY_MS);
        }
      }
      for (const row of observations.rows) {
        if (row.lastUsedAt !== null) {
          boundary(row.lastUsedAt > at ? row.lastUsedAt : row.lastUsedAt + settings.windowMs + 1);
        }
      }
      const value: FleetSnapshot = { at, validUntil, accounts, usage, models, observations };
      // Only publish when no invalidate() happened during the load: after an
      // admin change a pre-change snapshot must not become the shared fact.
      if (epoch === this.snapshotEpoch) this.snapshotCache = { at: value.at, value };
      return value;
    })();
    this.snapshotInFlight = load;
    try {
      return await load;
    } finally {
      if (this.snapshotInFlight === load) this.snapshotInFlight = null;
    }
  }

  /**
   * Prepare a model before its first gateway call, not after traffic is logged.
   */
  async prepareModel(model: string): Promise<boolean> {
    const key = model.trim().toLowerCase();
    if (!this.options.enabled || !key || /image/i.test(key)) return false;
    const pending = this.preparing.get(key);
    if (pending) return pending;
    const prepare = (async () => {
      await this.tick(key);
      return this.readyExpiring.has(key);
    })();
    this.preparing.set(key, prepare);
    try {
      return await prepare;
    } finally {
      this.preparing.delete(key);
    }
  }

  private async tick(model?: string, forceRefresh = false): Promise<void> {
    while (this.inFlight) await this.inFlight;
    // Freshness window: a successful evaluation holds for `intervalMs` (the
    // facts it computed only change with the pool, which the shared snapshot
    // TTL already bounds); a failed one only holds a short negative window so
    // an immediate retry is not deduped away, yet recovery is not blocked.
    if (model) {
      const last = this.evaluatedAt.get(model) ?? 0;
      const window = this.prepareFailedAt.has(model)
        ? Math.max(1_000, this.options.intervalMs / 10)
        : this.options.intervalMs;
      const deadline = this.prepareFailedAt.has(model)
        ? last + window
        : Math.min(last + window, this.evaluatedUntil.get(model) ?? last + window);
      if (last && Date.now() < deadline) return;
    }
    const epoch = this.snapshotEpoch;
    this.running = true;
    const run = (async () => {
      try {
        if (model) {
          this.readyExpiring.delete(model);
          this.prepareFailedAt.delete(model);
        }
        await this.apply(model, forceRefresh, epoch);
        if (epoch !== this.snapshotEpoch) return;
        this.lastError = null;
        this.lastRunAt = Date.now();
      } catch (error) {
        if (epoch !== this.snapshotEpoch) return;
        // A failed evaluation is not a fact: only the per-model freshness mark
        // is written so an immediate retry is not deduped away, never the
        // readyExpiring verdict and never the cached pool reads.
        if (model) this.prepareFailedAt.add(model);
        // Bounded like evaluatedAt: an unreachable engine can fail unbounded
        // distinct models, and the negative window only needs the recent ones.
        while (this.prepareFailedAt.size > (this.options.maxModels ?? 500)) {
          const oldest = this.prepareFailedAt.values().next().value;
          if (oldest === undefined) break;
          this.prepareFailedAt.delete(oldest);
        }
        this.lastError = (error as Error).message;
        this.mode = "error";
        this.log("warn", `routing policy: ${this.lastError}`);
      } finally {
        if (model && epoch === this.snapshotEpoch) {
          this.evaluatedAt.set(model, Date.now());
          this.evaluatedUntil.set(model, this.snapshotCache?.value.validUntil ?? Date.now());
          while (this.evaluatedAt.size > (this.options.maxModels ?? 500)) {
            const oldest = this.evaluatedAt.keys().next().value;
            if (oldest === undefined) break;
            this.evaluatedAt.delete(oldest);
            this.evaluatedUntil.delete(oldest);
            this.prepareFailedAt.delete(oldest);
            this.readyExpiring.delete(oldest);
          }
        }
        this.running = false;
        this.inFlight = null;
      }
    })();
    this.inFlight = run;
    await run;
  }

  private async apply(targetModel: string | undefined, forceRefresh: boolean, epoch: number): Promise<void> {
    const fleet = await this.fleet(forceRefresh);
    if (epoch !== this.snapshotEpoch) return;
    // Cached reads must not freeze quota or observation age at load time.
    const now = Date.now();
    if (!targetModel) this.queueFailed = 0;
    const rawAccounts = fleet.accounts;
    const rawUsage = fleet.usage;
    const models = fleet.models;
    const settings = performanceSettings(this.options.performance);
    const observations = fleet.observations;
    this.performanceState = { ...settings, available: observations.available, note: observations.note };
    const observed = new Map<string, Map<string, RoutingObservation>>();
    if (observations.available) {
      for (const row of observations.rows) {
        const key = row.model.trim().toLowerCase();
        const byAccount = observed.get(key) ?? new Map<string, RoutingObservation>();
        byAccount.set(row.accountId, row);
        observed.set(key, byAccount);
      }
    }

    // Restrict the sweep to models the client actually calls. `trackedModels`
    // comes from live gateway traffic; when it is absent (fresh install) fall
    // back to sweeping everything, bounded by `maxModels`.
    const tracked = this.options.trackedModels?.() ?? [];
    const scope = tracked.length
      ? new Set([...tracked.map((id) => id.toLowerCase()), ...this.preferenceModels])
      : null;
    const maxModels = this.options.maxModels ?? 500;
    const scopedModels = scope
      ? models.filter((model) => scope.has(model.id.trim().toLowerCase()))
      : models;
    // Restore old manual profiles before spending the bounded sweep on new ones.
    const candidates = targetModel
      ? models.filter((model) => model.id.trim().toLowerCase() === targetModel).slice(0, 1)
      : [
          ...scopedModels.filter((model) => this.preferenceModels.has(model.id.trim().toLowerCase())),
          ...scopedModels.filter((model) => !this.preferenceModels.has(model.id.trim().toLowerCase())),
        ].slice(0, maxModels);
    if (!targetModel) this.scopeSize = candidates.length;

    const accounts: AccountRecord[] = rawAccounts
      .map((item) => ({
        id: str(item.id),
        provider: str(item.provider) || "agent2api",
        name: str(item.displayName) || str(item.name) || str(item.nickname) || str(item.id),
        enabled: bool(item.enabled, true),
      }))
      .filter((item) => item.id);

    const credits = new Map<string, CreditFacts>();
    const creditIssues = new Map<string, string>();
    const configuredMaxAge = this.options.creditMaxAgeMs ?? DAY_MS;
    const maxAgeMs = Number.isFinite(configuredMaxAge) && configuredMaxAge > 0 ? configuredMaxAge : DAY_MS;
    for (const row of rawUsage) {
      const id = str(row.id);
      if (!id) continue;
      const usage = record(row.usage);
      const at = num(row.lastSuccessAt ?? row.at);
      const issue = row.error || usage?.error ? "额度查询失败" : !usage ? "额度读数未知"
        : at === null || at <= 0 || at > now ? "额度快照时间未知或无效"
          : now - at > maxAgeMs ? "额度快照已陈旧" : null;
      if (issue || !usage) {
        creditIssues.set(id, `${issue ?? "额度读数未知"}，不认定耗尽、不授予临期优先`);
        credits.set(id, { soonestExpiry: null, remaining: null });
        continue;
      }
      creditIssues.delete(id);
      let soonestExpiry: number | null = null;
      let remaining: number | null = null;
      for (const pack of list(usage.credits)) {
        if (
          pack.snapshot === true || pack.record === true || pack.daily === true ||
          pack.rolling === true || pack.unlimited === true || num(pack.total) === -1
        ) continue;
        const remain = num(pack.remain);
        if (remain === null || remain < 0) continue;
        remaining = (remaining ?? 0) + remain;
        if (remain === 0) continue;
        const expiry = num(pack.expireAt);
        if (expiry && expiry > now && (soonestExpiry === null || expiry < soonestExpiry)) {
          soonestExpiry = expiry;
        }
      }
      const available = num(usage.available);
      if (remaining === null && available !== null) remaining = available;
      credits.set(id, { soonestExpiry, remaining });
      if (remaining === null) creditIssues.set(id, "额度数值未知，不认定耗尽、不授予临期优先");
    }
    this.creditWarnings = accounts.filter((account) => account.enabled)
      .filter((account) => creditIssues.has(account.id) || !credits.has(account.id))
      .map((account) => ({
        accountId: account.id, accountName: account.name,
        reason: creditIssues.get(account.id) ?? "暂无额度读数，不认定耗尽、不授予临期优先",
      }));

    const windowEnd = now + this.options.expiryDays * DAY_MS;
    const expiringIds = new Set<string>();
    const expiring: RoutingPolicyExpiringAccount[] = [];
    for (const account of accounts) {
      if (!account.enabled) continue;
      const facts = credits.get(account.id);
      const expiry = facts?.soonestExpiry;
      if (!expiry || expiry > windowEnd) continue;
      expiringIds.add(account.id);
      expiring.push({
        id: account.id,
        name: account.name,
        provider: account.provider,
        expiresAt: expiry,
      });
    }
    expiring.sort((left, right) => left.expiresAt - right.expiresAt);
    this.expiring = expiring;

    const expiryById = new Map(expiring.map((account) => [account.id, account.expiresAt]));

    const modelStates: RoutingPolicyModelState[] = [];
    let changed = 0;
    // A failure does not enter `applied`, so without a negative cache every
    // tick retries the same rejected models. The engine accepts only 500
    // per-model profiles, which means thousands of them fail on each sweep —
    // that flood used to write thousands of `events` rows per interval and
    // starve the SQLite write lock. Collect the causes and log one summary.
    const failures = new Map<string, string[]>();
    const skipped = new Set<string>();
    const queueErrors = new Map<string, string[]>();
    let attempted = 0;
    let queueOk = 0;
    let queueFailed = 0;
    let yielded = false;
    // Pre-filter synchronously (id validity + write-reject cooldown) so batch
    // scheduling is stable regardless of when a prepare arrives mid-sweep.
    const planned: Array<{ id: string; key: string }> = [];
    for (const model of candidates) {
      const id = model.id.trim();
      if (!id || /image/i.test(id)) continue;
      const key = id.toLowerCase();
      const retryAt = this.rejected.get(key);
      if (retryAt !== undefined && retryAt > now) {
        skipped.add(id);
        continue;
      }
      planned.push({ id, key });
    }
    // Background sweeps read queues in bounded parallel batches. Only queue
    // reads are batched; profile writes below stay strictly serial so the
    // engine's SQLite writer is never contended. Between batches a pending
    // first-request prepare wins: the current batch (at most `concurrency`
    // reads) still finishes, but no further batch starts until the request is
    // served.
    const concurrency = queueConcurrencyOf(this.options);
    for (let start = 0; start < planned.length; start += concurrency) {
      // A first request must wait for at most the current batch, not an entire
      // 500-model timer sweep. Resume the regular scope on the next interval.
      if (!targetModel && this.preparing.size > 0) {
        yielded = true;
        break;
      }
      const batch = planned.slice(start, start + concurrency);
      const queues = await Promise.all(
        batch.map(async (entry) => {
          try {
            return { ok: true as const, queue: await this.adapter.routingQueue(entry.id) };
          } catch (error) {
            return { ok: false as const, error: error as Error };
          }
        }),
      );
      if (epoch !== this.snapshotEpoch) return;
      for (let index = 0; index < batch.length; index += 1) {
        const { id, key } = batch[index]!;
        const result = queues[index]!;
        this.readyExpiring.delete(key);
        attempted += 1;
        if (!result.ok) {
          queueFailed += 1;
          const bucket = queueErrors.get(result.error.message) ?? [];
          bucket.push(id);
          queueErrors.set(result.error.message, bucket);
          continue;
        }
        queueOk += 1;
        const queue = result.queue;
        const entries = [...list(queue.ordered), ...list(queue.blocked)];
        const providers = [...new Set(entries.map((entry) => str(entry.provider)).filter(Boolean))];
        if (!providers.length) continue;
        const candidateProviders = new Map(entries.map((entry) => [str(entry.id), str(entry.provider)]));

        // Accounts the engine already refuses for this model cannot lead the
        // expiry tier. Manual preference below additionally requires ordered.
        const hardBlocked = new Set(
          list(queue.blocked)
            .filter((entry) =>
              ["limiter", "cooldown", "disabled", "concurrency", "no-credentials"].includes(str(entry.state)),
            )
            .map((entry) => str(entry.id))
            .filter(Boolean),
        );
        const carrierAccounts = accounts.filter(
          (account) => account.enabled && candidateProviders.get(account.id) === account.provider,
        );
        const assessments = carrierAccounts.map((account) =>
          assessAccount(account, observed.get(key)?.get(account.id), this.performanceState, now),
        );
        const degraded = new Set(assessments.filter((item) => item.state === "degraded").map((item) => item.accountId));
        // Expiry is the ranking objective, not speed. Unknown samples keep their
        // expiry priority; only measured failures of the safety floors defer it.
        const expiringCarriers = carrierAccounts
          .filter((account) => expiringIds.has(account.id) && !hardBlocked.has(account.id) && !degraded.has(account.id))
          .sort(
            (left, right) =>
              (expiryById.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
              (expiryById.get(right.id) ?? Number.MAX_SAFE_INTEGER),
          );
        const useExpiry = expiringCarriers.length > 0;
        const safeCarriers = carrierAccounts.filter((account) => !hardBlocked.has(account.id) && !degraded.has(account.id));
        // Keep degraded accounts as overflow; never empty the pool if every
        // account is below a floor. The engine still applies its own cooldowns.
        const useGuard = degraded.size > 0 && safeCarriers.length > 0;
        // Manual choice overrides automatic ranking, not engine eligibility.
        const orderedIds = new Set(list(queue.ordered).map((entry) => str(entry.id)));
        const blockedIds = new Set(list(queue.blocked).map((entry) => str(entry.id)));
        const preferred = carrierAccounts.find((account) =>
          account.id === this.preferredAccountId && orderedIds.has(account.id) && !blockedIds.has(account.id),
        );
        const promotedIds = new Set(expiringCarriers.map((account) => account.id));
        const automaticCarriers = useGuard
          ? [...expiringCarriers, ...safeCarriers.filter((account) => !promotedIds.has(account.id))]
          : expiringCarriers;
        const prioritizedCarriers = preferred
          ? [preferred, ...automaticCarriers.filter((account) => account.id !== preferred.id)]
          : automaticCarriers;
        // Only the expiry tier and the manual choice need a pinned order.
        // A degraded account used to force the whole model into `order`, which
        // makes the engine's head account take every request — the pool then
        // runs on one key while the rest idle. The safety floor is expressed
        // by excluding the degraded accounts from the rotation instead, so the
        // healthy accounts still share the load.
        const usePriority = Boolean(preferred) || useExpiry;
        const strategy: "order" | "rotate" = usePriority
          ? "order"
          : (this.options.spreadStrategy ?? "rotate");
        // A session pin must not jump the manual/expiry/safety tier.
        const sticky = usePriority ? "off" : (this.options.spreadSticky ?? "session");
        let profile: Record<string, unknown>;
        if (usePriority) {
          // The engine orders whole provider blocks, then accounts inside each.
          // Put the manual account first, then automatic expiry/safety ranking.
          // Omitted accounts retain their baseline order and remain as overflow.
          const priority = new Map(prioritizedCarriers.map((account, index) => [account.id, index]));
          const providerPriority = new Map<string, number>();
          for (const account of prioritizedCarriers) {
            const position = priority.get(account.id) ?? Number.MAX_SAFE_INTEGER;
            const previous = providerPriority.get(account.provider);
            if (previous === undefined || position < previous) providerPriority.set(account.provider, position);
          }
          const expiryProviders = [...providerPriority.entries()]
            .sort((left, right) => left[1] - right[1])
            .map(([provider]) => provider);
          const accountOrder: Record<string, string[]> = {};
          for (const provider of expiryProviders) {
            accountOrder[provider] = prioritizedCarriers
              .filter((account) => account.provider === provider)
              .sort((left, right) => (priority.get(left.id) ?? 0) - (priority.get(right.id) ?? 0))
              .map((account) => account.id);
          }
          profile = {
            providerScope: "all",
            // Account order is populated with the expiry-first eligible tier;
            // healthy normal accounts then precede degraded overflow.
            providers: [...expiryProviders, ...providers.filter((provider) => !expiryProviders.includes(provider))],
            disabledProviders: [],
            accountOrder,
            // Omitted accounts follow their provider's ordered accounts; they
            // must not be excluded, or overflow would disappear altogether.
            excludedAccounts: [],
            strategy,
            sticky,
          };
        } else {
          // Spread mode: the engine rotates over every account that can serve
          // the model. Accounts measured below a safety floor are taken out of
          // that rotation — the engine honours `excludedAccounts` as a hard
          // filter, so they stop receiving traffic instead of merely ranking
          // lower. If every account is degraded the pool is left untouched:
          // an empty rotation would be worse than a slow one.
          const excluded = useGuard
            ? carrierAccounts
                .filter((account) => degraded.has(account.id) && !hardBlocked.has(account.id))
                .map((account) => account.id)
            : [];
          profile = {
            providerScope: "all",
            providers: [],
            disabledProviders: [],
            accountOrder: {},
            excludedAccounts: excluded,
            strategy,
            sticky,
          };
        }
        const signature = JSON.stringify(profile);
        const excludedAccounts = Array.isArray(profile.excludedAccounts)
          ? profile.excludedAccounts.filter((entry): entry is string => typeof entry === "string")
          : [];
        const state: RoutingPolicyModelState = {
          model: id,
          strategy,
          preferredAccountId: preferred?.id ?? null,
          providers,
          excluded: excludedAccounts.length,
          expiring: expiringCarriers.length,
          guarded: degraded.size,
          unverified: assessments.filter((item) => item.state === "unverified").length,
          assessments,
        };
        if (preferred) this.preferenceModels.add(key);
        if (this.applied.get(key) !== signature) {
          try {
            // Writes stay serial even though queue reads are batched: the
            // engine's own writer would otherwise contend with itself.
            await this.adapter.saveRoutingProfile(key, profile);
            // An in-flight write may land after invalidate(). Remember what
            // landed so the next evaluation can correct it, not skip it.
            this.applied.set(key, signature);
            if (epoch !== this.snapshotEpoch) return;
            this.rejected.delete(key);
            changed += 1;
          } catch (error) {
            if (epoch !== this.snapshotEpoch) return;
            const message = (error as Error).message;
            // Back off for a while instead of retrying on every tick.
            this.rejected.set(key, now + REJECT_RETRY_MS);
            const bucket = failures.get(message) ?? [];
            bucket.push(id);
            failures.set(message, bucket);
            continue;
          }
        }
        if (!preferred) this.preferenceModels.delete(key);
        this.evaluatedAt.set(key, now);
        this.evaluatedUntil.set(key, fleet.validUntil);
        if (preferred || useExpiry) this.readyExpiring.add(key);
        modelStates.push(state);
      }
    }

    if (!targetModel) this.queueFailed = queueFailed;
    if (targetModel && modelStates.length === 0) this.readyExpiring.delete(targetModel);
    // A sweep where every queue read failed is not a healthy run. Surface it
    // as an error (retried in 10s) instead of reporting an empty success.
    if (attempted > 0 && queueOk === 0) {
      const first = [...queueErrors].map(([message, ids]) => `${message}（例如 ${ids[0]}）`)[0] ?? "unknown";
      throw new Error(`路由候选队列全部读取失败（${queueFailed}/${attempted}）: ${first}`);
    }
    const refreshed = new Set(modelStates.map((state) => state.model.toLowerCase()));
    if (targetModel) refreshed.add(targetModel);
    this.models = targetModel || yielded
      ? [...this.models.filter((state) => !refreshed.has(state.model.toLowerCase())), ...modelStates]
      : modelStates;
    this.updatedAt = now;
    this.mode = this.models.some((state) => state.preferredAccountId === this.preferredAccountId && state.preferredAccountId)
      ? "manual"
      : this.models.some((state) => state.strategy === "order" && state.expiring > 0)
        ? "expiry"
        : "spread";
    if (failures.size) {
      const total = [...failures.values()].reduce((sum, ids) => sum + ids.length, 0);
      const detail = [...failures]
        .map(([message, ids]) => `${ids.length} 个（${message}，例如 ${ids.slice(0, 2).join("、")}）`)
        .join("；");
      this.log("warn", `routing policy: ${total} 个模型下发失败，已暂缓重试 ${REJECT_RETRY_MS / 60_000} 分钟 · ${detail}`);
    }
    if (queueFailed) {
      const detail = [...queueErrors]
        .map(([message, ids]) => `${ids.length} 个（${message}，例如 ${ids.slice(0, 2).join("、")}）`)
        .join("；");
      this.log(
        "warn",
        `routing policy: ${queueFailed}/${attempted} 个模型候选队列读取失败，下轮重试、本轮保留旧配置 · ${detail}`,
      );
    }
    if (skipped.size) {
      this.log("info", `routing policy: 跳过 ${skipped.size} 个上次下发失败的模型（冷却中）`);
    }
    if (changed) {
      const spreadStrategy = this.options.spreadStrategy ?? "rotate";
      const manualModels = modelStates.filter((state) => state.preferredAccountId).length;
      const expiryModels = modelStates.filter((state) => state.expiring > 0).length;
      const summary = manualModels
        ? `人工优先：账号 ${this.preferredAccountId} 在 ${manualModels} 个模型中排首位，其余账号保留作溢出`
        : expiryModels
          ? `临期软优先：${expiring.length} 个账号（${this.options.expiryDays} 天内到期）排在候选前列，其余 ${accounts.filter((account) => account.enabled && !expiringIds.has(account.id)).length} 个非临期账号保留作溢出`
          : spreadStrategy === "rotate"
            ? `分摊：${modelStates.length} 个模型改为轮询（${accounts.filter((a) => a.enabled).length} 个账号参与）`
            : `顺序：${modelStates.length} 个模型按优先级固定选路，被限流/耗尽时自动顺延（${accounts.filter((a) => a.enabled).length} 个账号参与）`;
      this.log("info", `routing policy 已更新 ${changed} 个模型 · ${summary}`);
    }
  }
}
