import type { Agent2ApiAdapter } from "@coding-hub/engines";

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
}

export type RoutingPolicyMode = "expiry" | "spread" | "idle" | "error";

export interface RoutingPolicyModelState {
  model: string;
  strategy: "order" | "rotate";
  /** Providers that can serve this model (from the engine queue). */
  providers: string[];
  /** Accounts excluded because they are not expiring soon (expiry mode only). */
  excluded: number;
  /** Accounts inside the expiry window that this model can use. */
  expiring: number;
}

export interface RoutingPolicyExpiringAccount {
  id: string;
  name: string;
  provider: string;
  expiresAt: number;
}

export interface RoutingPolicySnapshot {
  enabled: boolean;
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
/** How long a model whose profile write was rejected stays out of the sweep. */
const REJECT_RETRY_MS = 30 * 60 * 1000;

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

/**
 * Per-service routing policy for the Agent2API pool.
 *
 * Two modes, recomputed on an interval:
 *
 * - `expiry` — at least one account of a model's carriers holds credits that
 *   expire inside the window. Only those accounts stay eligible (ordered by
 *   soonest expiry), everything else is excluded for that model, so the
 *   expiring balance is burned before it lapses.
 * - `spread` — nobody expires soon. Nothing is excluded; the strategy comes
 *   from `spreadStrategy` (default `rotate`, so requests are shared across
 *   every eligible account) and sessions are pinned per `spreadSticky`
 *   (default `session`) to keep prompt-prefix caching effective while doing
 *   so. Set `order` + `off` to go back to "head account until it breaks".
 *
 * The engine has no native two-tier mode, so the tiers are expressed as
 * per-model routing profiles (`excludedAccounts` + `strategy`). Profiles are
 * only written when the computed shape changes, and a failed write (for
 * example a model occupied by a custom routing group) is logged, never fatal.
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
  private models: RoutingPolicyModelState[] = [];
  private applied = new Map<string, string>();
  /** Model id → epoch ms before which a failed profile write is not retried. */
  private rejected = new Map<string, number>();
  /** How many models the last sweep actually considered. */
  private scopeSize = 0;

