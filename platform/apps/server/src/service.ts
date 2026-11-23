import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Aggregator, Logger, SecretBox, Store, Supervisor, type EngineSpec } from "@coding-hub/core";
import { Agent2ApiAdapter, MagpieAdapter, type EngineAdapter, type EngineModel } from "@coding-hub/engines";
import { mergeModelUsage, type ModelUsageDay, type ModelUsageRow, type ModelUsageTotals } from "./usage-board.js";
import type { RuntimeConfig } from "./config.js";
import { syncBenefits } from "./benefits.js";
import { syncAihotDeals } from "./aihot-deals.js";
import { syncDealFeed } from "./deal-sources.js";
import { RoutingPolicy, type RoutingPolicyOptions } from "./routing-policy.js";
import { RecommendationEngine, type RecommendationOptions } from "./recommendations.js";
import { MeshEngine } from "./mesh.js";
import { VOICE_PROTOCOLS, VoicePool } from "./voice.js";
import {
  catalogName,
  modelKey,
  orderCandidates,
  type EngineCandidate,
  type EngineId,
} from "./engine-catalog.js";

export interface PlatformSecrets {
  magpieWebKey: string;
  agent2apiApiKey: string;
}

/** One row of the per-model usage board (merged across engines by model name). */
export type { ModelUsageRow } from "./usage-board.js";

export interface ModelUsageSnapshot {
  windowDays: number;
  generatedAt: number;
  totals: ModelUsageTotals;
  rows: ModelUsageRow[];
  /** Engine-level per-day totals; Magpie does not split its days by model. */
  daily: ModelUsageDay[];
  /** Degradations the console must show rather than hide. */
  notes: string[];
}

export class PlatformService {
  readonly store: Store;
  readonly logger: Logger;
  readonly supervisor: Supervisor;
  readonly secrets: SecretBox;
  readonly adapters: { magpie: MagpieAdapter; agent2api: Agent2ApiAdapter };
  readonly aggregator: Aggregator;
  readonly engineKeys: PlatformSecrets;
  readonly sessionSecret: string;
  readonly adminToken: string;
  readonly adminTokenPath: string;
  readonly readiness: Record<"magpie" | "agent2api", string | null>;
  readonly routingPolicy: RoutingPolicy;
  readonly recommendationEngine: RecommendationEngine;
  readonly mesh: MeshEngine;
  private started = false;
  private debugPruneTimer: NodeJS.Timeout | null = null;
  private benefitsTimer: NodeJS.Timeout | null = null;
  /** Normalised model catalog across both engines, refreshed lazily. */
  private catalogCache: { at: number; entries: Map<string, EngineCandidate[]> } | null = null;
  /** Per-model usage board; see `modelUsage`. */
  private usageCache: { days: number; at: number; snapshot: ModelUsageSnapshot } | null = null;
  /** Requests that had to be retried on the other engine. */
  private failovers = 0;
  /**
   * `failover` sticks to one engine until it cannot serve the request;
   * `balance` shares load across every engine carrying the model. Within an
   * engine selection stays priority-ordered, so prefix caching still works.
   */
  readonly cascadeMode: "failover" | "balance";
  private cascadeCursor = new Map<string, number>();

  /** How many requests were rerouted between engines by the cascade. */
  get gatewayFailovers(): number {
    return this.failovers;
  }

  noteFailover(): void {
    this.failovers += 1;
  }

  /** Next round-robin slot for a model key; only used in balance mode. */
  nextCascadeSlot(key: string): number {
    const slot = this.cascadeCursor.get(key) ?? 0;
    if (this.cascadeCursor.size > 512) this.cascadeCursor.clear();
    this.cascadeCursor.set(key, slot + 1);
    return slot;
  }

  /**
   * Circuit breaker for the cascade: an engine that just refused a model is
   * skipped for a while, so a side with no balance or a dead login stops
   * eating half the attempts instead of being retried on every request.
   */
  private enginePenalty = new Map<string, number>();
  private static readonly ENGINE_PENALTY_MS = 60_000;

