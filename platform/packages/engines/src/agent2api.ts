import type {
  Agent2ApiModelMapping,
  Agent2ApiPlugin,
  Agent2ApiPluginOperation,
  Agent2ApiProviderOption,
  EngineAccountSummary,
  EngineAdapter,
  EngineHealth,
  EngineModel,
  EngineQuota,
  EngineQuotaWindow,
  EngineUsageSummary,
  UsageChangeItem,
} from "./types.js";
import { normaliseReasoningLevels, num, toEpoch } from "./types.js";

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

/**
 * Agent2API headless sidecar.
 *
 * Reads use the same endpoints as the native panel; writes deliberately call
 * Agent2API's own HTTP API instead of touching its SQLite database. This keeps
 * the engine as the only writer and avoids coupling the control plane to its
 * AGPL implementation.
 */
export class Agent2ApiAdapter implements EngineAdapter {
  readonly id = "agent2api" as const;
  readonly label = "Agent2API";

  constructor(
    readonly gatewayBase: string,
    private readonly apiKey: string,
  ) {}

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
      const response = await fetch(`${this.gatewayBase}/health`, { signal: AbortSignal.timeout(3000) });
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
          return {
            id: String(item.id ?? ""),
            name: item.display_name ? String(item.display_name) : undefined,
            ownedBy: item.owned_by ? String(item.owned_by) : undefined,
            supportsReasoning:
              item.supports_reasoning === true || (reasoningLevels?.length ?? 0) > 0,
            reasoningLevels,
            reasoningSource: item.reasoning_source ? String(item.reasoning_source) : undefined,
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
   */
  async refreshModels(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      "/api/models/refresh",
      { method: "POST", body: JSON.stringify({}) },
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

  async quotas(): Promise<EngineQuota[]> {
    const [snapshot, accountData] = await Promise.all([
      this.call<Record<string, unknown>>("/api/accounts/usage/snapshot", {}, 15_000),
      this.call<Record<string, unknown>>("/api/accounts").catch(() => ({})),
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
    const data = await this.call<Record<string, unknown>>("/api/accounts", {}, 15_000);
    return extractList(data) as unknown as Record<string, unknown>[];
  }

  /** Raw usage snapshot rows (per-account credit packs with `expireAt`). */
  async usageResults(): Promise<Record<string, unknown>[]> {
    const data = await this.call<Record<string, unknown>>("/api/accounts/usage/snapshot", {}, 20_000);
    const results = Array.isArray(data.results) ? data.results : [];
    return results.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
  }

  /** The engine's own candidate queue for a model (same ordering as forwarding). */
  async routingQueue(model: string): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(
      `/api/routing/queue?model=${encodeURIComponent(model)}`,
      {},
      10_000,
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
}

function engineErrorMessage(payload: unknown, status: number, fallback: string): string {
  const body = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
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
