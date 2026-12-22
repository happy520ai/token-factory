import type {
  EngineAccountSummary,
  EngineAdapter,
  EngineHealth,
  EngineModel,
  EngineModelUsageReport,
  EngineQuota,
  EngineUsageSummary,
} from "./types.js";
import { fetchJson, normaliseReasoningLevels, num, toEpoch } from "./types.js";

interface MagpieState {
  agents?: unknown[];
  providers?: unknown;
  served?: number;
}

interface MagpieProvider {
  id?: string;
  name?: string;
  preset?: string;
  host?: string;
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  billing?: string;
}

/** Magpie sidecar: local gateway + web page, bound to loopback. */
export class MagpieAdapter implements EngineAdapter {
  readonly id = "magpie" as const;
  readonly label = "Magpie";

  constructor(
    readonly gatewayBase: string,
    readonly webBase: string,
    private readonly webKey: string,
    /**
     * Bounded budget for the light snapshot reads (`accounts` / `usage`).
     * Injectable so tests can exercise the deadline without waiting the full
     * 10 s default; production keeps the default.
     */
    private readonly snapshotTimeoutMs = 10_000,
  ) {}

  private get cookieName(): string {
    const port = new URL(this.webBase).port || "3430";
    return `magpie_web_${port}`;
  }

  private webHeaders(): Record<string, string> {
    return { Cookie: `${this.cookieName}=${this.webKey}` };
  }