  noteEngineFailure(key: string, engine: EngineId): void {
    this.enginePenalty.set(`${key}|${engine}`, Date.now() + PlatformService.ENGINE_PENALTY_MS);
    if (this.enginePenalty.size > 2048) this.enginePenalty.clear();
  }

  enginePenalized(key: string, engine: EngineId): boolean {
    return (this.enginePenalty.get(`${key}|${engine}`) ?? 0) > Date.now();
  }

  private constructor(
    readonly config: RuntimeConfig,
    cascadeMode: "failover" | "balance",
    store: Store,
    logger: Logger,
    secretBox: SecretBox,
    supervisor: Supervisor,
    adapters: { magpie: MagpieAdapter; agent2api: Agent2ApiAdapter },
    engineKeys: PlatformSecrets,
    sessionSecret: string,
    adminToken: string,
    readiness: Record<"magpie" | "agent2api", string | null>,
    routingPolicyOptions: RoutingPolicyOptions,
    recommendationOptions: RecommendationOptions,
  ) {
    this.cascadeMode = cascadeMode;
    this.store = store;
    this.logger = logger;
    this.secrets = secretBox;
    this.supervisor = supervisor;
    this.adapters = adapters;
    this.engineKeys = engineKeys;
    this.sessionSecret = sessionSecret;
    this.aggregator = new Aggregator(store, [adapters.magpie, adapters.agent2api], logger);
    this.adminTokenPath = join(config.dataDir, "admin-token.txt");
    this.adminToken = adminToken;
    this.readiness = readiness;
    this.routingPolicy = new RoutingPolicy(
      adapters.agent2api,
      (level, message) => {
        store.addEvent(level, "routing", message);
        if (level === "warn") logger.warn("routing", message);
        else logger.info("routing", message);
      },
      {
        ...routingPolicyOptions,
        // Scope the sweep to what the client actually calls. The engine exposes
        // ~880 models but accepts only 500 per-model profiles; without a bound
        // the sweep retried the overflow on every tick.
        trackedModels: () => store.modelsWithTraffic("agent2api", 30 * 24 * 60 * 60 * 1000, 400),
      },
    );
    this.recommendationEngine = new RecommendationEngine(
      adapters.agent2api,
      (level, message) => {
        store.addEvent(level, "recommendations", message);
        if (level === "warn") logger.warn("recommendations", message);
        else logger.info("recommendations", message);
      },
      { ...recommendationOptions, trackedModels: () => store.modelsWithTraffic("agent2api", 30 * 24 * 60 * 60 * 1000, 400) },
    );
    this.mesh = new MeshEngine(
      adapters.agent2api,
      adapters.magpie,
      (level, message) => {
        store.addEvent(level, "mesh", message);
        if (level === "warn") logger.warn("mesh", message);
        else logger.info("mesh", message);
      },
      { trackedModels: () => store.modelsWithTraffic("agent2api", 30 * 24 * 60 * 60 * 1000, 400) },
    );
  }

