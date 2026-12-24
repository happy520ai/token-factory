import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Aggregator, Logger, SecretBox, Store, Supervisor, type EngineSpec } from "@coding-hub/core";
import { Agent2ApiAdapter, ArenaClient, MagpieAdapter, MaiaSessionStore, MAIA_MODELS, type EngineAdapter, type EngineModel } from "@coding-hub/engines";
import { mergeModelUsage, type ModelUsageDay, type ModelUsageRow, type ModelUsageTotals } from "./usage-board.js";
import type { RuntimeConfig } from "./config.js";
import { syncBenefits } from "./benefits.js";
import { syncAihotDeals } from "./aihot-deals.js";
import { syncDealFeed } from "./deal-sources.js";
import { lastCatalogSync, runCatalogSync, type CatalogSyncReport } from "./catalog-sync.js";
import { DEFAULT_EXPIRY_PRIORITY_DAYS, DEFAULT_ROUTING_PERFORMANCE, RoutingPolicy, type RoutingPolicyOptions } from "./routing-policy.js";
import { readRoutingObservations, type RoutingObservationsSnapshot } from "./routing-observations.js";
import { readMagpieObservations } from "./magpie-observations.js";
import { pruneSessionPins } from "./gateway.js";
import { PHANTHY_GATEWAY_MODELS } from "./phanthy-models.js";
import { MODEL_FALLBACK_WINDOW_MS, SAME_RELEASE_EVIDENCE_MS, providerSuggestedFallback, selectModelFallbacks, selectSameReleaseFallbacks, type ModelFallbackCandidate, type SmartRouteTier } from "./model-fallback.js";
import { SMART_ROUTE_ALIASES, SMART_ROUTE_RELIABILITY, selectSmartRouteCandidates } from "./smart-route.js";
import { MODEL_CAPABILITY_LIMIT, modelCapabilityRank, modelReleaseKey } from "./model-performance.js";
import { EngineRecoveryTracker } from "./gateway-recovery.js";
import { gatewayCandidateLoad } from "./gateway-load.js";
import { RecommendationEngine, type RecommendationOptions } from "./recommendations.js";
import { MeshEngine } from "./mesh.js";
import { VOICE_PROTOCOLS, VoicePool } from "./voice.js";
import { QuworkApi } from "./quwork-api.js";
import { QuworkManagedManager } from "./quwork-managed.js";
import { createQuworkPoolSync } from "./quwork-pool.js";
import { getQuworkClientVersion, getQuworkDeviceInfo } from "./quwork-local.js";
import { VibeClient } from "./vibe.js";
import { DoubaoCliClient } from "./doubao-cli.js";
import { MaiaAuthManager } from "./maia-auth.js";
import { BiviaClient } from "./bivia.js";
import { DumateBridge } from "./dumate.js";
import { PenguinBridge } from "./penguin.js";
import { HordeImages } from "./image-horde.js";
import { HexideImages } from "./image-hexide.js";
import { SnowCheckinManaged } from "./snow-checkin-managed.js";
import { GushHost } from "./gush-host.js";
import { gushModels } from "./gush-config.js";
import {
  isAccountModelInternalId,
  mappedAccountModels,
  publishedAccountModels,
  readAccountModelState,
  reconcileMappingGroups,
  resolveAccountModel,
} from "./account-models.js";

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

/**
 * Builds a NO_PROXY list that keeps whatever the host already exempts and adds
 * the given hosts. Node/Bun match these entries case-insensitively and accept a
 * leading dot for subdomains; duplicates are harmless but kept out anyway.
 */
function noProxyWith(...hosts: string[]): string {
  const base = (process.env.NO_PROXY ?? process.env.no_proxy ?? "localhost,127.0.0.1,::1")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const host of hosts) if (!base.includes(host)) base.push(host);
  return base.join(",");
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

interface RecentModelOutcomeSnapshot {
  recentSuccesses: EngineCandidate[];
  lastRoutedAt: ReadonlyMap<string, number>;
  isUnreliable: (candidate: EngineCandidate) => boolean;
  reliability: (candidate: EngineCandidate) => number;
  provenPromptTokens: (candidate: EngineCandidate) => number | null;
}

interface EngineCatalogSnapshot {
  at: number;
  entries: Map<string, EngineCandidate[]>;
  releases: Map<string, EngineCandidate[]>;
}

interface EngineCatalogLoad {
  generation: number;
  promise: Promise<EngineCatalogSnapshot>;
}

const SMART_ROUTE_ELIGIBILITY_INITIAL_DELAY_MS = 30_000;
const SMART_ROUTE_ELIGIBILITY_REFRESH_INTERVAL_MS = 30_000;

