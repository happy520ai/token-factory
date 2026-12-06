import type {
  Agent2ApiModelMapping,
  Agent2ApiPlugin,
  Agent2ApiPluginOperation,
  Agent2ApiProviderOption,
  EngineAccountSummary,
  EngineAdapter,
  EngineHealth,
  EngineModel,
  EngineModelUsage,
  EngineModelUsageReport,
  EngineQuota,
  EngineQuotaWindow,
  EngineUsageSummary,
  UsageChangeItem,
  UsageWindow,
} from "./types.js";
import { normaliseModalities, normaliseReasoningLevels, num, toEpoch } from "./types.js";
import { DatabaseSync } from "node:sqlite";

interface AccountItem {
  id?: string;
  accountId?: string;
  uid?: string;
  provider?: string;
  name?: string;
  nickname?: string;
  enabled?: boolean;
  priority?: number;
  expiresAt?: string | number;
  plan?: string;
  edition?: string;
  rateLimits?: unknown;
}

/** Traffic actually served by one account, read from the engine's request log. */
export interface AccountUsageRow {
  id: string;
  name: string;
  provider: string;
  requests: number;
  errors: number;
  /** 401/402/403：凭证、余额、权限——账号本身不可用的信号。 */
  credentialErrors: number;
  /** 429/502/503：容量与限流——上游挤兑，不是账号坏。 */
  capacityErrors: number;
  /** Epoch ms of the newest request, or null when the account never answered. */
  lastUsedAt: number | null;
}

/**
 * Agent2API headless sidecar.
 *
 * Reads use the same endpoints as the native panel; writes deliberately call
 * Agent2API's own HTTP API instead of touching its SQLite database. This keeps
 * the engine as the only writer and avoids coupling the control plane to its
 * AGPL implementation.
 */
/**
 * One member of a routing group: a provider model plus the exact accounts
 * allowed to serve it. `accounts` is the whitelist the engine enforces when
 * it projects the group onto live accounts.
 */
export interface Agent2ApiRoutingMember {
  id: string;
  provider: string;
  model: string;
  included: boolean;
  accounts: string[];
}

/**
 * A routing group is an independent public model name: the engine rewrites
 * requests for `model` to the members' provider models and only ever uses the
 * accounts each member lists. It does not borrow a model mapping, so a group
 * never rewrites an existing profile.
 */
export interface Agent2ApiRoutingGroup {
  id: string;
  name: string;
  model: string;
  description: string;
  strategy: string;
  sticky: string;
  members: Agent2ApiRoutingMember[];
}

/** One entry of the provider-level model catalog the engine offers for groups. */
export interface Agent2ApiRoutingCatalogEntry {
  provider: string;
  providerLabel?: string;
  model: string;
  name?: string;
  accountCount?: number;
  capabilities?: Record<string, boolean>;
}

/**
 * The engine's routing-group workspace: the saved groups (each with the
 * optimistic-lock revision it was saved under), the revision a *new* group
 * must be written with, and the provider-level model catalog a group member
 * can point at.
 */
export interface Agent2ApiRoutingGroupsSnapshot {
  groups: Array<{ group: Agent2ApiRoutingGroup; revision: string }>;
  newRevision: string;
  catalog: Agent2ApiRoutingCatalogEntry[];
}

/**
 * An engine error that keeps the HTTP status. The routing-group API answers
 * 409 when the optimistic lock rejects a write, and that difference decides
 * between "retry after a refresh" and "the request itself was wrong".
 */
export class Agent2ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "Agent2ApiError";
  }
}

/** How long a cached routing-group workspace answers reads before it is refreshed in the background. */
const ROUTING_GROUPS_TTL_MS = 5 * 60_000;
/** The engine rebuilds the whole provider×model catalog per routing-group call (56 s measured at 427 accounts). */
const ROUTING_GROUPS_CALL_MS = 150_000;

export interface RoutingGroupsReadOptions {
  /** Longest wait when no snapshot is cached yet; `0` answers from cache only. Defaults to 150 s. */
  waitMs?: number;
  /** Skip the cache and wait for a new engine read (a writer re-reading after a 409). */
  fresh?: boolean;
}

export class Agent2ApiAdapter implements EngineAdapter {
  readonly id = "agent2api" as const;
  readonly label = "Agent2API";

  constructor(
    readonly gatewayBase: string,
    private readonly apiKey: string,
    /**
     * Path to the engine's SQLite file. Only ever opened `readOnly`; see
     * `modelUsage` for why the split needs it at all.
     */
    private readonly dbPath?: string,
  ) {}