  static create(config: RuntimeConfig, env: NodeJS.ProcessEnv = process.env): PlatformService {
    mkdirSync(config.dataDir, { recursive: true });
    mkdirSync(config.logsDir, { recursive: true });
    const logger = new Logger(join(config.logsDir, "platform.log"));
    const store = new Store(join(config.dataDir, "platform.db"));
    const secretBox = SecretBox.load(config.dataDir, env);
    const adminToken = ensureAdminToken(store, config.dataDir, env, logger);

    const secret = (name: string, generate: () => string): string => {
      const stored = store.kvGet(`secret:${name}`);
      if (stored) return secretBox.decrypt(stored);
      const value = generate();
      store.kvSet(`secret:${name}`, secretBox.encrypt(value));
      return value;
    };
    const magpieWebKey = secret("magpie_web_key", () => randomBytes(16).toString("hex"));
    const agent2apiApiKey = secret("agent2api_api_key", () => `a2a_${randomBytes(24).toString("base64url")}`);
    const sessionSecret = secret("session_signing_key", () => randomBytes(32).toString("hex"));

    const magpie = new MagpieAdapter(
      `http://127.0.0.1:${config.magpie.gatewayPort}`,
      `http://127.0.0.1:${config.magpie.webPort}`,
      magpieWebKey,
    );
    const engineData = join(config.dataDir, "engines");
    const agent2api = new Agent2ApiAdapter(
      `http://127.0.0.1:${config.agent2api.port}`,
      agent2apiApiKey,
      // Per-model input/output/cache split is not exposed over HTTP (the only
      // endpoint that carries it pages 500 rows at a time, ~8 s per page), so
      // the adapter reads this file `readOnly` for the usage board.
      join(engineData, "agent2api", "agent2api.db"),
    );
    logger.info(
      "platform",
      `engines loopback ports: magpie ${config.magpie.gatewayPort}/${config.magpie.webPort}, agent2api ${config.agent2api.port}`,
    );

    const supervisor = new Supervisor(config.logsDir, (level, scope, message) => {
      store.addEvent(level, scope, message);
      if (level === "error") logger.error(scope, message);
      else if (level === "warn") logger.warn(scope, message);
      else logger.info(scope, message);
    });
    const win = process.platform === "win32";
    const magpieBinary = join(config.enginesDir, "magpie", win ? "magpie-cli-windows-amd64.exe" : "magpie-cli-linux-amd64");
    const agent2apiBinary = join(
      config.enginesDir,
      "agent2api",
      win ? "win32" : "linux",
      "server",
      win ? "agent2api-server.exe" : "agent2api-server",
    );

    const magpieSpec: EngineSpec = {
      id: "magpie",
      title: "Magpie",
      command: magpieBinary,
      args: ["web", "--addr", `127.0.0.1:${config.magpie.webPort}`, "--no-open"],
      env: {
        MAGPIE_ADDR: `127.0.0.1:${config.magpie.gatewayPort}`,
        MAGPIE_WEB_KEY: magpieWebKey,
        XDG_CONFIG_HOME: join(engineData, "magpie", "config"),
        XDG_CACHE_HOME: join(engineData, "magpie", "cache"),
      },
      healthUrl: `http://127.0.0.1:${config.magpie.gatewayPort}/api/hello`,
      healthTimeoutMs: 4000,
      guardPorts: [config.magpie.gatewayPort, config.magpie.webPort],
    };
    const a2aUiDir = join(config.enginesDir, "agent2api", win ? "win32" : "linux", "server", "ui");
    const agent2apiSpec: EngineSpec = {
      id: "agent2api",
      title: "Agent2API",
      command: agent2apiBinary,
      args: [],
      env: {
        AGENT2API_HOST: "127.0.0.1",
        AGENT2API_PROXY_PORT: String(config.agent2api.port),
        AGENT2API_PROXY_HOME: join(engineData, "agent2api"),
        AGENT2API_PROXY_API_KEY: agent2apiApiKey,
        AGENT2API_LOG_FILE: join(config.logsDir, "agent2api-server.log"),
        ...(existsSync(a2aUiDir) ? { AGENT2API_UI_DIR: a2aUiDir } : {}),
      },
      healthUrl: `http://127.0.0.1:${config.agent2api.port}/health`,
      healthTimeoutMs: 4000,
      guardPorts: [config.agent2api.port],
    };
    supervisor.register(magpieSpec);
    supervisor.register(agent2apiSpec);

    const magpieBinarySize = existsSync(magpieBinary) ? statSync(magpieBinary).size : 0;
    // fetch-engines verifies the publisher sha256 and exact size before renaming
    // the download into place, so an existing non-empty binary is ready. A size
    // that differs from engines/manifest.json usually means magpie's built-in
    // updater swapped the binary (debt T-024) — that is not a broken install,
    // so readiness must not be gated on an exact byte count.
    const readiness: Record<"magpie" | "agent2api", string | null> = {
      magpie:
        magpieBinarySize > 0
          ? null
          : "binary missing; run npm run fetch-engines to download it",
      agent2api: existsSync(agent2apiBinary)
        ? null
        : "server binary missing; run npm run fetch-engines to download and extract the Windows server package",
    };

    const routingPolicyEnabled = (env.PLATFORM_ROUTING_POLICY ?? "on").trim().toLowerCase() !== "off";
    const expiryDays = Math.max(1, Number(env.PLATFORM_EXPIRY_PRIORITY_DAYS ?? 3) || 3);
    const intervalMs = Math.max(15_000, Number(env.PLATFORM_ROUTING_POLICY_INTERVAL_MS ?? 30_000) || 30_000);
    // `rotate` shares each model across every account that can serve it, so no
    // account sits idle; `spreadSticky=session` keeps one conversation on one
    // account, which is what makes the rotation cheap (the prefix is cached).
    const spreadRaw = (env.PLATFORM_ROUTING_SPREAD_STRATEGY ?? "rotate").trim().toLowerCase();
    const spreadStrategy: "order" | "rotate" = spreadRaw === "order" ? "order" : "rotate";
    const stickyRaw = (env.PLATFORM_ROUTING_SPREAD_STICKY ?? "session").trim().toLowerCase();
    const spreadSticky = ["off", "auto", "session", "turn"].includes(stickyRaw)
      ? (stickyRaw as "off" | "auto" | "session" | "turn")
      : "session";
    // Cross-engine cascade: share every request across both engines by default
    // so the whole fleet can take it; `failover` keeps one engine until it
    // cannot serve.
    const cascadeRaw = (env.PLATFORM_CASCADE_MODE ?? "balance").trim().toLowerCase();
    const cascadeMode: "failover" | "balance" = cascadeRaw === "failover" ? "failover" : "balance";
    // 每日推荐：默认给 5 个候选（前端至少展示 3 个），模型评估范围设上限以控制引擎压力。
    const recommendLimit = Math.max(1, Number(env.PLATFORM_RECOMMEND_LIMIT ?? 5) || 5);
    const recommendMaxModels = Math.max(1, Number(env.PLATFORM_RECOMMEND_MAX_MODELS ?? 200) || 200);
    // 推荐窗口独立于路由策略的 3 天应急窗口：太短会让大部分日子没有可烧的临期积分。
    const recommendWindowDays = Math.max(1, Number(env.PLATFORM_RECOMMEND_WINDOW_DAYS ?? 30) || 30);

    return new PlatformService(
      config,
      cascadeMode,
      store,
      logger,
      secretBox,
      supervisor,
      { magpie, agent2api },
      { magpieWebKey, agent2apiApiKey },
      sessionSecret,
      adminToken,
      readiness,
      { enabled: routingPolicyEnabled, expiryDays, intervalMs, spreadStrategy, spreadSticky },
      { expiryDays: recommendWindowDays, limit: recommendLimit, maxModels: recommendMaxModels },
    );
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.logger.info("platform", `data=${this.config.dataDir}`);
    this.store.addEvent("info", "platform", "control plane started");
    this.store.pruneGatewayDebug();
    this.debugPruneTimer = setInterval(() => {
      try {
        this.store.pruneGatewayDebug();
      } catch (error) {
        this.logger.warn("gateway", `debug log prune failed: ${(error as Error).message}`);
      }
    }, 60 * 60 * 1000);
    this.debugPruneTimer.unref();
    // 免费额度/福利监控：启动即同步一次（失败不阻塞启动），之后每天一次
    void syncBenefits(this.store, (level, message) => {
      if (level === "warn") this.logger.warn("benefits", message);
      else this.logger.info("benefits", message);
    }).catch((error: Error) => this.logger.warn("benefits", `首次同步失败：${error.message}`));
    void syncAihotDeals(this.store, (level, message) => {
      if (level === "warn") this.logger.warn("aihot", message);
      else this.logger.info("aihot", message);
    }).catch((error: Error) => this.logger.warn("aihot", `首次同步失败：${error.message}`));
    // 多源聚合：启动即拉一次（失败不阻塞），之后随 1 小时定时器刷新。
    void syncDealFeed(this.store, (level, message) => {
      if (level === "warn") this.logger.warn("deals", message);
      else this.logger.info("deals", message);
    }).catch((error: Error) => this.logger.warn("deals", `首次聚合失败：${error.message}`));
    // 活动/福利变化快，1 小时一次；失败会记进 kv，页面能看到「上次失败原因」。
    this.benefitsTimer = setInterval(() => {
      void syncBenefits(this.store, (level, message) => {
        if (level === "warn") this.logger.warn("benefits", message);
        else this.logger.info("benefits", message);
      }).catch((error: Error) => {
        this.logger.warn("benefits", `同步失败：${error.message}`);
        this.store.kvSet("benefits_sync_error", error.message);
      });
      void syncAihotDeals(this.store, (level, message) => {
        if (level === "warn") this.logger.warn("aihot", message);
        else this.logger.info("aihot", message);
      }).catch((error: Error) => {
        this.logger.warn("aihot", `同步失败：${error.message}`);
        this.store.kvSet("aihot_sync_error", error.message);
      });
      void syncDealFeed(this.store, (level, message) => {
        if (level === "warn") this.logger.warn("deals", message);
        else this.logger.info("deals", message);
      }).catch((error: Error) => this.logger.warn("deals", `聚合失败：${error.message}`));
    }, 60 * 60 * 1000);
    this.benefitsTimer.unref();
    for (const engine of this.supervisor.list()) {
      const problem = this.readiness[engine.id];
      if (problem) this.supervisor.markUnavailable(engine.id, problem);
      else void this.supervisor.start(engine.id).catch((error: Error) => this.logger.error(engine.id, error.message));
    }
    this.aggregator.start();
    this.routingPolicy.start();
    this.supervisor.onState((state) => {
      // This listener runs inside the supervisor's health interval. Persisting
      // engine state must never be able to take the control plane down: an
      // uncaught throw here becomes an unhandled rejection and kills the
      // process, which is exactly what a transient SQLITE_BUSY used to do.
      try {
        this.store.setEngineState({
          id: state.id,
          status: state.status,
          pid: state.pid,
          startedAt: state.startedAt,
          lastHealth: state.lastHealth,
          detail: state.detail,
        });
      } catch (error) {
        this.logger.warn(state.id, `无法持久化引擎状态：${(error as Error).message}`);
      }
    });
    for (const state of this.supervisor.list()) {
      this.store.setEngineState({
        id: state.id,
        status: state.status,
        pid: state.pid,
        startedAt: state.startedAt,
        lastHealth: state.lastHealth,
        detail: state.detail,
      });
    }
  }