export class PlatformService {
  readonly store: Store;
  readonly logger: Logger;
  readonly supervisor: Supervisor;
  readonly secrets: SecretBox;
  readonly adapters: { magpie: MagpieAdapter; agent2api: Agent2ApiAdapter };
  /** Direct Arena evaluation client. Not an engine: no supervisor, keys or failover. */
  readonly arenaClient: ArenaClient;
  /** MAIA account login + encrypted refresh-token persistence. */
  readonly maiaAuth: MaiaAuthManager;
  /** Live access-token clients exposed to the MAIA gateway. */
  readonly maiaSessions: MaiaSessionStore;
  readonly vibeClient: VibeClient | null;
  /** 豆包工作官方 CLI 的文本入口；与 Vibe 同属显式命名空间，不参加引擎接力。 */
  readonly doubaoCliClient: DoubaoCliClient | null;
  readonly gushHost: GushHost;
  readonly hordeImages: HordeImages;
  /** Direct image provider (Hexide): not an engine, no supervisor, no failover. */
  readonly hexideImages: HexideImages;
  readonly aggregator: Aggregator;
  readonly engineKeys: PlatformSecrets;
  readonly sessionSecret: string;
  readonly adminToken: string;
  readonly adminTokenPath: string;
  readonly readiness: Record<"magpie" | "agent2api", string | null>;
  readonly routingPolicy: RoutingPolicy;
  readonly recommendationEngine: RecommendationEngine;
  readonly mesh: MeshEngine;
  readonly quworkApi: QuworkApi;
  readonly quworkManaged: QuworkManagedManager;
  readonly snowCheckinManaged: SnowCheckinManaged;
  readonly dumateBridge: DumateBridge;
  readonly penguinBridge: PenguinBridge;
  private started = false;
  private debugPruneTimer: NodeJS.Timeout | null = null;
  private benefitsTimer: NodeJS.Timeout | null = null;
  private smartRouteEligibilityTimer: NodeJS.Timeout | null = null;
  private smartRouteEligibilityBootTimer: NodeJS.Timeout | null = null;
  /** Daily catalog sync round: interval timer plus the one-shot boot check. */
  private catalogSyncTimer: NodeJS.Timeout | null = null;
  private catalogSyncBootTimer: NodeJS.Timeout | null = null;
  private catalogSyncRunning = false;
  /** Normalised model catalog across both engines, refreshed lazily. */
  private catalogCache: EngineCatalogSnapshot | null = null;
  /** In-flight catalog read tied to the generation that requested it. */
  private catalogLoad: EngineCatalogLoad | null = null;
  /** Manual/daily refreshes fence off older catalog reads before they can publish. */
  private catalogGeneration = 0;
  /** Per-model usage board; see `modelUsage`. */
  private usageCache: { days: number; at: number; snapshot: ModelUsageSnapshot } | null = null;
  /** Share passive model speeds across recommendation and failure bursts. */
  private modelSpeedCache: { at: number; windowMs: number; snapshot: RoutingObservationsSnapshot } | null = null;
  private magpieSpeedCache: { at: number; snapshot: RoutingObservationsSnapshot } | null = null;
  /** Reuse the SQLite outcome snapshot briefly so request-time scoring stays cheap. */
  private modelOutcomeCache: { at: number; windowMs: number; snapshot: RecentModelOutcomeSnapshot } | null = null;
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
  private readonly engineRecovery = new EngineRecoveryTracker();

  noteEngineFailure(key: string, engine: EngineId): void {
    this.engineRecovery.noteFailure(key, engine);
  }

  enginePenalized(key: string, engine: EngineId): boolean {
    return this.engineRecovery.penalized(key, engine);
  }

  engineRecoveryPenalty(key: string, engine: EngineId): number {
    return this.engineRecovery.penalty(key, engine);
  }

  beginEngineRecoveryProbe(key: string, engine: EngineId): boolean {
    return this.engineRecovery.beginProbe(key, engine);
  }

  releaseEngineRecoveryProbe(key: string, engine: EngineId): void {
    this.engineRecovery.releaseProbe(key, engine);
  }

  noteEngineSuccess(key: string, engine: EngineId): void {
    this.engineRecovery.noteSuccess(key, engine);
  }