  /**
   * Magpie's `/api/*` surface belongs to its embedded page. It is not a
   * versioned public contract, so the control plane only proxies the small set
   * of operations below and lets Magpie validate every payload.
   */
  private async webJson<T>(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<T> {
    const headers = new Headers(this.webHeaders());
    headers.set("accept", "application/json");
    if (init.method && init.method !== "GET") {
      headers.set("origin", this.webBase);
      headers.set("sec-fetch-site", "same-origin");
    }
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(`${this.webBase}${path}`, {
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
      throw new Error(magpieErrorMessage(payload, response.status, text));
    }
    return payload as T;
  }

  async health(): Promise<EngineHealth> {
    try {
      const data = await fetchJson<{ name?: string; version?: string }>(`${this.gatewayBase}/api/hello`, {}, 3000);
      return { ok: true, version: data.version, detail: data.name ?? "magpie" };
    } catch {
      return { ok: false };
    }
  }

  async models(): Promise<EngineModel[]> {
    try {
      const data = await fetchJson<{ data?: Array<Record<string, unknown>> }>(`${this.gatewayBase}/v1/models`);
      return (data.data ?? [])
        .map((item) => {
          const reasoningLevels = normaliseReasoningLevels(item.reasoning_levels, item.supported_reasoning_levels);
          return {
            id: String(item.id ?? ""),
            name: item.display_name ? String(item.display_name) : undefined,
            ownedBy: item.owned_by ? String(item.owned_by) : undefined,
            supportsReasoning: item.reasoning === true || (reasoningLevels?.length ?? 0) > 0,
            reasoningLevels,
          };
        })
        .filter((item) => item.id);
    } catch {
      return [];
    }
  }

  async accounts(): Promise<EngineAccountSummary[]> {
    // Magpie exposes no cached providers read: unlike `/api/state?last=1`
    // (the page's snapshot fast path), `/api/providers` has no `?last=1`
    // variant in the 2026-12-05 build slice, so a full read is the only
    // authoritative source. It is bounded instead of cached — an empty list
    // from this endpoint really means an empty panel, so it must never be
    // treated as "cache unavailable" and skipped.
    const data = await fetchJson<{ providers?: MagpieProvider[] }>(
      `${this.webBase}/api/providers`,
      this.webHeaders(),
      this.snapshotTimeoutMs,
    );
    return (data.providers ?? []).map((provider) => ({
      engineId: String(provider.id ?? provider.name ?? "provider"),
      provider: "magpie",
      name: String(provider.name ?? provider.id ?? "Provider"),
      enabled: true,
      payload: {
        preset: provider.preset,
        host: provider.host,
        protocols: {
          chat: Boolean(provider.chat),
          responses: Boolean(provider.responses),
          anthropic: Boolean(provider.anthropic),
          gemini: Boolean(provider.gemini),
        },
        billing: provider.billing,
      },
    }));
  }

  async usage(): Promise<EngineUsageSummary | null> {
    try {
      const data = await fetchJson<Record<string, unknown>>(
        `${this.gatewayBase}/v1/magpie/usage`,
        {},
        this.snapshotTimeoutMs,
      );
      const overview = (data.overview ?? data) as Record<string, unknown>;
      const dailyRaw = (data.dailyTrend ?? data.daily ?? []) as Array<Record<string, unknown>>;
      const daily = dailyRaw.map((row) => ({
        date: String(row.date ?? "").slice(0, 10),
        engine: "magpie" as const,
        requests: num(row.requests ?? row.count),
        successes: num(row.successful ?? row.successes ?? row.requests ?? row.count),
        tokens: num(row.tokens ?? row.totalTokens),
        cacheHitTokens: num(row.cacheHitTokens ?? row.cacheRead ?? 0),
      }));
      return {
        requests: num(overview.requests ?? overview.totalRequests),
        successes: num(overview.successful ?? overview.successes ?? overview.requests),
        tokens: num(overview.tokens ?? overview.totalTokens),
        cacheHitTokens: num(overview.cacheHitTokens ?? 0),
        daily: daily.filter((row) => row.date),
        raw: data,
      };
    } catch {
      return null;
    }
  }

  // ── configuration proxy (Magpie's embedded panel API) ────────────────

  async state(): Promise<{
    profiles: Array<Record<string, unknown>>;
    agents: Array<Record<string, unknown>>;
    raw: Record<string, unknown>;
  }> {
    // ?last=1 is the page's fast path and returns null when no snapshot has
    // been kept yet (for example right after Magpie starts), so fall back to
    // the regular state read instead of treating that as an empty state.
    const cached = await this.webJson<Record<string, unknown> | null>("/api/state?last=1");
    const data = cached ?? (await this.webJson<Record<string, unknown>>("/api/state", {}, 30_000));
    if (!data || typeof data !== "object") throw new Error("magpie returned an empty state");
    return {
      profiles: asObjectArray(data.profiles),
      agents: asObjectArray(data.agents),
      raw: data,
    };
  }

  async profileAction(
    action: "save" | "use" | "delete" | "rename",
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.webJson<Record<string, unknown>>(`/api/profile/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async providerConfig(): Promise<Record<string, unknown>> {
    return this.webJson<Record<string, unknown>>("/api/providers");
  }

  async saveProvider(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.webJson<Record<string, unknown>>(
      "/api/provider/save",
      { method: "POST", body: JSON.stringify(body) },
      60_000,
    );
  }

  async deleteProvider(id: string): Promise<Record<string, unknown>> {
    return this.webJson<Record<string, unknown>>("/api/provider/delete", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
  }

  async groups(): Promise<Record<string, unknown>> {
    return this.webJson<Record<string, unknown>>("/api/groups");
  }

  async saveGroup(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.webJson<Record<string, unknown>>("/api/groups/save", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async deleteGroup(id: string): Promise<Record<string, unknown>> {
    return this.webJson<Record<string, unknown>>("/api/groups/delete", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
  }

  async setAgentField(agent: string, field: string, value: unknown): Promise<Record<string, unknown>> {
    // Magpie's field picker takes a string; JSON numbers/booleans are
    // stringified rather than rejected by its decoder.
    const text = typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value);
    return this.webJson<Record<string, unknown>>("/api/set", {
      method: "POST",
      body: JSON.stringify({ agent, field, value: text }),
    });
  }

  async rescanAgents(): Promise<Record<string, unknown>> {
    return this.webJson<Record<string, unknown>>("/api/agents/rescan", { method: "POST" }, 60_000);
  }

  /**
   * Ask Magpie to fetch one provider's vendor model list again — the same call
   * as the provider editor's "Fetch models". The page sends the saved endpoints
   * with an empty key so Magpie reuses the stored credential. We mirror that
   * payload and never read or log the credential here.
   */
  async refreshProviderModels(providerId: string): Promise<Record<string, unknown>> {
    const id = providerId.trim();
    if (!id) throw new Error("provider id required");
    const config = await this.providerConfig();
    const rows = Array.isArray(config) ? config : Array.isArray(config.providers) ? config.providers : [];
    const provider = rows.find(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && String((item as Record<string, unknown>).id ?? "") === id,
    );
    if (!provider) throw new Error(`Magpie 找不到号池 ${id}`);
    const text = (value: unknown): string => (typeof value === "string" ? value : "");
    const body = {
      id,
      typed: true,
      key: "",
      chat: text(provider.chat),
      responses: text(provider.responses),
      anthropic: text(provider.anthropic),
      gemini: text(provider.gemini),
      modelsURL: text(provider.modelsURL),
      insecureTLS: provider.insecureTLS === true,
      http1: provider.http1 === true,
    };
    return this.webJson<Record<string, unknown>>(
      "/api/provider/models",
      { method: "POST", body: JSON.stringify(body) },
      120_000,
    );
  }

  /** Ask Magpie to re-read vendor quota/balance data (30s per-card throttle). */
  async refreshQuotas(provider?: string, user?: string): Promise<Record<string, unknown>> {
    const query = new URLSearchParams();
    if (provider) query.set("provider", provider);
    if (user) query.set("user", user);
    const suffix = query.size ? `?${query.toString()}` : "";
    const response = await fetch(`${this.gatewayBase}/v1/magpie/quotas/refresh${suffix}`, {
      method: "POST",
      signal: AbortSignal.timeout(60_000),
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
    if (!response.ok) throw new Error(magpieErrorMessage(payload, response.status, text));
    return (payload ?? {}) as Record<string, unknown>;
  }

  /**
   * Per-model accounting from `/v1/magpie/usage`（2026-12-06 依 server.cjs 12-05
   * 构建切片还原；原 TS 随未提交修改丢失）。
   *
   * Magpie accepts only four windows (`today` / `7d` / `30d` / `all`), so a
   * requested day count snaps to the nearest supported one and the report says
   * which window was actually used — silently returning 30 days for "3 days"
   * would make the console's numbers unexplainable.
   *
   * `input` here already excludes the cache: Magpie reports `cache_read`
   * separately, which matches how Agent2API's `prompt_tokens` is split below.
   */
  async modelUsage(window: { days: number }): Promise<EngineModelUsageReport | null> {
    const period = window.days <= 1 ? "today" : window.days <= 7 ? "7d" : window.days <= 30 ? "30d" : "all";
    try {
      const data = await fetchJson<Record<string, unknown>>(
        `${this.gatewayBase}/v1/magpie/usage?period=${period}`,
        {},
        20_000,
      );
      const rows = (Array.isArray(data.models) ? data.models : []).filter(
        (row): row is Record<string, unknown> => Boolean(row) && typeof row === "object",
      );
      const models = rows.map((row) => {
        const inputTokens = num(row.input);
        const cacheReadTokens = num(row.cache_read);
        const outputTokens = num(row.output);
        return {
          model: String(row.id ?? row.model ?? ""),
          provider: row.provider ? String(row.provider) : undefined,
          calls: num(row.calls),
          errors: num(row.errors),
          inputTokens,
          cacheReadTokens,
          outputTokens,
          totalTokens: inputTokens + cacheReadTokens + outputTokens,
          cost: num(row.cost),
          unpricedCalls: num(row.unpriced),
        };
      });
      const byDate = new Map<string, { requests: number; successes: number; tokens: number; cacheHitTokens: number }>();
      const series = (Array.isArray(data.series) ? data.series : []).filter(
        (row): row is Record<string, unknown> => Boolean(row) && typeof row === "object",
      );
      for (const row of series) {
        const date = String(row.time ?? "").slice(0, 10);
        if (!date) continue;
        const entry = byDate.get(date) ?? { requests: 0, successes: 0, tokens: 0, cacheHitTokens: 0 };
        const calls = num(row.calls);
        entry.requests += calls;
        entry.successes += Math.max(0, calls - num(row.errors));
        entry.tokens += num(row.input) + num(row.cache_read) + num(row.output);
        entry.cacheHitTokens += num(row.cache_read);
        byDate.set(date, entry);
      }
      const daily = [...byDate.entries()].map(([date, entry]) => ({ date, engine: "magpie" as const, ...entry }));
      return {
        models: models.filter((row) => row.model),
        daily,
        note: period === "today" ? "Magpie 仅支持今日 / 7 天 / 30 天 / 全部四个窗口，此报告按今日输出" : undefined,
      };
    } catch {
      return null;
    }
  }

  async quotas(): Promise<EngineQuota[]> {
    const data = await fetchJson<{ data?: Array<Record<string, unknown>> }>(
      `${this.gatewayBase}/v1/magpie/quotas?kept=1`,
      {},
      20_000,
    );
    return (data.data ?? []).map((quota) => {
      const windows = Array.isArray(quota.windows) ? quota.windows : [];
      const name = String(quota.alias || quota.name || quota.user || quota.provider || "account");
      return {
        engineId: `${String(quota.provider ?? "magpie")}:${String(quota.user || name)}`,
        provider: String(quota.provider ?? "magpie"),
        name,
        kind: String(quota.kind ?? "subscription"),
        plan: quota.plan ? String(quota.plan) : undefined,
        user: quota.user ? String(quota.user) : undefined,
        balance: quota.balance ? String(quota.balance) : undefined,
        error: quota.error ? String(quota.error) : undefined,
        windows: windows.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object").map((window) => ({
          name: String(window.name ?? "额度"),
          used: window.used === undefined ? undefined : num(window.used),
          remaining: window.remaining === undefined ? undefined : num(window.remaining),
          display: window.display ? String(window.display) : undefined,
          unlimited: window.unlimited === true,
          unit: window.unit ? String(window.unit) : undefined,
          balance: typeof window.balance === "number" ? window.balance : undefined,
          resetsAt: toEpoch(window.resetsAt),
        })),
      };
    });
  }
}

function asObjectArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

function magpieErrorMessage(payload: unknown, status: number, fallback: string): string {
  const body = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const raw = body?.error ?? body?.message;
  if (typeof raw === "string" && raw.trim()) return raw;
  if (raw && typeof raw === "object") {
    const message = (raw as Record<string, unknown>).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  const text = fallback.trim();
  return text ? `${text.slice(0, 400)} (HTTP ${status})` : `HTTP ${status}`;
}