  async stop(): Promise<void> {
    if (this.debugPruneTimer) clearInterval(this.debugPruneTimer);
    this.debugPruneTimer = null;
    if (this.benefitsTimer) clearInterval(this.benefitsTimer);
    this.benefitsTimer = null;
    this.routingPolicy.stop();
    this.aggregator.stop();
    await this.supervisor.shutdown();
    this.store.addEvent("info", "platform", "control plane stopped");
    this.store.close();
  }

  engineUiLinks(): Record<"magpie" | "agent2api", string> {
    return {
      magpie: `${this.adapters.magpie.webBase}/?k=${encodeURIComponent(this.engineKeys.magpieWebKey)}`,
      agent2api: `http://127.0.0.1:${this.config.agent2api.port}/`,
    };
  }

  /**
   * Every engine that can serve `model`, best first. Bare names are matched
   * against both catalogs so a client does not have to know which engine owns
   * a model; the ordering favours the side with more enabled accounts.
   */
  async engineCandidates(model: string): Promise<EngineCandidate[]> {
    const entries = await this.engineCatalog();
    const exact = entries.get(modelKey(model)) ?? [];
    if (exact.length === 0) return [];
    const counts: Record<EngineId, number> = { magpie: 0, agent2api: 0 };
    for (const account of this.store.listAccounts()) {
      if (account.enabled) counts[account.engine] += 1;
    }
    return orderCandidates(exact, counts, this.store.defaultEngine());
  }