  private constructor(
    readonly config: RuntimeConfig,
    cascadeMode: "failover" | "balance",
    store: Store,
    logger: Logger,
    secretBox: SecretBox,
    supervisor: Supervisor,
    adapters: { magpie: MagpieAdapter; agent2api: Agent2ApiAdapter },
    arenaClient: ArenaClient,
    maiaAuth: MaiaAuthManager,
    maiaSessions: MaiaSessionStore,
    vibeClient: VibeClient | null,
    doubaoCliClient: DoubaoCliClient | null,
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
    this.snowCheckinManaged = new SnowCheckinManaged(store, secretBox, join(config.dataDir, "snow-checkin.lock"));
    this.arenaClient = arenaClient;
    this.maiaAuth = maiaAuth;
    this.maiaSessions = maiaSessions;
    this.vibeClient = vibeClient;
    this.doubaoCliClient = doubaoCliClient;
    this.gushHost = new GushHost({
      binary: config.gush?.binary ?? "",
      authPath: config.gush?.authPath ?? "",
      workspaceRoot: config.gush?.workspace ?? join(config.dataDir, "gush-workspace"),
      model: config.gush?.model ?? "gemini-4-neon",
      upstreamBaseUrl: config.gush?.upstreamBaseUrl,
      maxSessionsPerOwner: Number(process.env.PLATFORM_GUSH_MAX_SESSIONS ?? 4) || 4,
      idleMinutes: Number(process.env.PLATFORM_GUSH_IDLE_MINUTES ?? 30) || 30,
      logger: { info: (channel, message) => logger.info(channel, message), warn: (channel, message) => logger.warn(channel, message) },
    });
    this.hordeImages = new HordeImages({ store, secrets: secretBox, dataDir: config.dataDir,
      onTerminal: (job) => store.recordGatewayRequest({ ...job, engine: "direct", stream: false }),
    });
    this.hexideImages = new HexideImages({ store, secrets: secretBox, dataDir: config.dataDir });
    this.dumateBridge = new DumateBridge(store, secretBox, adapters.magpie, `http://127.0.0.1:${config.port}/gw/dumate/v1`);
    this.penguinBridge = new PenguinBridge(store, secretBox, adapters.magpie, `http://127.0.0.1:${config.port}/gw/penguin/v1`);
    this.engineKeys = engineKeys;
    this.sessionSecret = sessionSecret;
    this.aggregator = new Aggregator(store, [adapters.magpie, adapters.agent2api], logger);
    this.quworkApi = new QuworkApi({ device: getQuworkDeviceInfo, version: getQuworkClientVersion });
    const syncQuwork = createQuworkPoolSync({
      baseUrl: adapters.agent2api.gatewayBase,
      apiKey: engineKeys.agent2apiApiKey,
    });
    this.quworkManaged = new QuworkManagedManager({
      store,
      secrets: secretBox,
      refresh: (session, signal) => this.quworkApi.refresh(session, signal),
      dailyCheckin: (session, signal) => this.quworkApi.dailyCheckin(session, signal),
      sync: async (session, name) => {
        const result = await syncQuwork(session, name);
        this.refreshEngineCatalog();
        // 池已落库后，快照失败不能令成功的账号被判为续期失败。
        try { await this.aggregator.tick(); } catch { logger.warn("quwork", "account_synced_snapshot_pending"); }
        return result;
      },
      log: (message) => logger.warn("quwork", message),
    });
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
        preferredAccountId: store.kvGetJson<string | null>("routing:preferredAccountId", null),
        savePreferredAccount: (accountId) => store.kvSetJson("routing:preferredAccountId", accountId),
        // Scope the sweep to what the client actually calls. The engine exposes
        // ~880 models but accepts only 500 per-model profiles; without a bound
        // the sweep retried the overflow on every tick.
        trackedModels: () => store.modelsWithTraffic("agent2api", 30 * 24 * 60 * 60 * 1000, 400),
        observations: (windowMs) => readRoutingObservations(
          join(config.dataDir, "engines", "agent2api", "agent2api.db"), windowMs,
        ),
      },
    );
    this.recommendationEngine = new RecommendationEngine(
      adapters.agent2api,
      (level, message) => {
        store.addEvent(level, "recommendations", message);
        if (level === "warn") logger.warn("recommendations", message);
        else logger.info("recommendations", message);
      },
      {
        ...recommendationOptions,
        trackedModels: () => store.modelsWithTraffic("agent2api", 30 * 24 * 60 * 60 * 1000, 400),
        observations: (windowMs) => this.modelSpeedObservations(Date.now(), windowMs),
      },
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
    const vibeClient = VibeClient.fromEnv(env);
    const doubaoCliClient = DoubaoCliClient.fromEnv(env);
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
    // Arena is a direct upstream, not a supervised engine. Session materials
    // (cookie/cx/recaptcha) are never stored here — the caller sends them per
    // request. Only non-secret transport limits come from config.
    const arenaClient = new ArenaClient({
      ...(config.arena.baseUrl ? { baseUrl: config.arena.baseUrl } : {}),
      ...(config.arena.timeoutMs !== undefined ? { timeoutMs: config.arena.timeoutMs } : {}),
      ...(config.arena.maxResponseBytes !== undefined ? { maxResponseBytes: config.arena.maxResponseBytes } : {}),
      ...(config.arena.maxLineLength !== undefined ? { maxLineLength: config.arena.maxLineLength } : {}),
    });
    const maiaSessions = new MaiaSessionStore();
    const maiaAuth = new MaiaAuthManager(store, secretBox, maiaSessions);
    logger.info(
      "platform",
      `engines loopback ports: magpie ${config.magpie.gatewayPort}/${config.magpie.webPort}, agent2api ${config.agent2api.port}; arena ${arenaClient.baseUrl}`,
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
        // 星驰 must not ride the host's v2rayN proxy: its node cuts long HTTP/2
        // streams after ~20 s (measured 2026-11-26 — proxied streams died with
        // "Upstream HTTP/2 stream failed" at 21 s, while direct ones completed
        // 132–150 s / ~850 KB). Everything else keeps the host proxy, so the
        // overseas fetches that need it are unaffected.
        NO_PROXY: noProxyWith("xingchiapi.com", ".xingchiapi.com"),
        no_proxy: noProxyWith("xingchiapi.com", ".xingchiapi.com"),
      },
      healthUrl: `http://127.0.0.1:${config.magpie.gatewayPort}/api/hello`,
      // Magpie stalls 30–40 s per request when its catalog filelock contends
      // (measured 2026-11-26 19:20: requests "held 40 s before routing"), and a
      // 4 s probe then killed a busy-but-alive engine, which is what turned
      // routine stalls into `fetch failed` windows for every in-flight turn.
      healthTimeoutMs: 15_000,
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
      // Same lesson as magpie above: this engine legitimately needs 8-11 s on
      // its accounts/usage endpoints (129 accounts), and a 4 s probe failed every
      // cycle while it was busy — the log is full of `health probe failed`.
      // Probe patience must exceed the engine's worst honest response time.
      healthTimeoutMs: 15_000,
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
    const expiryDays = Math.max(1, Number(env.PLATFORM_EXPIRY_PRIORITY_DAYS ?? DEFAULT_EXPIRY_PRIORITY_DAYS) || DEFAULT_EXPIRY_PRIORITY_DAYS);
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
    // 推荐窗口独立于路由策略的 7 天优先窗口：太短会让大部分日子没有可烧的临期积分。
    const recommendWindowDays = Math.max(1, Number(env.PLATFORM_RECOMMEND_WINDOW_DAYS ?? 30) || 30);

    return new PlatformService(
      config,
      cascadeMode,
      store,
      logger,
      secretBox,
      supervisor,
      { magpie, agent2api },
      arenaClient,
      maiaAuth,
      maiaSessions,
      vibeClient,
      doubaoCliClient,
      { magpieWebKey, agent2apiApiKey },
      sessionSecret,
      adminToken,
      readiness,
      {
        enabled: routingPolicyEnabled, expiryDays, intervalMs, spreadStrategy, spreadSticky,
        creditMaxAgeMs: Number(env.PLATFORM_ROUTING_CREDIT_MAX_AGE_HOURS ?? 24) * 60 * 60 * 1000,
        queueConcurrency: Number(env.PLATFORM_ROUTING_QUEUE_CONCURRENCY ?? 4),
        performance: {
          windowMs: Number(env.PLATFORM_ROUTING_PERFORMANCE_WINDOW_HOURS ?? 24) * 60 * 60 * 1000,
          minSamples: Number(env.PLATFORM_ROUTING_MIN_SAMPLES ?? 5),
          minSuccessRate: Number(env.PLATFORM_ROUTING_MIN_SUCCESS_RATE ?? 0.8),
          maxFirstResponseMs: Number(env.PLATFORM_ROUTING_MAX_FIRST_RESPONSE_MS ?? 15_000),
          minTokensPerSecond: Number(env.PLATFORM_ROUTING_MIN_TOKENS_PER_SECOND ?? DEFAULT_ROUTING_PERFORMANCE.minTokensPerSecond),
        },
      },
      { expiryDays: recommendWindowDays, limit: recommendLimit, maxModels: recommendMaxModels,
        creditMaxAgeMs: Number(env.PLATFORM_ROUTING_CREDIT_MAX_AGE_HOURS ?? 24) * 60 * 60 * 1000 },
    );
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.logger.info("platform", `data=${this.config.dataDir}`);
    this.store.addEvent("info", "platform", "control plane started");
    // The engine needs about a minute to answer the first routing-group read
    // (account-model catalog); start it now, and again in case the engine was
    // not listening yet, so the first page does not wait for it.
    this.adapters.agent2api.warmRoutingGroups();
    for (const delay of [45_000, 150_000]) {
      setTimeout(() => this.adapters.agent2api.warmRoutingGroups(), delay).unref?.();
    }
    // 引擎里的映射组与登记对账（兜住「写到一半中断」留下的不一致）：等第一次
    // 目录读回来再做；成员没变时不会写引擎。
    setTimeout(() => {
      reconcileMappingGroups(this)
        .then((result) => {
          if (result.failed.length > 0) {
            this.logger.warn("account-models", `映射组对账：${result.checked} 个模型里 ${result.failed.length} 个没对齐（下次启动再试）：${result.failed.join("；")}`);
            return;
          }
          this.logger.info("account-models", `映射组对账完成：${result.checked} 个模型`);
        })
        .catch((error) => this.logger.warn("account-models", `映射组对账失败：${(error as Error).message}`));
    }, 20_000).unref?.();
    await this.maiaAuth.initialize();
    this.store.pruneGatewayDebug();
    const prunePins = (): void => {
      try {
        pruneSessionPins(this.store.db);
      } catch (error) {
        this.logger.warn("gateway", `smart-route pin prune failed: ${(error as Error).message}`);
      }
    };
    prunePins();
    this.debugPruneTimer = setInterval(() => {
      try {
        this.store.pruneGatewayDebug();
      } catch (error) {
        this.logger.warn("gateway", `debug log prune failed: ${(error as Error).message}`);
      }
      prunePins();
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
    this.quworkManaged.start();
    this.routingPolicy.start();
    this.scheduleSmartRouteEligibilityRefresh();
    this.startCatalogSyncLoop();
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
    this.vibeClient?.close();
    this.doubaoCliClient?.close();
    this.gushHost.close();
    this.maiaAuth.close();
    if (this.debugPruneTimer) clearInterval(this.debugPruneTimer);
    this.debugPruneTimer = null;
    if (this.benefitsTimer) clearInterval(this.benefitsTimer);
    this.benefitsTimer = null;
    if (this.smartRouteEligibilityTimer) clearInterval(this.smartRouteEligibilityTimer);
    this.smartRouteEligibilityTimer = null;
    if (this.smartRouteEligibilityBootTimer) clearTimeout(this.smartRouteEligibilityBootTimer);
    this.smartRouteEligibilityBootTimer = null;
    if (this.catalogSyncTimer) clearInterval(this.catalogSyncTimer);
    this.catalogSyncTimer = null;
    if (this.catalogSyncBootTimer) clearTimeout(this.catalogSyncBootTimer);
    this.catalogSyncBootTimer = null;
    this.routingPolicy.stop();
    await this.quworkManaged.stop();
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
    const publication = resolveAccountModel(this.store, model);
    if (publication) {
      if (!publication.enabled) return [];
      return [{ engine: publication.engine, model: publication.engine === "agent2api" ? publication.alias : publication.model }];
    }
    const catalog = await this.engineCatalog();
    // The exact name wins on each engine: a client asking for
    // `casa-gpt-6.2-sol` must reach that relay, not another relay of the same
    // release. Only an engine without an exact entry falls back to the first
    // same-release entry (`zcode/gpt-6.2-sol` for `casa-gpt-6.2-sol`).
    const exact = [...(catalog.entries.get(modelKey(model)) ?? [])];
    for (const candidate of catalog.releases.get(modelKey(modelReleaseKey(model))) ?? []) {
      if (!exact.some((entry) => entry.engine === candidate.engine)) exact.push(candidate);
    }
    if (exact.length === 0) return [];
    const counts: Record<EngineId, number> = { magpie: 0, agent2api: 0 };
    for (const account of this.store.listAccounts()) {
      if (account.enabled) counts[account.engine] += 1;
    }
    return orderCandidates(exact, counts, this.store.defaultEngine());
  }

  private scheduleSmartRouteEligibilityRefresh(): void {
    if (this.smartRouteEligibilityBootTimer || this.smartRouteEligibilityTimer) return;
    this.smartRouteEligibilityBootTimer = setTimeout(() => {
      this.smartRouteEligibilityBootTimer = null;
      this.refreshSmartRouteEligibility();
      this.smartRouteEligibilityTimer = setInterval(
        () => this.refreshSmartRouteEligibility(),
        SMART_ROUTE_ELIGIBILITY_REFRESH_INTERVAL_MS,
      );
      this.smartRouteEligibilityTimer.unref();
    }, SMART_ROUTE_ELIGIBILITY_INITIAL_DELAY_MS);
    this.smartRouteEligibilityBootTimer.unref();
  }

  /**
   * Keep Agent2API telemetry scoped to fresh, currently usable accounts without
   * coupling gateway-only deployments to the recommendations page. This is a
   * passive, bounded background queue sweep; request-time ranking never waits.
   */
  private refreshSmartRouteEligibility(): void {
    const observations = this.modelSpeedObservations(Date.now());
    if (!observations.available) return;
    const byModel = new Map<string, { model: string; rank: number; lastUsedAt: number; samples: number }>();
    for (const row of observations.rows) {
      const model = row.model.trim();
      const rank = modelCapabilityRank(model);
      if (!model || rank === null || row.lastUsedAt === null) continue;
      const key = model.toLowerCase();
      const current = byModel.get(key);
      const samples = row.speedSamples + row.firstResponseSamples +
        (row.longPromptSamples ?? 0) + (row.cachedPromptSamples ?? 0);
      if (current) {
        current.lastUsedAt = Math.max(current.lastUsedAt, row.lastUsedAt);
        current.samples += samples;
      } else {
        byModel.set(key, { model, rank, lastUsedAt: row.lastUsedAt, samples });
      }
    }
    const models = [...byModel.values()]
      .sort((left, right) => right.lastUsedAt - left.lastUsedAt || right.samples - left.samples ||
        left.rank - right.rank || left.model.localeCompare(right.model))
      .slice(0, MODEL_CAPABILITY_LIMIT)
      .map(({ model }) => model);
    if (!models.length) return;
    void this.recommendationEngine.refreshEligibility(models).catch((error: unknown) => {
      this.logger.warn("recommendations", `smart-route eligibility refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private modelSpeedObservations(now = Date.now(), windowMs = MODEL_FALLBACK_WINDOW_MS): RoutingObservationsSnapshot {
    const boundedWindowMs = Math.max(1, windowMs);
    if (this.modelSpeedCache && this.modelSpeedCache.windowMs === boundedWindowMs && now >= this.modelSpeedCache.at && now - this.modelSpeedCache.at < 30_000) {
      return this.modelSpeedCache.snapshot;
    }
    const snapshot = readRoutingObservations(
      join(this.config.dataDir, "engines", "agent2api", "agent2api.db"), boundedWindowMs, now,
    );
    this.modelSpeedCache = { at: now, windowMs: boundedWindowMs, snapshot };
    return snapshot;
  }

  /**
   * Magpie's own per-request log (`usage.jsonl`), aggregated per Magpie model
   * id. Read-only, tail-bounded, cached 30 s like the Agent2API reader.
   */
  private magpieSpeedObservations(now = Date.now()): RoutingObservationsSnapshot {
    if (this.magpieSpeedCache && now >= this.magpieSpeedCache.at && now - this.magpieSpeedCache.at < 30_000) {
      return this.magpieSpeedCache.snapshot;
    }
    const snapshot = readMagpieObservations(
      join(this.config.dataDir, "engines", "magpie", "config", "magpie", "usage.jsonl"), MODEL_FALLBACK_WINDOW_MS, now,
    );
    this.magpieSpeedCache = { at: now, snapshot };
    return snapshot;
  }

  /**
   * Final outcomes of the last 24 h per engine/model pair, read once per
   * selection. `recentSuccesses` is the evidence smart-route and model
   * fallback require; `isUnreliable` flags pairs whose clients mostly saw
   * failures (measured 2026-12-01: casa-gpt-6.2-astra 2980/4071 = 73 %).
   * Availability failures count against a pair (5xx, auth, balance, rate
   * limit, missing model); client-shaped 400/413 and cancellations do not.
   * `provenPromptTokens` is the largest prompt (input + cache read tokens) a
   * pair answered with 2xx; failed rows carry no usage, so it measures what
   * fits, never what failed.
   */
  private recentModelOutcomes(now: number, windowMs = MODEL_FALLBACK_WINDOW_MS): RecentModelOutcomeSnapshot {
    const boundedWindowMs = Math.max(1, windowMs);
    const cached = this.modelOutcomeCache;
    if (cached && cached.windowMs === boundedWindowMs && now >= cached.at && now - cached.at < 1_000) {
      return cached.snapshot;
    }
    const rows = this.store.db.prepare(
      "SELECT engine, model, " +
      "SUM(CASE WHEN status >= 200 AND status < 300 THEN 1 ELSE 0 END) AS ok, " +
      "SUM(CASE WHEN status >= 500 OR status IN (401, 402, 403, 404, 408, 429) THEN 1 ELSE 0 END) AS failed, " +
      "MAX(CASE WHEN status >= 200 AND status < 300 THEN ts END) AS last_ok, " +
      "MAX(CASE WHEN status >= 200 AND status < 300 AND (input_tokens IS NOT NULL OR cache_read_tokens IS NOT NULL) " +
      "THEN COALESCE(input_tokens, 0) + COALESCE(cache_read_tokens, 0) END) AS max_prompt " +
      "FROM gateway_requests WHERE ts >= ? AND ts <= ? AND model <> '' GROUP BY engine, model",
    ).all(now - boundedWindowMs, now) as unknown as Array<{
      engine: EngineId; model: string; ok: number; failed: number; last_ok: number | null; max_prompt: number | null;
    }>;
    const recentSuccesses = rows
      .filter((row) => row.ok > 0 && row.last_ok !== null)
      .sort((left, right) => right.last_ok! - left.last_ok!)
      .map(({ engine, model }) => ({ engine, model }));
    const routedRows = this.store.db.prepare(
      "SELECT engine, model, MAX(ts) AS last_routed_at " +
      "FROM gateway_requests WHERE ts <= ? AND model <> '' GROUP BY engine, model",
    ).all(now) as unknown as Array<{ engine: EngineId; model: string; last_routed_at: number }>;
    const lastRoutedAt = new Map(routedRows.map((row) => [
      JSON.stringify([row.engine, row.model]), row.last_routed_at,
    ]));
    const unreliable = new Set(rows
      .filter((row) => row.ok + row.failed >= SMART_ROUTE_RELIABILITY.minSamples &&
        row.ok / (row.ok + row.failed) < SMART_ROUTE_RELIABILITY.minSuccessRate)
      .map((row) => JSON.stringify([row.engine, row.model])));
    const reliability = new Map(rows.map((row) => [
      JSON.stringify([row.engine, row.model]),
      (row.ok + 4) / (row.ok + row.failed + 5),
    ]));
    const proven = new Map(rows
      .filter((row) => row.max_prompt !== null && row.max_prompt > 0)
      .map((row) => [JSON.stringify([row.engine, row.model]), row.max_prompt!]));
    const snapshot: RecentModelOutcomeSnapshot = {
      recentSuccesses,
      lastRoutedAt,
      isUnreliable: (candidate) => unreliable.has(JSON.stringify([candidate.engine, candidate.model])),
      reliability: (candidate) => reliability.get(JSON.stringify([candidate.engine, candidate.model])) ?? 0.8,
      provenPromptTokens: (candidate) => proven.get(JSON.stringify([candidate.engine, candidate.model])) ?? null,
    };
    this.modelOutcomeCache = { at: now, windowMs: boundedWindowMs, snapshot };
    return snapshot;
  }

  private isPenalizedCandidate(candidate: EngineCandidate): boolean {
    return this.enginePenalized(modelKey(catalogName(candidate.engine, candidate.model)), candidate.engine);
  }

  /** Built-in dynamic alias: choose a proven release before dispatch, then retain its engine cascade. */
  async smartRouteCandidates(
    endpoint: string,
    body: Record<string, unknown> | null,
    options: {
      tier?: SmartRouteTier;
      /** The pair this conversation already used; kept while still eligible. */
      pinned?: EngineCandidate | null;
      isContextCapped?: (candidate: EngineCandidate) => boolean;
      /** Estimated prompt size of this request; see `estimatePromptTokens`. */
      promptTokens?: number;
      /** Reserve the selected exact pair before yielding to same-release lookup. */
      reservePreferred?: (candidate: EngineCandidate) => void;
    } = {},
  ): Promise<EngineCandidate[]> {
    const now = Date.now();
    const outcomes = this.recentModelOutcomes(now);
    const ranked = selectSmartRouteCandidates({
      endpoint,
      body,
      catalog: await this.catalogPairs(),
      recentSuccesses: outcomes.recentSuccesses,
      lastRoutedAt: outcomes.lastRoutedAt,
      recommendations: this.recommendationEngine.cachedSnapshot(),
      observations: this.modelSpeedObservations(now).rows,
      magpieObservations: this.magpieSpeedObservations(now).rows,
      isPenalized: (candidate) => this.isPenalizedCandidate(candidate),
      observationAccountIds: (candidate) => candidate.engine === "agent2api"
        ? this.recommendationEngine.eligibleAccountIds(candidate.model, now)
        : undefined,
      activeLoad: (candidate) => gatewayCandidateLoad(this, candidate),
      recoveryPenalty: (candidate) => this.engineRecoveryPenalty(
        modelKey(catalogName(candidate.engine, candidate.model)), candidate.engine,
      ),
      reliability: outcomes.reliability,
      isUnreliable: outcomes.isUnreliable,
      isContextCapped: options.isContextCapped,
      promptTokens: options.promptTokens,
      provenPromptTokens: outcomes.provenPromptTokens,
      pinned: options.pinned,
      tier: options.tier,
      now,
    });
    const preferred = ranked[0];
    if (!preferred) return [];
    // This callback is deliberately before the next await. Node's request
    // handlers run synchronously until yielding, so the next independent
    // conversation sees this exact model reservation in its score.
    options.reservePreferred?.(preferred);
    const peerOrder = new Map(ranked.map((candidate, index) => [
      JSON.stringify([candidate.engine, candidate.model]), index,
    ]));
    const peers = await this.engineCandidates(catalogName(preferred.engine, preferred.model));
    const sameRelease = peers.filter((candidate) =>
      (candidate.engine !== preferred.engine || candidate.model !== preferred.model) &&
      !this.isPenalizedCandidate(candidate),
    );
    sameRelease.sort((left, right) =>
      (peerOrder.get(JSON.stringify([left.engine, left.model])) ?? Number.MAX_SAFE_INTEGER) -
      (peerOrder.get(JSON.stringify([right.engine, right.model])) ?? Number.MAX_SAFE_INTEGER),
    );
    return [preferred, ...sameRelease];
  }

  /**
   * The same release on other relays/engines, for a request whose resolved
   * pair just failed. Evidence spans a week (relays used only occasionally
   * still count); reliability and size fit use the usual 24 h window.
   */
  async sameReleaseFallbackCandidates(
    original: EngineCandidate,
    endpoint: string,
    body: Record<string, unknown> | null,
    options: { smartRoute?: boolean; promptTokens?: number } = {},
  ): Promise<ModelFallbackCandidate[]> {
    const now = Date.now();
    const recent = this.recentModelOutcomes(now);
    const week = this.recentModelOutcomes(now, SAME_RELEASE_EVIDENCE_MS);
    return selectSameReleaseFallbacks({
      original,
      endpoint,
      body,
      catalog: await this.catalogPairs(),
      recentSuccesses: week.recentSuccesses,
      isPenalized: (candidate) => this.isPenalizedCandidate(candidate),
      isUnreliable: recent.isUnreliable,
      promptTokens: options.promptTokens,
      provenPromptTokens: week.provenPromptTokens,
      smartRoute: options.smartRoute,
    });
  }

  /** A provider's explicit pause notice may name a same-provider replacement. */
  async providerSuggestedModelFallback(
    original: EngineCandidate,
    suggestedModel: string,
  ): Promise<ModelFallbackCandidate | null> {
    return providerSuggestedFallback(
      original,
      suggestedModel,
      await this.catalogPairs(),
      (candidate) => this.isPenalizedCandidate(candidate),
    );
  }

  /** Bounded, evidence-backed alternatives; only consulted after the original model fails. */
  async modelFallbackCandidates(
    model: string,
    endpoint: string,
    body: Record<string, unknown> | null,
    options: { smartRoute?: boolean; tier?: SmartRouteTier; promptTokens?: number } = {},
  ): Promise<ModelFallbackCandidate[]> {
    const now = Date.now();
    const outcomes = this.recentModelOutcomes(now);
    return selectModelFallbacks({
      requestedModel: model,
      endpoint,
      body,
      catalog: await this.catalogPairs(),
      recentSuccesses: outcomes.recentSuccesses,
      recommendations: this.recommendationEngine.cachedSnapshot(),
      observations: this.modelSpeedObservations(now).rows,
      magpieObservations: this.magpieSpeedObservations(now).rows,
      // Penalized pairs must be gone before the two-slot cut: filtering after
      // the slice let two penalized candidates eat both slots, so the list came
      // back empty even when a healthy third model existed.
      isPenalized: (candidate) => this.isPenalizedCandidate(candidate),
      isUnreliable: outcomes.isUnreliable,
      promptTokens: options.promptTokens,
      provenPromptTokens: outcomes.provenPromptTokens,
      smartRoute: options.smartRoute,
      tier: options.tier,
      now,
    });
  }

  /** Normalised cross-engine catalog; cached briefly because engines change slowly. */
  private async engineCatalog(ttlMs = 60_000): Promise<EngineCatalogSnapshot> {
    for (;;) {
      const now = Date.now();
      const cached = this.catalogCache;
      const age = cached ? now - cached.at : Infinity;
      if (cached && age >= 0 && age < ttlMs) return cached;

      const generation = this.catalogGeneration ?? 0;
      let load = this.catalogLoad;
      if (!load || load.generation !== generation) {
        let promise!: Promise<EngineCatalogSnapshot>;
        promise = Promise.all([
          this.adapters.magpie.models().catch(() => []),
          this.adapters.agent2api.models().catch(() => []),
        ]).then(([magpieModels, poolModels]) => {
          const entries = new Map<string, EngineCandidate[]>();
          const releases = new Map<string, EngineCandidate[]>();
          const add = (engine: EngineId, id: string): void => {
            const key = modelKey(catalogName(engine, id));
            const list = entries.get(key) ?? [];
            // A provider namespace can repeat a model name (e.g. two zcode entries);
            // one candidate per engine is enough, the engine picks the account.
            if (!list.some((candidate) => candidate.engine === engine)) list.push({ engine, model: id });
            entries.set(key, list);
            const release = modelKey(modelReleaseKey(catalogName(engine, id)));
            const relays = releases.get(release) ?? [];
            if (!relays.some((candidate) => candidate.engine === engine && candidate.model === id)) relays.push({ engine, model: id });
            releases.set(release, relays);
          };
          for (const model of magpieModels) add("magpie", model.id);
          for (const model of poolModels) add("agent2api", model.id);
          const snapshot = { at: Date.now(), entries, releases };
          if ((this.catalogGeneration ?? 0) === generation) this.catalogCache = snapshot;
          return snapshot;
        }).finally(() => {
          if (this.catalogLoad?.promise === promise) this.catalogLoad = null;
        });
        load = { generation, promise };
        this.catalogLoad = load;
      }

      const snapshot = await load.promise;
      // A refresh can invalidate this read while the engines are in flight.
      // Never return or cache an older generation after that boundary.
      if ((this.catalogGeneration ?? 0) === generation) return snapshot;
    }
  }

  /** Every engine/model pair in both catalogs, each relay listed once. */
  private async catalogPairs(): Promise<EngineCandidate[]> {
    const catalog = await this.engineCatalog();
    return [...catalog.releases.values()].flat();
  }

  /** Drop the catalog cache so the next lookup sees freshly synced engines. */
  refreshEngineCatalog(): void {
    this.catalogGeneration = (this.catalogGeneration ?? 0) + 1;
    this.catalogCache = null;
    this.routingPolicy.invalidate();
  }

  /** Last catalog-sync ledger written by the daily round (null = never ran). */
  catalogSyncState(): CatalogSyncReport | null {
    return lastCatalogSync(this.store);
  }

  /** True while a round is in flight; the route uses it to answer 409. */
  get catalogSyncBusy(): boolean {
    return this.catalogSyncRunning;
  }

  /**
   * One catalog round: refresh every provider's upstream list through the
   * engine, wake the providers that have no enabled account left, then make the
   * control plane look at the new list — merged catalog, routing sweep, mesh.
   */
  async syncCatalogNow(options: { revive?: boolean } = {}): Promise<CatalogSyncReport> {
    if (this.catalogSyncRunning) throw new Error("模型目录同步已在进行中");
    this.catalogSyncRunning = true;
    try {
      const report = await runCatalogSync(this.adapters.agent2api, this.store, {
        ...options,
        log: (level, message) => {
          this.store.addEvent(level, "catalog", message);
          if (level === "warn") this.logger.warn("catalog", message);
          else this.logger.info("catalog", message);
        },
      });
      this.refreshEngineCatalog();
      this.mesh.invalidate();
      // Magpie keeps its own provider quotas; refreshing them in the same round
      // is what lets a rested key rejoin rotation without another button press.
      void this.adapters.magpie.refreshQuotas().catch(() => undefined);
      return report;
    } finally {
      this.catalogSyncRunning = false;
    }
  }

  /**
   * Schedules the daily round. The first check runs shortly after boot — but
   * only when the ledger is already stale, so a restart every few minutes does
   * not turn into a refresh storm against the same upstreams.
   */
  private startCatalogSyncLoop(): void {
    if (this.config.modelRefreshEnabled === false) return;
    const intervalMs = this.config.modelRefreshMs ?? 24 * 60 * 60_000;
    const run = (): void => {
      void this.syncCatalogNow().catch((error: Error) => {
        this.logger.warn("catalog", `定时同步失败：${error.message}`);
      });
    };
    const last = this.catalogSyncState()?.at ?? 0;
    this.catalogSyncBootTimer = setTimeout(() => {
      this.catalogSyncBootTimer = null;
      if (Date.now() - last >= intervalMs) run();
    }, 90_000);
    this.catalogSyncBootTimer.unref();
    this.catalogSyncTimer = setInterval(run, intervalMs);
    this.catalogSyncTimer.unref();
  }

  /** Distinct models known across both engines (console health readout). */
  async catalogSize(): Promise<number> {
    return (await this.engineCatalog()).entries.size;
  }

  /** How many of those models exist on BOTH engines — the cascade-able ones. */
  async sharedModelCount(): Promise<number> {
    let shared = 0;
    const catalog = await this.engineCatalog();
    for (const candidates of catalog.releases.values()) {
      if (new Set(candidates.map((candidate) => candidate.engine)).size > 1) shared += 1;
    }
    return shared;
  }

  async mergedModels(): Promise<EngineModel[]> {
    const [magpieModels, poolModels] = await Promise.all([
      this.adapters.magpie.models().catch(() => []),
      this.adapters.agent2api.models().catch(() => []),
    ]);
    const managedOnly = readAccountModelState(this.store).managedOnly;
    // 旧方案的发布名（每账号一个别名）要单独列出来；现行方案的映射保留原模型名，
    // 本来就在引擎目录里，这里只负责「托管模式下只留勾选过的」。
    const published = publishedAccountModels(this.store, [...magpieModels, ...poolModels]);
    const mappedKeys = new Set(mappedAccountModels(this.store).map((item) => item.key));
    const visible = (engine: "magpie" | "agent2api", model: EngineModel): boolean =>
      !managedOnly || mappedKeys.has(`${engine}|${model.id.toLowerCase()}`);
    // 引擎会把自己建的路由组（内部映射名、旧方案的账号别名）也列进目录：
    // 它们只是网关内部改写用的名字，不对外。
    const internal = (model: EngineModel): boolean => isAccountModelInternalId(model.id);
    // 登记里在映射中、但引擎目录还没列出来的模型也要出现，否则托管模式下会凭空少一个。
    const listed = new Set([...magpieModels, ...poolModels].map((model) => model.id.toLowerCase()));
    const lagging = managedOnly
      ? mappedAccountModels(this.store).filter((item) => !listed.has(item.model.toLowerCase()))
      : [];
    // MAIA 是平台自建的会话通道，账号靠登录后注册进内存。一个会话都没有时，
    // 这 22 个 maia/* 只会出现在目录里却必然报「无 MAIA 账号」，不要列。
    const maiaModels: EngineModel[] =
      this.maiaSessions.list().length > 0
        ? MAIA_MODELS.map((model) => ({
            id: `maia/${model.id}`,
            name: model.name,
            ownedBy: "maia",
            supportsReasoning: model.thinking || undefined,
            reasoningLevels: model.thinking ? ["low", "standard", "high", "maximum"] : undefined,
            kind: "chat",
            inputModalities: ["text"],
            outputModalities: ["text"],
          }))
        : [];
    return [
      ...published,
      // Built-in aliases are gateway capabilities, not upstream releases. Do
      // not advertise prices, context ceilings or reasoning support they
      // cannot guarantee across candidates. Listing is not a health probe.
      ...(managedOnly
        ? []
        : Object.keys(SMART_ROUTE_ALIASES).map((id) => ({
            id,
            name: "Smart Route",
            ownedBy: "coding-hub",
            kind: "chat",
            inputModalities: ["text"],
            outputModalities: ["text"],
          }))),
      ...magpieModels.filter((model) => visible("magpie", model)).map((model) => ({ ...model, id: `magpie/${model.id}` })),
      ...poolModels
        .filter((model) => !internal(model) && visible("agent2api", model))
        .map((model) => ({ ...model, id: `pool/${model.id}` })),
      ...lagging.map((item) => ({
        id: item.engine === "magpie" ? `magpie/${item.model}` : `pool/${item.model}`,
        name: item.model,
        ownedBy: "account-models",
        kind: "chat",
        inputModalities: ["text"],
        outputModalities: ["text"],
      })),
      ...(managedOnly
        ? []
        : [
            ...maiaModels,
            ...(this.vibeClient?.models() ?? []),
            ...(this.doubaoCliClient?.models() ?? []),
            ...gushModels(this.config.gush ?? { binary: "", authPath: "", modelsPath: "", model: "gemini-4-neon", upstreamBaseUrl: "", workspace: join(this.config.dataDir, "gush-workspace") }),
            ...PHANTHY_GATEWAY_MODELS,
            ...this.hordeImages.models(),
            ...this.hexideImages.models(),
            ...this.voiceModels(),
          ]),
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

  // ── Direct decision provider ─────────────────────────────────────────

  biviaClient(): BiviaClient {
    return new BiviaClient(this.store, this.secrets);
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