  private groupsCache: { at: number; value: Agent2ApiRoutingGroupsSnapshot } | null = null;
  private groupsInFlight: Promise<Agent2ApiRoutingGroupsSnapshot> | null = null;
  /** Bumped by every write so a read that started earlier cannot replace the post-write snapshot. */
  private groupsGeneration = 0;

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}`, "x-api-key": this.apiKey };
  }

  private async call<T>(path: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<T> {
    const headers = new Headers(this.headers());
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(`${this.gatewayBase}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok) {
      throw new Error(engineErrorMessage(payload, response.status, text));
    }
    if (payload && typeof payload === "object" && (payload as { success?: unknown }).success === false) {
      throw new Error(engineErrorMessage(payload, response.status, text));
    }
    // Management endpoints use {success:true,data:...}; OpenAI-compatible
    // endpoints also have a `data` field but no `success`, so only unwrap the
    // explicit envelope.
    if (
      payload &&
      typeof payload === "object" &&
      (payload as { success?: unknown }).success === true &&
      "data" in payload
    ) {
      return (payload as { data: T }).data;
    }
    return payload as T;
  }

  async health(): Promise<EngineHealth> {
    try {
      // 2026-11-27: /health answers in ~25 ms idle but queues behind the slow
      // accounts/usage endpoints when the engine is busy; 3 s mislabelled it.
      const response = await fetch(`${this.gatewayBase}/health`, { signal: AbortSignal.timeout(15_000) });
      return { ok: response.ok, detail: response.ok ? "agent2api" : `HTTP ${response.status}` };
    } catch {
      return { ok: false };
    }
  }

  async models(): Promise<EngineModel[]> {
    try {
      const data = await this.call<{ data?: Array<Record<string, unknown>> }>("/v1/models", {}, 10_000);
      return (data.data ?? [])
        .map((item) => {
          const reasoningLevels = normaliseReasoningLevels(item.reasoning_efforts, item.reasoning_levels);
          // `output_modalities` is only present when the engine knows the model
          // produces media; image models without it still declare `kind:"image"`.
          const inputModalities = normaliseModalities(item.input_modalities);
          const outputModalities = normaliseModalities(item.output_modalities);
          const imageGeneration = item.supports_image_generation === true;
          return {
            id: String(item.id ?? ""),
            name: item.display_name ? String(item.display_name) : undefined,
            ownedBy: item.owned_by ? String(item.owned_by) : undefined,
            supportsReasoning:
              item.supports_reasoning === true || (reasoningLevels?.length ?? 0) > 0,
            reasoningLevels,
            reasoningSource: item.reasoning_source ? String(item.reasoning_source) : undefined,
            // The engine names the model class itself; trust it over inference.
            kind: item.kind ? String(item.kind) : imageGeneration ? "image" : "chat",
            inputModalities,
            outputModalities: outputModalities ?? (imageGeneration ? ["image"] : undefined),
            supportsImageGeneration: imageGeneration,
            supportsImageEditing: item.supports_image_editing === true,
          };
        })
        .filter((item) => item.id);
    } catch {
      return [];
    }
  }

  /**
   * 让引擎重新拉取各家上游的模型目录（WorkBuddy、Trae、ModelScope…）。
   *
   * 对应引擎的 `POST /api/models/refresh`：插件用已登录账号实拉上游清单，
   * 新模型随后就会出现在 `/v1/models` 里。耗时与 provider 数量成正比
   * （实测 32 家约 17 秒），所以超时给足。
   *
   * 两个可选参数对应引擎的同名 body 字段（`server/api/models.rs`）：
   * `providers` 收窄到名单内的家（名单外不打网络也不进结果），
   * `accounts` 点名每家「用哪个账号去打目录接口」——被点名的账号必须已启用，
   * 取不到时该家如实报失败，不回落队首。
   */
  async refreshModels(options: {
    providers?: string[];
    accounts?: Record<string, string>;
  } = {}): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = {};
    if (options.providers?.length) body.providers = options.providers;
    if (options.accounts && Object.keys(options.accounts).length) body.accounts = options.accounts;
    return this.call<Record<string, unknown>>(
      "/api/models/refresh",
      { method: "POST", body: JSON.stringify(body) },
      120_000,
    );
  }

  async accounts(): Promise<EngineAccountSummary[]> {
    const data = await this.call<Record<string, unknown>>("/api/accounts");
    const rows = extractList(data);
    return rows.map((item) => {
      const id = String(item.id ?? item.accountId ?? "account");
      return {
        engineId: id,
        provider: String(item.provider ?? "unknown"),
        name: String(item.nickname ?? item.name ?? item.uid ?? id),
        enabled: item.enabled !== false,
        payload: {
          priority: item.priority,
          plan: item.plan,
          edition: item.edition,
          expiresAt: item.expiresAt,
          rateLimits: item.rateLimits,
        },
      };
    });
  }

  async usage(): Promise<EngineUsageSummary | null> {
    try {
      const data = await this.call<Record<string, unknown>>("/api/stats/summary?range=7");
      const overview = (data.overview ?? {}) as Record<string, unknown>;
      const dailyRaw = (data.dailyTrend ?? []) as Array<Record<string, unknown>>;
      const daily = dailyRaw.map((row) => ({
        date: String(row.date ?? "").slice(0, 10),
        engine: "agent2api" as const,
        requests: num(row.requests),
        successes: num(row.successful ?? row.successes ?? row.requests),
        tokens: num(row.tokens ?? row.totalTokens),
        cacheHitTokens: num(row.cacheHitTokens ?? 0),
      }));
      return {
        requests: num(overview.requests),
        successes: num(overview.successful ?? overview.requests),
        tokens: num(overview.tokens ?? overview.totalTokens),
        cacheHitTokens: num(overview.cacheHitTokens ?? 0),
        daily: daily.filter((row) => row.date),
        raw: data,
      };
    } catch {
      return null;
    }
  }

  /**
   * Per-model accounting for one window.
   *
   * `/api/stats/summary` only reports `totalTokens` per model, which cannot
   * show how much of a bill was cached input. Splitting it through
   * `/api/stats/requests` is not an option: one page is 500 rows / 2.6 MB and
   * takes ~8 s, so a 7-day window needs ~17 requests and over two minutes.
   * Reading the engine's own `requests` table `readOnly` gives the same numbers
   * in ~25 ms and never writes, so the engine stays the only writer.
   *
   * When the database is unreachable (remote engine, file moved, lock), the
   * report degrades to summary totals and says so in `note` instead of failing
   * the whole page.
   */
  async modelUsage(window: UsageWindow): Promise<EngineModelUsageReport | null> {
    const days = Math.max(1, Math.round(window.days));
    // The engine rejects anything outside its own enum, and `today` is the only
    // way to ask for a single day.
    const range = days <= 1 ? "today" : days <= 7 ? "7" : days <= 30 ? "30" : "all";
    let summary: Record<string, unknown>;
    try {
      summary = await this.call<Record<string, unknown>>(`/api/stats/summary?range=${range}`, {}, 30_000);
    } catch {
      return null;
    }

    const daily = asRows(summary.dailyTrend).map((row) => {
      const requests = num(row.requests);
      return {
        date: String(row.date ?? "").slice(0, 10),
        engine: "agent2api" as const,
        requests,
        successes: requests,
        tokens: num(row.tokens),
        cacheHitTokens: 0,
      };
    });

    const fromDb = this.readModelUsageFromDb(days);
    if (fromDb) {
      // Cache hits come from the same rows as the totals, so the day table can
      // carry them too; the HTTP summary does not expose that split.
      const cacheByDay = this.readCacheByDay(days);
      for (const row of daily) row.cacheHitTokens = cacheByDay.get(row.date) ?? 0;
      return { models: fromDb, daily: daily.filter((row) => row.date) };
    }

    // Fallback: totals only. `inputTokens` carries the whole prompt because the
    // split is unknown, and `cacheReadTokens` stays 0 rather than guessing.
    const models = asRows(summary.models).map((row) => {
      const totalTokens = num(row.totalTokens);
      return {
        model: String(row.model ?? row.label ?? ""),
        calls: num(row.requests),
        errors: 0,
        inputTokens: totalTokens,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens,
      } satisfies EngineModelUsage;
    });
    return {
      models: models.filter((row) => row.model),
      daily: daily.filter((row) => row.date),
      note: "读不到 Agent2API 的数据库，只有总 token 数，输入/输出/缓存拆分缺失",
    };
  }

  /** Split totals straight out of the engine's request log (readOnly). */
  private readModelUsageFromDb(days: number): EngineModelUsage[] | null {
    if (!this.dbPath) return null;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      const since = Date.now() - days * 24 * 60 * 60 * 1000;
      // `is_test` rows are the engine's own connectivity probes; they inflate
      // call counts without being real traffic.
      const rows = db
        .prepare(
          "SELECT model, COUNT(*) AS calls, " +
            "SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors, " +
            "SUM(prompt_tokens) AS prompt, SUM(completion_tokens) AS completion, " +
            "SUM(cache_read_tokens) AS cache, SUM(total_tokens) AS total " +
            "FROM requests WHERE ts >= ? AND is_test = 0 GROUP BY model ORDER BY total DESC",
        )
        .all(since) as Array<Record<string, unknown>>;
      return rows
        .map((row) => {
          const prompt = num(row.prompt);
          const cache = num(row.cache);
          const completion = num(row.completion);
          return {
            model: String(row.model ?? ""),
            calls: num(row.calls),
            errors: num(row.errors),
            // Agent2API counts cache hits *inside* prompt_tokens; subtracting
            // keeps `input + cache + output = total` true and cacheRate sane.
            inputTokens: Math.max(0, prompt - cache),
            cacheReadTokens: cache,
            outputTokens: completion,
            totalTokens: num(row.total) || prompt + completion,
          } satisfies EngineModelUsage;
        })
        .filter((row) => row.model);
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // Closing a read-only handle cannot fail in a way that matters here.
      }
    }
  }

  private readCacheByDay(days: number): Map<string, number> {
    const out = new Map<string, number>();
    if (!this.dbPath) return out;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      const since = Date.now() - days * 24 * 60 * 60 * 1000;
      // Local time, because the engine buckets its own reports by local day.
      const rows = db
        .prepare(
          "SELECT date(ts / 1000, 'unixepoch', 'localtime') AS day, SUM(cache_read_tokens) AS cache " +
            "FROM requests WHERE ts >= ? AND is_test = 0 GROUP BY day",
        )
        .all(since) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const day = String(row.day ?? "");
        if (day) out.set(day, num(row.cache));
      }
    } catch {
      // Same degradation as the model split: no cache column, everything else
      // still renders.
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
    return out;
  }

  async quotas(): Promise<EngineQuota[]> {
    // 2026-11-27 measured: snapshot 11.0 s, accounts 8.1 s with 129 accounts.
    // The old 15 s budget aborted both whenever upstreams lagged, and an
    // aborted request kept computing inside the engine (CPU pile-up). Leave
    // generous headroom so a slow-but-alive engine still answers.
    const [snapshot, accountData] = await Promise.all([
      this.call<Record<string, unknown>>("/api/accounts/usage/snapshot", {}, 60_000),
      this.call<Record<string, unknown>>("/api/accounts", {}, 30_000).catch(() => ({})),
    ]);
    const providers = new Map<string, string>();
    for (const account of extractList(accountData)) {
      if (account.id) providers.set(String(account.id), String(account.provider ?? "agent2api"));
    }
    const results = Array.isArray(snapshot.results) ? snapshot.results : [];
    return results
      .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
      .map((row) => {
        const id = String(row.id ?? "account");
        const usage = row.usage && typeof row.usage === "object" && !Array.isArray(row.usage)
          ? (row.usage as Record<string, unknown>)
          : null;
        const error = row.error ? String(row.error) : usage?.error ? String(usage.error) : undefined;
        return {
          engineId: id,
          provider: providers.get(id) ?? "agent2api",
          name: String(row.name ?? id),
          kind: "account",
          error,
          windows: usage && !error ? summarizeUsage(usage) : [],
          // Row-level conclusion time; 0 (never queried) normalizes to null.
          updatedAt: toEpoch(row.at),
        };
      });
  }

  // ── routing (per-model profiles; used by the expiry-first policy) ────

  /** Raw account records (public shape), including limiter/priority fields. */
  async accountRecords(): Promise<Record<string, unknown>[]> {
    // 2026-11-27: 8.1 s measured at 129 accounts; 15 s aborted under load.
    const data = await this.call<Record<string, unknown>>("/api/accounts", {}, 30_000);
    return extractList(data) as unknown as Record<string, unknown>[];
  }

  /** Raw usage snapshot rows (per-account credit packs with `expireAt`). */
  async usageResults(): Promise<Record<string, unknown>[]> {
    // 2026-11-27: 11.0 s measured at 129 accounts; 20 s aborted under load.
    const data = await this.call<Record<string, unknown>>("/api/accounts/usage/snapshot", {}, 60_000);
    const results = Array.isArray(data.results) ? data.results : [];
    return results.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  /**
   * Per-account traffic statistics from the engine's own request log.
   *
   * The HTTP API exposes credits but not "who answered how many requests and
   * when" — that lives in the `requests` table. Read it `readOnly`, same as
   * `modelUsage`, and key by `account_id` so the mesh can flag idle accounts
   * (balance left but no traffic) and failure streaks (401/429/5xx).
   */
  async accountUsage(days: number): Promise<AccountUsageRow[]> {
    if (!this.dbPath) return [];
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      const since = Date.now() - Math.max(1, days) * 24 * 60 * 60 * 1000;
      // `is_test` rows are the engine's own probes; counting them would make an
      // untouched account look alive. Errors are split by kind because a 429/503
      // flood is upstream capacity, while 401/402/403 means the account itself
      // is dead — treating them alike flagged healthy accounts for disabling.
      const rows = db
        .prepare(
          "SELECT account_id AS id, MAX(account_name) AS name, MAX(provider) AS provider, " +
            "COUNT(*) AS requests, SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors, " +
            "SUM(CASE WHEN status IN (401, 402, 403) THEN 1 ELSE 0 END) AS cred, " +
            "SUM(CASE WHEN status IN (429, 502, 503) THEN 1 ELSE 0 END) AS cap, " +
            "MAX(ts) AS last_ts FROM requests " +
            "WHERE ts >= ? AND is_test = 0 AND account_id IS NOT NULL AND account_id != '' " +
            "GROUP BY account_id",
        )
        .all(since) as Array<Record<string, unknown>>;
      return rows
        .map((row) => ({
          id: String(row.id ?? ""),
          name: String(row.name ?? ""),
          provider: String(row.provider ?? ""),
          requests: num(row.requests),
          errors: num(row.errors),
          credentialErrors: num(row.cred),
          capacityErrors: num(row.cap),
          lastUsedAt: num(row.last_ts) || null,
        }))
        .filter((row) => row.id);
    } catch {
      return [];
    } finally {
      try {
        db?.close();
      } catch {
        // Closing a read-only handle cannot fail in a way that matters here.
      }
    }
  }

  /** The engine's own candidate queue for a model (same ordering as forwarding). */
  async routingQueue(model: string): Promise<Record<string, unknown>> {
    // The queue evaluates every account that offers the model: ~150 ms for a
    // handful of accounts, 10-17 s measured for a 280-account pool (2026-12-05).
    return this.call<Record<string, unknown>>(
      `/api/routing/queue?model=${encodeURIComponent(model)}`,
      {},
      30_000,
    );
  }

  /**
   * Write/remove a per-model routing profile.
   *
   * Only the fields the profile accepts are sent; `null` restores inheritance
   * from the global settings. The engine applies it to the next request.
   */
  async saveRoutingProfile(model: string, profile: Record<string, unknown> | null): Promise<void> {
    await this.call<Record<string, unknown>>(
      "/api/routing/profile",
      { method: "PUT", body: JSON.stringify({ model, profile }) },
      15_000,
    );
  }

  // ── account writes (proxied to Agent2API's own API) ──────────────────

  async providerOptions(): Promise<Agent2ApiProviderOption[]> {
    const data = await this.call<Record<string, unknown>>("/api/accounts");
    const providers = Array.isArray(data.providers) ? data.providers : [];
    return providers
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => ({
        id: String(item.id ?? ""),
        label: String(item.label ?? item.id ?? ""),
        count: num(item.count),
        category: item.category ? String(item.category) : undefined,
        source: item.source ? String(item.source) : undefined,
      }))
      .filter((item) => item.id);
  }

  async createAccount(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/accounts",
      { method: "POST", body: JSON.stringify(input) },
      30_000,
    );
  }

  /** 发起网页/设备授权登录（账号注册用）。 */
  async startLogin(provider: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/session/login/start",
      { method: "POST", body: JSON.stringify({ provider }) },
      30_000,
    );
  }

  /** 查询授权登录任务状态（pending=false 时 session.accountUid 为新建账号）。 */
  async loginStatus(state: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/session/login/wait?state=${encodeURIComponent(state)}`,
      {},
      15_000,
    );
  }

  /** 提交网页登录回调；Cookie JSON 字符串按原样交给提供商处理。 */
  async completeLogin(state: string, callbackUrl: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/session/login/callback",
      { method: "POST", body: JSON.stringify({ state, callbackUrl }) },
      30_000,
    );
  }

  /** 取消进行中的登录任务。 */
  async cancelLogin(state: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/session/login/cancel",
      { method: "POST", body: JSON.stringify({ state }) },
      15_000,
    );
  }

  /** 自定义提供商清单（用于把福利里的 base_url 和你已建的自定义 provider 对上）。 */
  async customProviders(): Promise<Array<Record<string, unknown>>> {
    const result = await this.call<unknown>("/api/custom-providers");
    if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
    if (result && typeof result === "object" && Array.isArray((result as { providers?: unknown }).providers)) {
      return (result as { providers: Array<Record<string, unknown>> }).providers;
    }
    return [];
  }

  /** 新建自定义提供商，并同时创建该家第一个账号（apiKey 落进账号）。 */
  async createCustomProvider(input: {
    name: string;
    protocol?: string;
    baseUrl: string;
    apiKey?: string;
  }): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("/api/custom-providers", {
      method: "POST",
      body: JSON.stringify({
        name: input.name,
        protocol: input.protocol ?? "chat_completions",
        baseUrl: input.baseUrl,
        apiKey: input.apiKey ?? "",
      }),
    });
  }

  /** 服务端代理拉取上游模型清单（用该家账号的 apiKey）。 */
  async fetchCustomModels(providerId: string): Promise<{ models: string[] }> {
    return this.call<{ models: string[] }>("/api/custom-providers/fetch-models", {
      method: "POST",
      body: JSON.stringify({ providerId }),
    });
  }

  /** 删除自定义提供商（级联删除其名下全部账号）。 */
  async removeCustomProvider(providerId: string): Promise<Record<string, unknown>> {
    return this.call(
      "/api/custom-providers/remove",
      { method: "POST", body: JSON.stringify({ id: providerId }) },
      15_000,
    );
  }

  /** 整表保存该家模型清单。 */
  async setCustomModels(
    providerId: string,
    models: Array<Record<string, unknown>>,
    mappings: Array<Record<string, unknown>> = [],
  ): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("/api/custom-providers/models", {
      method: "POST",
      body: JSON.stringify({ providerId, models, mappings }),
    });
  }

  // ── model mappings (aliases; keep old model names working) ───────────

  /**
   * 引擎当前的模型别名清单。其中包含插件目录自动生成的默认绑定，
   * `dangling=true` 表示目标模型已不存在（上游改名/下线）。
   */
  async modelMappings(): Promise<Agent2ApiModelMapping[]> {
    const data = await this.call<Record<string, unknown>>("/api/models/manage", {}, 15_000);
    const rows = Array.isArray(data.mappings) ? data.mappings : [];
    return rows
      .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
      .map((row) => ({
        alias: String(row.alias ?? ""),
        target: String(row.target ?? ""),
        provider: String(row.provider ?? ""),
        enabled: row.enabled !== false,
        carried: row.carried === true,
        dangling: row.dangling === true,
        isDefault: row.isDefault === true,
        reasoning: typeof row.reasoning === "string" ? row.reasoning : null,
      }))
      .filter((row) => row.alias && row.target);
  }

  /** 新增别名：对外名 alias 指向 provider 的 target（下一次请求即生效）。 */
  async addModelMapping(input: { provider: string; target: string; alias: string }): Promise<void> {
    await this.call<Record<string, unknown>>(
      "/api/models/mappings",
      {
        method: "POST",
        body: JSON.stringify({ provider: input.provider, target: input.target, alias: input.alias }),
      },
      30_000,
    );
  }

  /** 删除别名。自定义提供商（custom-*）的映射请走它自己的配置接口。 */
  async removeModelMapping(input: { provider: string; target: string; alias: string }): Promise<void> {
    await this.call<Record<string, unknown>>(
      "/api/models/mappings/remove",
      {
        method: "POST",
        body: JSON.stringify({ provider: input.provider, target: input.target, alias: input.alias }),
      },
      30_000,
    );
  }

  /**
   * One real non-stream request through a published routing-group name.
   *
   * `/api/models/test` bypasses the engine's limiter and routing (measured
   * 2026-12-05: a limiter-blocked account passed the test and the published
   * name then answered 503), so this is the only proof that the name answers
   * right now. A 200 with a `choices` array counts: a reasoning model may
   * spend its whole output budget before any visible text.
   */
  async forwardCheck(
    model: string,
    prompt: string,
  ): Promise<{ ok: boolean; status: number | null; message: string; preview?: string }> {
    let status: number | null = null;
    try {
      const response = await fetch(`${this.gatewayBase}/v1/chat/completions`, {
        method: "POST",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }],
          max_tokens: 1024,
          stream: false,
        }),
        signal: AbortSignal.timeout(120_000),
      });
      status = response.status;
      const text = await response.text();
      let payload: Record<string, unknown> | null = null;
      try {
        payload = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        payload = null;
      }
      if (!response.ok) return { ok: false, status, message: engineErrorMessage(payload, status, text) };
      const choices = payload?.choices;
      if (!Array.isArray(choices) || choices.length === 0) {
        return { ok: false, status, message: "引擎返回 200 但没有 choices（请求没有被真正服务）" };
      }
      const message = (choices[0] as Record<string, unknown> | undefined)?.message as Record<string, unknown> | undefined;
      const content = typeof message?.content === "string" ? message.content.trim() : "";
      return {
        ok: true,
        status,
        message: "真实转发验证通过",
        ...(content ? { preview: content.slice(0, 120) } : {}),
      };
    } catch (error) {
      return { ok: false, status, message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 真实调用一次模型（用于验证接入是否可用）。 */
  async testModel(input: {
    provider: string;
    model: string;
    accountId?: string;
    prompt?: string;
  }): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/models/test",
      {
        method: "POST",
        body: JSON.stringify({
          provider: input.provider,
          model: input.model,
          account_id: input.accountId,
          prompt: input.prompt ?? "只回复两个字：可用",
        }),
      },
      60_000,
    );
  }

  /**
   * WorkBuddy 成长任务：盘点（只读）。
   * 任务树 / 开学季 / 猫猫旅行是 WorkBuddy 独有的运营玩法，执行体在提供商插件里。
   */
  async growth(accountId: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/accounts/${encodeURIComponent(accountId)}/growth`,
      {},
      60_000,
    );
  }

  /** 执行单个成长任务。mode=full 会「做+领」，claim 只领已完成的。 */
  async growthTask(
    accountId: string,
    code: string,
    mode: "full" | "claim" = "full",
  ): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/accounts/${encodeURIComponent(accountId)}/growth/task`,
      { method: "POST", body: JSON.stringify({ code, mode }) },
      60_000,
    );
  }

  /** 开学季任务（可带抽奖）。 */
  async growthSchool(
    accountId: string,
    options: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/accounts/${encodeURIComponent(accountId)}/growth/school`,
      { method: "POST", body: JSON.stringify(options) },
      60_000,
    );
  }

  /** 猫猫旅行巡检一次。 */
  async growthTravel(accountId: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/accounts/${encodeURIComponent(accountId)}/growth/travel`,
      { method: "POST", body: JSON.stringify({}) },
      60_000,
    );
  }

  /** 新手任务状态（只读）。refresh=true 强制实查上游（绕过结算记忆）。 */
  async onboarding(accountId: string, refresh = false): Promise<Record<string, unknown>> {
    const suffix = refresh ? "?refresh=1" : "";
    return this.call<Record<string, unknown>>(
      `/api/accounts/${encodeURIComponent(accountId)}/onboarding${suffix}`,
      {},
      60_000,
    );
  }

  /** 一键领取全部未完成的新手任务。 */
  async claimOnboarding(accountId: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/accounts/${encodeURIComponent(accountId)}/onboarding/claim`,
      { method: "POST", body: JSON.stringify({}) },
      120_000,
    );
  }

  /** Loomy 短信登录：发送验证码。 */
  async loomySmsSend(phone: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/session/login/loomy/sms/send",
      { method: "POST", body: JSON.stringify({ phone }) },
      30_000,
    );
  }

  /** Loomy 短信登录：校验验证码并直接落成账号。 */
  async loomySmsVerify(input: {
    phone: string;
    code: string;
    msgid?: string;
    name?: string;
  }): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/session/login/loomy/sms/verify",
      { method: "POST", body: JSON.stringify(input) },
      60_000,
    );
  }

  /** 猫猫旅行定时排程状态。 */
  async travelSchedule(): Promise<Record<string, unknown>> {    return this.call<Record<string, unknown>>("/api/travel-schedule", {}, 15_000);
  }

  /** 改猫猫旅行排程（enabled / times）。 */
  async configureTravelSchedule(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/travel-schedule",
      { method: "POST", body: JSON.stringify(input) },
      15_000,
    );
  }

  /** 立即巡检一轮猫猫旅行。 */
  async runTravelSchedule(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("/api/travel-schedule/run", { method: "POST" }, 120_000);
  }

  async updateAccount(id: string, changes: Record<string, unknown>): Promise<Record<string, unknown>> {    return this.call<Record<string, unknown>>(
      `/api/accounts/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(changes) },
      30_000,
    );
  }

  async deleteAccount(id: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/accounts/${encodeURIComponent(id)}`,
      { method: "DELETE" },
      30_000,
    );
  }

  async checkin(id?: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/accounts/checkin",
      { method: "POST", body: JSON.stringify(id ? { id } : {}) },
      120_000,
    );
  }

  async refreshUsage(id?: string): Promise<Record<string, unknown>> {
    const suffix = id ? `?id=${encodeURIComponent(id)}` : "";
    return this.call<Record<string, unknown>>(`/api/accounts/usage${suffix}`, {}, 120_000);
  }

  // ── check-in status / records (engine-aggregated views) ─────────────

  /**
   * Per-account check-in state: today's progress per provider, last check-in
   * time, streak days, plus out-of-scope accounts with reasons. Costs no
   * upstream requests (the engine computes it from local state).
   */
  async checkinCenter(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("/api/checkin-center", {}, 15_000);
  }

  /**
   * Paginated check-in ledger, newest first. Filters mirror the engine's own
   * query params; numbers are passed through as strings (the engine ignores
   * malformed values instead of erroring).
   */
  async checkinRecords(params: {
    limit?: number;
    offset?: number;
    outcome?: string;
    kind?: string;
    provider?: string;
    keyword?: string;
    start?: number;
    end?: number;
  } = {}): Promise<Record<string, unknown>> {
    const query = new URLSearchParams();
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.offset !== undefined) query.set("offset", String(params.offset));
    if (params.outcome) query.set("outcome", params.outcome);
    if (params.kind) query.set("kind", params.kind);
    if (params.provider) query.set("provider", params.provider);
    if (params.keyword) query.set("keyword", params.keyword);
    if (params.start !== undefined) query.set("start", String(params.start));
    if (params.end !== undefined) query.set("end", String(params.end));
    const suffix = query.toString();
    return this.call<Record<string, unknown>>(
      `/api/checkin-records${suffix ? `?${suffix}` : ""}`,
      {},
      15_000,
    );
  }

  /**
   * Manual balance refresh that also reports what changed. Reads the snapshot
   * before and after the engine query, so the console can show concrete
   * before→after numbers instead of a bare "done". With `id`, only that
   * account is reported; otherwise every account whose reading moved is.
   */
  async refreshUsageDetailed(id?: string): Promise<Record<string, unknown>> {
    const before = await this.quotas();
    const result = await this.refreshUsage(id);
    const after = await this.quotas();
    const beforeById = new Map(before.map((quota) => [quota.engineId, quota]));
    const afterById = new Map(after.map((quota) => [quota.engineId, quota]));

    const ids = id
      ? [id]
      : [...new Set([...before.map((quota) => quota.engineId), ...after.map((quota) => quota.engineId)])];
    const changes: UsageChangeItem[] = [];
    for (const engineId of ids) {
      const prev = beforeById.get(engineId);
      const next = afterById.get(engineId);
      if (!prev && !next) continue;
      changes.push({
        engineId,
        name: next?.name ?? prev?.name ?? engineId,
        provider: next?.provider ?? prev?.provider ?? "agent2api",
        before: prev ? quotaDisplay(prev) : "—",
        after: next ? quotaDisplay(next) : "已删除",
        changed: !prev || !next || quotaSignature(prev) !== quotaSignature(next),
        error: next?.error,
      });
    }

    return { ...(result as Record<string, unknown>), changes };
  }

  // ── scheduled check-in (Agent2API's own scheduler) ───────────────────

  async checkinState(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("/api/checkin-schedules", {}, 15_000);
  }

  async configureAutoCheckin(enabled: boolean): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/auto-checkin",
      { method: "POST", body: JSON.stringify({ enabled }) },
      15_000,
    );
  }

  async runAutoCheckin(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("/api/auto-checkin/run", { method: "POST" }, 120_000);
  }

  async saveCheckinSchedule(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/checkin-schedules",
      { method: "POST", body: JSON.stringify(input) },
      15_000,
    );
  }

  async deleteCheckinSchedule(id: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/checkin-schedules/${encodeURIComponent(id)}/delete`,
      { method: "POST" },
      15_000,
    );
  }

  async runCheckinSchedule(id: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/checkin-schedules/${encodeURIComponent(id)}/run`,
      { method: "POST" },
      120_000,
    );
  }

  // ── plugins (proxied to Agent2API's plugin host) ─────────────────────

  async plugins(): Promise<Record<string, unknown> & { packs: Agent2ApiPlugin[] }> {
    const data = await this.call<Record<string, unknown>>("/api/plugins", {}, 15_000);
    const packs = Array.isArray(data.packs)
      ? (data.packs.filter((item) => item && typeof item === "object") as unknown as Agent2ApiPlugin[])
      : [];
    // The engine's response embeds the whole catalog, including base64 icons.
    // The control plane only needs installed packs and operation state.
    return {
      packs,
      updates: data.updates,
      operations: data.operations,
      host: data.host,
      target: data.target,
    };
  }

  async pluginRelease(): Promise<Record<string, unknown>> {
    const data = await this.call<Record<string, unknown>>("/api/plugins/release", {}, 60_000);
    const plugins = Array.isArray(data.plugins)
      ? data.plugins
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map((item) => ({
            id: String(item.id ?? ""),
            name: String(item.name ?? item.id ?? ""),
            version: String(item.version ?? ""),
            official: item.official === true,
            page: item.page ? String(item.page) : undefined,
            notes: item.notes ? String(item.notes) : undefined,
            prerelease: item.prerelease === true,
            platforms: item.platforms,
            error: item.error ? String(item.error) : undefined,
            reason: item.reason ? String(item.reason) : undefined,
          }))
          .filter((item) => item.id)
      : [];
    return {
      plugins,
      available: data.available,
      checkedAt: data.checkedAt,
      error: data.error,
      reason: data.reason,
    };
  }

  async installPlugin(id: string, target?: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/plugins/install-from-release",
      { method: "POST", body: JSON.stringify({ id, ...(target ? { target } : {}) }) },
      30_000,
    );
  }

  async updatePlugin(id?: string, target?: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/plugins/update",
      { method: "POST", body: JSON.stringify({ ...(id ? { id } : {}), ...(target ? { target } : {}) }) },
      30_000,
    );
  }

  async uninstallPlugin(id: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/plugins/uninstall",
      { method: "POST", body: JSON.stringify({ id }) },
      30_000,
    );
  }

  async enablePlugin(id: string, enabled: boolean): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/plugins/enable",
      { method: "POST", body: JSON.stringify({ id, enabled }) },
      30_000,
    );
  }

  async pluginProgress(): Promise<Agent2ApiPluginOperation | null> {
    const data = await this.call<Record<string, unknown>>("/api/plugins/progress", {}, 10_000);
    const operation = data.operation && typeof data.operation === "object"
      ? (data.operation as Agent2ApiPluginOperation)
      : (data as unknown as Agent2ApiPluginOperation);
    return operation?.id ? operation : null;
  }
  // ── routing groups (independent public model names) ──────────────────

  /**
   * Routing-group API call that keeps the HTTP status.
   *
   * The generic `call` throws a plain `Error`, which loses the difference
   * between a rejected write (409, optimistic lock) and a malformed request
   * (400). The group API needs that distinction: a 409 must never be retried
   * over another editor's change.
   */
  private async groupCall<T>(
    path: string,
    init: RequestInit = {},
    timeoutMs = 20_000,
  ): Promise<T> {
    const headers = new Headers(this.headers());
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(`${this.gatewayBase}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok) {
      throw new Agent2ApiError(engineErrorMessage(payload, response.status, text), response.status);
    }
    if (payload && typeof payload === "object" && (payload as { success?: unknown }).success === false) {
      throw new Agent2ApiError(engineErrorMessage(payload, response.status, text), response.status);
    }
    if (
      payload &&
      typeof payload === "object" &&
      (payload as { success?: unknown }).success === true &&
      "data" in payload
    ) {
      return (payload as { data: T }).data;
    }
    return payload as T;
  }

  /**
   * Read the routing-group workspace: saved groups, revisions, catalog.
   *
   * The engine rebuilds the whole provider×model catalog on every call
   * (measured 56 s at 427 accounts, 2026-12-04), so a cached snapshot answers
   * reads and an expired one is refreshed in the background. Only a reader
   * with no snapshot at all waits for the engine, and never past `waitMs`.
   */
  async routingGroups(options: RoutingGroupsReadOptions = {}): Promise<Agent2ApiRoutingGroupsSnapshot> {
    const cached = this.groupsCache;
    if (cached && !options.fresh) {
      if (Date.now() - cached.at >= ROUTING_GROUPS_TTL_MS) {
        void (this.groupsInFlight ?? this.fetchGroups()).catch(() => undefined);
      }
      return cached.value;
    }
    // `fresh` never joins an older read: it may have started before the change
    // that made the caller ask for the current state.
    const pending = options.fresh ? this.fetchGroups() : (this.groupsInFlight ?? this.fetchGroups());
    const waitMs = options.waitMs ?? ROUTING_GROUPS_CALL_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Agent2ApiError(`Agent2API 路由目录仍在加载（引擎约需 1 分钟，已等待 ${Math.round(waitMs / 1000)} 秒）`, 504)),
        waitMs,
      );
    });
    return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
  }

  /** Start the slow first catalog read before anybody needs it; no-op once cached or loading. */
  warmRoutingGroups(): void {
    if (!this.groupsCache) void (this.groupsInFlight ?? this.fetchGroups()).catch(() => undefined);
  }

  private fetchGroups(): Promise<Agent2ApiRoutingGroupsSnapshot> {
    const generation = this.groupsGeneration;
    const pending = this.groupCall<Record<string, unknown>>("/api/routing/groups", {}, ROUTING_GROUPS_CALL_MS)
      .then((data) => {
        const value = parseRoutingGroups(data);
        // A read that began before a write must not replace the post-write snapshot.
        if (generation === this.groupsGeneration) this.groupsCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        if (this.groupsInFlight === pending) this.groupsInFlight = null;
      });
    this.groupsInFlight = pending;
    return pending;
  }

  /**
   * Write a routing group.
   *
   * `revision` is the optimistic lock: the engine refuses the write when the
   * stored revision moved on, and answers 409. The group is written whole,
   * so a refused write leaves the engine's configuration exactly as it was.
   * The engine answers with the rebuilt workspace, which becomes the cache.
   */
  async saveRoutingGroup(
    id: string,
    group: Agent2ApiRoutingGroup | null,
    revision: string,
  ): Promise<Agent2ApiRoutingGroupsSnapshot> {
    this.groupsGeneration += 1;
    const data = await this.groupCall<Record<string, unknown>>(
      "/api/routing/groups",
      { method: "PUT", body: JSON.stringify({ id, group, revision }) },
      ROUTING_GROUPS_CALL_MS,
    );
    const value = parseRoutingGroups(data);
    this.groupsCache = { at: Date.now(), value };
    return value;
  }
}

/** How the engine's routing-group workspace is parsed; shared by the read and write paths. */
function parseRoutingGroups(data: Record<string, unknown>): Agent2ApiRoutingGroupsSnapshot {
  const groups = asRows(data.groups)
    .map((row) => ({ group: normalizeRoutingGroup(row.group), revision: String(row.revision ?? "") }))
    .filter((row): row is { group: Agent2ApiRoutingGroup; revision: string } => Boolean(row.group));
  const catalog = asRows(data.catalog).map((row) => ({
    provider: String(row.provider ?? ""),
    providerLabel: row.providerLabel ? String(row.providerLabel) : undefined,
    model: String(row.model ?? ""),
    name: row.name ? String(row.name) : undefined,
    accountCount: typeof row.accountCount === "number" ? row.accountCount : undefined,
    capabilities: (row.capabilities ?? undefined) as Record<string, boolean> | undefined,
  })).filter((row) => row.provider && row.model);
  return { groups, newRevision: String(data.newRevision ?? ""), catalog };
}

/** Narrow an engine payload array to plain object rows. */
function asRows(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

/**
 * Normalise one group the engine returned.
 *
 * The engine's own shape is trusted but not assumed: a group missing its id
 * or model is dropped rather than half-accepted, because a group without an
 * id cannot be written back and one without a model has no public entry.
 */
function normalizeRoutingGroup(raw: unknown): Agent2ApiRoutingGroup | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const id = String(row.id ?? "");
  const model = String(row.model ?? "");
  if (!id || !model) return null;
  const members = asRows(row.members).map((member) => ({
    id: String(member.id ?? ""),
    provider: String(member.provider ?? ""),
    model: String(member.model ?? ""),
    included: member.included !== false,
    accounts: Array.isArray(member.accounts) ? member.accounts.map((id) => String(id)) : [],
  })).filter((member) => member.id && member.provider && member.model);
  return {
    id,
    name: String(row.name ?? id),
    model,
    description: String(row.description ?? ""),
    strategy: String(row.strategy ?? "order"),
    sticky: String(row.sticky ?? "auto"),
    members,
  };
}

function engineErrorMessage(payload: unknown, status: number, fallback: string): string {  const body = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const raw = body?.error ?? body?.message;
  if (typeof raw === "string" && raw.trim()) return raw;
  if (raw && typeof raw === "object") {
    const message = (raw as Record<string, unknown>).message;
    if (typeof message === "string" && message.trim()) return message;
    const code = (raw as Record<string, unknown>).code;
    if (typeof code === "string" && code.trim()) return code;
  }
  const text = fallback.trim();
  return text ? `${text.slice(0, 400)} (HTTP ${status})` : `HTTP ${status}`;
}

function extractList(data: unknown): AccountItem[] {
  if (!data || typeof data !== "object") return [];
  if (Array.isArray(data)) return data as AccountItem[];
  for (const key of ["list", "accounts", "data", "items"]) {
    const value = (data as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value as AccountItem[];
  }
  return [];
}

/**
 * Agent2API plugins return balances in several shapes. Only the display fields
 * below are copied into the control plane; credentials never enter this path.
 */
/** Stable comparison key for a quota reading; deliberately ignores display text. */
function quotaSignature(quota: EngineQuota): string {
  return JSON.stringify({
    error: quota.error ?? null,
    windows: quota.windows.map((window) => [
      window.name,
      window.display ?? null,
      window.remaining ?? null,
      window.balance ?? null,
      window.unlimited === true,
      window.resetsAt ?? null,
    ]),
  });
}

/** Human-readable one-line summary of a quota reading (matches the UI's quotaText). */
function quotaDisplay(quota: EngineQuota): string {
  if (quota.error) return `查询失败：${quota.error}`;
  const parts = quota.windows.map((window) => {
    if (window.display) return `${window.name} ${window.display}`;
    if (window.remaining !== undefined) {
      return `${window.name} ${Math.round(window.remaining)}${window.unit ? ` ${window.unit}` : ""}`;
    }
    if (window.balance !== undefined) {
      return `${window.name} ${window.balance}${window.unit ? ` ${window.unit}` : ""}`;
    }
    return window.name;
  });
  return parts.length ? parts.join(" · ") : "—";
}

function summarizeUsage(usage: Record<string, unknown>): EngineQuotaWindow[] {
  const out: EngineQuotaWindow[] = [];
  const unit = usage.unit ? String(usage.unit) : undefined;
  const push = (window: EngineQuotaWindow) => {
    if (out.some((item) => item.name === window.name && item.display === window.display)) return;
    out.push(window);
  };

  const windows = Array.isArray(usage.windows) ? usage.windows : [];
  for (const raw of windows) {
    if (!raw || typeof raw !== "object") continue;
    const window = raw as Record<string, unknown>;
    const display = window.display ? String(window.display) : undefined;
    push({
      name: String(window.label ?? window.name ?? window.window ?? "额度"),
      used: window.used === undefined ? undefined : num(window.used),
      remaining: window.remaining === undefined ? undefined : num(window.remaining),
      display,
      unlimited: window.unlimited === true,
      unit: window.unit ? String(window.unit) : unit,
      balance: typeof window.balance === "number" ? window.balance : undefined,
      resetsAt: toEpoch(window.resetsAt ?? window.resetAt),
    });
  }

  const wallets = Array.isArray(usage.wallets) ? usage.wallets : [];
  for (const raw of wallets) {
    if (!raw || typeof raw !== "object") continue;
    const wallet = raw as Record<string, unknown>;
    const balance = typeof wallet.balance === "number" ? wallet.balance : undefined;
    const display = wallet.balanceView ? String(wallet.balanceView) : undefined;
    if (balance === undefined && !display) continue;
    push({
      name: String(wallet.displayName ?? wallet.type ?? wallet.name ?? "钱包"),
      balance,
      display,
      unit: wallet.unit ? String(wallet.unit) : unit,
    });
  }

  const available = typeof usage.available === "number"
    ? usage.available
    : typeof usage.totalLeft === "number"
      ? usage.totalLeft
      : undefined;
  const availableView = typeof usage.availableView === "string" && usage.availableView.trim()
    ? usage.availableView.trim()
    : undefined;
  if (available !== undefined || availableView) {
    push({
      name: "可用",
      remaining: available,
      display: availableView,
      unlimited: usage.unlimited === true,
      unit,
    });
  }

  return out;
}