  /** Normalised cross-engine catalog; cached briefly because engines change slowly. */
  private async engineCatalog(ttlMs = 60_000): Promise<Map<string, EngineCandidate[]>> {
    if (this.catalogCache && Date.now() - this.catalogCache.at < ttlMs) return this.catalogCache.entries;
    const [magpieModels, poolModels] = await Promise.all([
      this.adapters.magpie.models().catch(() => []),
      this.adapters.agent2api.models().catch(() => []),
    ]);
    const entries = new Map<string, EngineCandidate[]>();
    const add = (engine: EngineId, id: string): void => {
      const key = modelKey(catalogName(engine, id));
      const list = entries.get(key) ?? [];
      // A provider namespace can repeat a model name (e.g. two zcode entries);
      // one candidate per engine is enough, the engine picks the account.
      if (!list.some((candidate) => candidate.engine === engine)) list.push({ engine, model: id });
      entries.set(key, list);
    };
    for (const model of magpieModels) add("magpie", model.id);
    for (const model of poolModels) add("agent2api", model.id);
    this.catalogCache = { at: Date.now(), entries };
    return entries;
  }

  /** Drop the catalog cache so the next lookup sees freshly synced engines. */
  refreshEngineCatalog(): void {
    this.catalogCache = null;
  }

  /** Distinct models known across both engines (console health readout). */
  async catalogSize(): Promise<number> {
    return (await this.engineCatalog()).size;
  }