  constructor(
    private readonly adapter: Agent2ApiAdapter,
    private readonly log: Log,
    readonly options: RoutingPolicyOptions,
  ) {}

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
      expiryDays: this.options.expiryDays,
      intervalMs: this.options.intervalMs,
      mode: this.mode,
      running: this.running,
      lastRunAt: this.lastRunAt,
      lastError: this.lastError,
      updatedAt: this.updatedAt,
      expiring: this.expiring,
      models: this.models,
    };
  }

  /** Force one evaluation (the admin API and tests call this directly). */
  async runNow(): Promise<RoutingPolicySnapshot> {
    await this.tick();
    return this.snapshot();
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.apply();
      this.lastError = null;
      this.lastRunAt = Date.now();
    } catch (error) {
      this.lastError = (error as Error).message;
      this.mode = "error";
      this.log("warn", `routing policy: ${this.lastError}`);
    } finally {
      this.running = false;
    }
  }

  private async apply(): Promise<void> {
    const now = Date.now();
    const [rawAccounts, rawUsage, models] = await Promise.all([
      this.adapter.accountRecords(),
      this.adapter.usageResults(),
      this.adapter.models(),
    ]);

    // Restrict the sweep to models the client actually calls. `trackedModels`
    // comes from live gateway traffic; when it is absent (fresh install) fall
    // back to sweeping everything, bounded by `maxModels`.
    const tracked = this.options.trackedModels?.() ?? [];
    const scope = tracked.length
      ? new Set(tracked.map((id) => id.toLowerCase()))
      : null;
    const maxModels = this.options.maxModels ?? 500;
    const candidates = scope
      ? models.filter((model) => scope.has(model.id.trim().toLowerCase()))
      : models.slice(0, maxModels);
    this.scopeSize = candidates.length;

    const accounts: AccountRecord[] = rawAccounts
      .map((item) => ({
        id: str(item.id),
        provider: str(item.provider) || "agent2api",
        name: str(item.displayName) || str(item.name) || str(item.nickname) || str(item.id),
        enabled: bool(item.enabled, true),
      }))
      .filter((item) => item.id);

    const credits = new Map<string, CreditFacts>();
    for (const row of rawUsage) {
      const id = str(row.id);
      if (!id) continue;
      const usage = record(row.usage);
      if (!usage) {
        credits.set(id, { soonestExpiry: null, remaining: null });
        continue;
      }
      let soonestExpiry: number | null = null;
      let remaining: number | null = null;
      for (const pack of list(usage.credits)) {
        const remain = num(pack.remain);
        if (remain === null || remain <= 0) continue;
        remaining = (remaining ?? 0) + remain;
        const expiry = num(pack.expireAt);
        if (expiry && expiry > now && (soonestExpiry === null || expiry < soonestExpiry)) {
          soonestExpiry = expiry;
        }
      }
      const available = num(usage.available);
      if (remaining === null && available !== null) remaining = available;
      credits.set(id, { soonestExpiry, remaining });
    }

    const windowEnd = now + this.options.expiryDays * DAY_MS;
    const expiringIds = new Set<string>();
    const expiring: RoutingPolicyExpiringAccount[] = [];
    for (const account of accounts) {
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

    const modelStates: RoutingPolicyModelState[] = [];
    let changed = 0;
    // A failure does not enter `applied`, so without a negative cache every
    // tick retries the same rejected models. The engine accepts only 500
    // per-model profiles, which means thousands of them fail on each sweep —
    // that flood used to write thousands of `events` rows per interval and
    // starve the SQLite write lock. Collect the causes and log one summary.
    const failures = new Map<string, string[]>();
    const skipped = new Set<string>();
    for (const model of candidates) {
      const id = model.id.trim();
      if (!id || /image/i.test(id)) continue;
      const retryAt = this.rejected.get(id);
      if (retryAt !== undefined && retryAt > now) {
        skipped.add(id);
        continue;
      }
      let queue: Record<string, unknown>;
      try {
        queue = await this.adapter.routingQueue(id);
      } catch {
        continue;
      }
      const entries = [...list(queue.ordered), ...list(queue.blocked)];
      const providers = [...new Set(entries.map((entry) => str(entry.provider)).filter(Boolean))];
      if (!providers.length) continue;

      // Accounts the engine already refuses for this model (balance limiter,
      // rate-limit cooldown, disabled, missing credentials) cannot act as the
      // "expiry tier" head. If the only expiring account is blocked, fall back
      // to spread mode instead of leaving the model without candidates.
      const hardBlocked = new Set(
        list(queue.blocked)
          .filter((entry) => ["limiter", "cooldown", "disabled", "no-credentials"].includes(str(entry.state)))
          .map((entry) => str(entry.id))
          .filter(Boolean),
      );
      const carrierAccounts = accounts.filter(
        (account) => account.enabled && providers.includes(account.provider),
      );
      const expiringCarriers = carrierAccounts.filter(
        (account) => expiringIds.has(account.id) && !hardBlocked.has(account.id),
      );
      const useExpiry = expiringCarriers.length > 0;
      const excluded = useExpiry
        ? carrierAccounts.filter((account) => !expiringIds.has(account.id)).map((account) => account.id)
        : [];
      const strategy = useExpiry ? "order" : (this.options.spreadStrategy ?? "rotate");
      const sticky = this.options.spreadSticky ?? "session";
      const profile = {
        providerScope: "all",
        providers: [],
        disabledProviders: [],
        accountOrder: {},
        excludedAccounts: excluded,
        strategy,
        sticky,
      };
      const signature = JSON.stringify(profile);
      const key = id.toLowerCase();
      const state: RoutingPolicyModelState = {
        model: id,
        strategy,
        providers,
        excluded: excluded.length,
        expiring: expiringCarriers.length,
      };
      modelStates.push(state);
      if (this.applied.get(key) === signature) continue;
      try {
        await this.adapter.saveRoutingProfile(key, profile);
        this.applied.set(key, signature);
        this.rejected.delete(id);
        changed += 1;
      } catch (error) {
        const message = (error as Error).message;
        // Back off for a while instead of retrying on every tick.
        this.rejected.set(id, now + REJECT_RETRY_MS);
        const bucket = failures.get(message) ?? [];
        bucket.push(id);
        failures.set(message, bucket);
      }
    }

    this.models = modelStates;
    this.updatedAt = now;
    this.mode = expiring.length ? "expiry" : "spread";
    if (failures.size) {
      const total = [...failures.values()].reduce((sum, ids) => sum + ids.length, 0);
      const detail = [...failures]
        .map(([message, ids]) => `${ids.length} 个（${message}，例如 ${ids.slice(0, 2).join("、")}）`)
        .join("；");
      this.log("warn", `routing policy: ${total} 个模型下发失败，已暂缓重试 ${REJECT_RETRY_MS / 60_000} 分钟 · ${detail}`);
    }
    if (skipped.size) {
      this.log("info", `routing policy: 跳过 ${skipped.size} 个上次下发失败的模型（冷却中）`);
    }
    if (changed) {
      const spreadStrategy = this.options.spreadStrategy ?? "order";
      const summary = expiring.length
        ? `到期优先：${expiring.length} 个账号（${this.options.expiryDays} 天内到期）先烧，其余转${spreadStrategy === "rotate" ? "分摊" : "顺序"}只在它被限流/耗尽时回落`
        : spreadStrategy === "rotate"
          ? `分摊：${modelStates.length} 个模型改为轮询（${accounts.filter((a) => a.enabled).length} 个账号参与）`
          : `顺序：${modelStates.length} 个模型按优先级固定选路，被限流/耗尽时自动顺延（${accounts.filter((a) => a.enabled).length} 个账号参与）`;
      this.log("info", `routing policy 已更新 ${changed} 个模型 · ${summary}`);
    }
  }
}