  /** How many of those models exist on BOTH engines — the cascade-able ones. */
  async sharedModelCount(): Promise<number> {
    let shared = 0;
    for (const candidates of (await this.engineCatalog()).values()) {
      if (new Set(candidates.map((candidate) => candidate.engine)).size > 1) shared += 1;
    }
    return shared;
  }

  async mergedModels(): Promise<EngineModel[]> {
    const [magpieModels, poolModels] = await Promise.all([
      this.adapters.magpie.models().catch(() => []),
      this.adapters.agent2api.models().catch(() => []),
    ]);
    return [
      ...magpieModels.map((model) => ({ ...model, id: `magpie/${model.id}` })),
      ...poolModels.map((model) => ({ ...model, id: `pool/${model.id}` })),
      ...this.voiceModels(),
    ];
  }

  /**
   * Per-model usage for both engines, merged into one ranked list.
   *
   * Cached for 30 s because the console polls it and the Agent2API side opens
   * its SQLite file: a dashboard tab left open should not re-read the engine
   * database on every refresh. Row merging lives in `mergeModelUsage`.
   */
  async modelUsage(days: number, force = false): Promise<ModelUsageSnapshot> {
    const window = Math.max(1, Math.min(Math.round(days) || 7, 365));
    const cached = this.usageCache;
    if (!force && cached && cached.days === window && Date.now() - cached.at < 30_000) return cached.snapshot;

    const [magpie, agent2api] = await Promise.all([
      this.adapters.magpie.modelUsage({ days: window }).catch(() => null),
      this.adapters.agent2api.modelUsage({ days: window }).catch(() => null),
    ]);

    const merged = mergeModelUsage([
      { engine: "magpie", models: magpie?.models ?? [], daily: magpie?.daily ?? [] },
      { engine: "agent2api", models: agent2api?.models ?? [], daily: agent2api?.daily ?? [] },
    ]);

    const snapshot: ModelUsageSnapshot = {
      windowDays: window,
      generatedAt: Date.now(),
      totals: merged.totals,
      rows: merged.rows,
      daily: merged.daily,
      notes: [magpie?.note, agent2api?.note].filter((note): note is string => Boolean(note)),
    };
    this.usageCache = { days: window, at: Date.now(), snapshot };
    return snapshot;
  }

  // ── 直连语音提供商 ────────────────────────────────────────────────────

  voicePool(): VoicePool {
    return new VoicePool(this.store, this.secrets);
  }

  /** 某个协议下第一个启用的提供商（Rime 只有一家，保留查找而非写死 id）。 */
  voiceProvider(protocolId: string) {
    return this.store.listVoiceProviders().find((provider) => provider.protocol === protocolId && provider.enabled) ?? null;
  }

  /**
   * 语音模型进 `/gw/v1/models`，工作流才能按 `kind: "audio"` 自动发现。
   *
   * 只有「启用 + 至少一把可用密钥」的提供商才展示：空密钥池的模型看起来能调，
   * 实际会 503，那种目录项比没有更糟。
   */
  voiceModels(): EngineModel[] {
    const models: EngineModel[] = [];
    for (const provider of this.store.listVoiceProviders()) {
      if (!provider.enabled) continue;
      if (!this.store.listVoiceKeys(provider.id).some((key) => key.enabled)) continue;
      const protocol = VOICE_PROTOCOLS[provider.protocol];
      if (!protocol) continue;
      for (const spec of protocol.models) {
        models.push({
          id: spec.id,
          name: spec.label,
          ownedBy: protocol.id,
          kind: "audio",
          inputModalities: ["text"],
          outputModalities: ["audio"],
        });
      }
    }
    return models;
  }

  async restartEngine(id: "magpie" | "agent2api"): Promise<void> {
    await this.supervisor.restart(id);
  }

  async startEngine(id: "magpie" | "agent2api"): Promise<void> {
    const problem = this.readiness[id];
    if (problem) throw new Error(problem);
    await this.supervisor.start(id);
  }

  async stopEngine(id: "magpie" | "agent2api"): Promise<void> {
    await this.supervisor.stop(id);
  }

  resetAdminToken(): string {
    const token = `cp_admin_${randomBytes(24).toString("base64url")}`;
    this.store.setAdminToken(token);
    writeFileSync(this.adminTokenPath, token + "\n", { encoding: "utf8", mode: 0o600 });
    this.logger.warn("security", "admin token regenerated");
    return token;
  }

  engineLogs(id: "magpie" | "agent2api", lines = 200): string[] {
    try {
      const file = this.supervisor.logPath(id);
      const content = readFileSync(file, "utf8");
      return content.split(/\r?\n/).filter(Boolean).slice(-lines);
    } catch {
      return [];
    }
  }
}

function ensureAdminToken(store: Store, dataDir: string, env: NodeJS.ProcessEnv, logger: Logger): string {
  const fromEnv = env.PLATFORM_ADMIN_TOKEN?.trim();
  if (fromEnv) {
    store.setAdminToken(fromEnv);
    return fromEnv;
  }
  const file = join(dataDir, "admin-token.txt");
  if (existsSync(file)) {
    const token = readFileSync(file, "utf8").trim();
    if (token && store.authenticate(token)?.kind === "admin") return token;
  }
  const token = `cp_admin_${randomBytes(24).toString("base64url")}`;
  store.setAdminToken(token);
  writeFileSync(file, token + "\n", { encoding: "utf8", mode: 0o600 });
  logger.info("security", `admin token written to ${file}`);
  return token;
}
