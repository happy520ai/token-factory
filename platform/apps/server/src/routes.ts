import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { GatewayDebugSettings } from "@coding-hub/core";
import { authenticateAdmin, clearSessionCookie, createSessionToken, setSessionCookie, SESSION_COOKIE } from "./auth.js";
import { collectProviderSources, connectBenefit, connectProviderByMeta, listBenefitsWithStatus, listMagpieProviderIds, probeBenefit, refreshBenefitModels, syncBenefits } from "./benefits.js";
import { decorateDealFeed, listAihotDealsWithStatus, syncAihotDeals } from "./aihot-deals.js";
import { DEAL_SOURCES, syncDealFeed } from "./deal-sources.js";
import { enrichDeal, filterDeals } from "./deal-enrichment.js";
import { generateImage, ImageGenError } from "./image-gen.js";
import { hordeOwner, isHordeModel, HordeError } from "./image-horde.js";
import { HexideImageError, isHexideImageModel } from "./image-hexide.js";
import { listOnboardCapabilities, onboardModeFor, onboardWithToken, pollOnboard, startOnboard } from "./onboard.js";
import { importQuworkAccount, QuworkImportError } from "./quwork-onboard.js";
import { registerQuworkRoutes } from "./quwork-routes.js";
import { getQuworkCaptchaConfig, getQuworkCaptchaSdk } from "./quwork-local.js";
import { rawBody } from "./gateway.js";
import { maskKey, rimeVoiceCatalog, testVoiceKey, VOICE_PROTOCOLS } from "./voice.js";
import { registerBiviaControlRoutes } from "./bivia-routes.js";
import { registerDumateRoutes } from "./dumate-routes.js";
import { registerPenguinRoutes } from "./penguin-routes.js";
import type { PlatformService } from "./service.js";
import { RoutingPreferenceError } from "./routing-policy.js";
import { registerWorkboardRoutes } from "./workboard.js";
import { registerWorkboardModelRoutes } from "./workboard-models.js";
import { registerAccountModelRoutes } from "./account-models.js";
import { registerZcodePoolRoutes } from "./zcode-pools.js";

type EngineId = "magpie" | "agent2api";
const ENGINE_IDS = new Set<EngineId>(["magpie", "agent2api"]);

function jsonBody<T>(request: FastifyRequest): T {
  const raw = rawBody(request);
  if (!raw.length) return {} as T;
  return JSON.parse(raw.toString("utf8")) as T;
}

/**
 * 把「给 provider 挂一把 key」的请求体整理成引擎要的账号载荷。
 *
 * 引擎的账号 API 接受扁平的 `apiKey`，而 UI 的「追加一把 key」按钮也发扁平
 * 字段；早期这里只转发 `fields`，于是扁平 `apiKey` 被静默丢弃，建出来的账号
 * 没有凭据（hasApiKey:false），整把 key 白挂。两种形态都要认。
 */
export function buildAccountPayload(body: {
  provider?: string;
  name?: string;
  apiKey?: string;
  fields?: Record<string, unknown>;
}): Record<string, unknown> | null {
  const provider = body.provider?.trim();
  if (!provider) return null;
  const fields = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields)
    ? body.fields
    : {};
  const input: Record<string, unknown> = { ...fields, provider };
  const apiKey = body.apiKey?.trim();
  if (apiKey) input.apiKey = apiKey;
  if (body.name?.trim()) input.name = body.name.trim();
  return input;
}

function unauthorized(reply: FastifyReply): void {
  reply.code(401).send({ error: "unauthorized" });
}

/** Engine errors are surfaced verbatim to the admin UI; nothing is retried. */
function engineError(reply: FastifyReply, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  reply.code(502).send({ error: message });
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * 把「文件名」安全地解析成 images 目录里的绝对路径。
 *
 * 只接受纯文件名（不含分隔符、不含 `..`），解析后必须仍在 images 目录内。
 * 返回 null 表示这个请求不该被满足（目录穿越、绝对路径等）。
 */
export function resolveImageFile(dataDir: string, name: string): string | null {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  // 目录穿越的第一道闸：文件名里不许出现路径分隔符或上跳。
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) return null;
  const imagesDir = resolve(join(dataDir, "images"));
  const target = resolve(join(imagesDir, basename(trimmed)));
  // 第二道闸：解析后必须仍在 images 目录里。
  if (target !== join(imagesDir, basename(trimmed)) && !target.startsWith(imagesDir + "\\") && !target.startsWith(imagesDir + "/")) {
    return null;
  }
  return target;
}

export function requireAdmin(service: PlatformService) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!authenticateAdmin(request, service)) unauthorized(reply);
  };
}

/** Routes that require an authenticated admin; everything below is admin-only. */
export function registerControlRoutes(app: FastifyInstance, service: PlatformService): void {
  registerBiviaControlRoutes(app, service);
  registerDumateRoutes(app, service);
  registerPenguinRoutes(app, service);
  registerWorkboardRoutes(app, service);
  registerWorkboardModelRoutes(app, service);
  registerAccountModelRoutes(app, service);
  registerZcodePoolRoutes(app, service);
  registerQuworkRoutes(app, {
    api: service.quworkApi,
    manager: service.quworkManaged,
    captcha: getQuworkCaptchaConfig,
  });
  app.get("/api/onboard/quwork/captcha-sdk.js", async (_request, reply) => {
    try {
      return reply.type("application/javascript; charset=utf-8").header("cache-control", "no-store").send(await getQuworkCaptchaSdk());
    } catch {
      return reply.code(503).send({ error: "QuWork 官方验证组件不可用，请检查客户端安装" });
    }
  });
  app.post("/api/login", async (request, reply) => {
    const body = jsonBody<{ token?: string }>(request);
    const token = body.token?.trim() ?? "";
    if (!token) return reply.code(400).send({ error: "token required" });
    const found = service.store.authenticate(token);
    if (!found || found.kind !== "admin") return reply.code(401).send({ error: "invalid admin token" });
    setSessionCookie(reply, createSessionToken(service.sessionSecret));
    return { ok: true };
  });

  app.post("/api/logout", async (_request, reply) => {
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get("/api/session", async (request, reply) => {
    const principal = authenticateAdmin(request, service);
    if (!principal) return { authenticated: false };
    return {
      authenticated: true,
      via: principal.via,
      engines: service.supervisor.list().map(({ id, title, status, detail }) => ({ id, title, status, detail })),
    };
  });

  app.get("/api/status", async () => {
    const engines = service.supervisor.list().map((engine) => ({
      id: engine.id,
      title: engine.title,
      status: engine.status,
      pid: engine.pid,
      detail: engine.detail,
      restarts: engine.restarts,
      lastHealth: engine.lastHealth,
      lastError: engine.lastError,
    }));
    const summaries = {
      magpie: service.store.kvGetJson("summary:magpie", null),
      agent2api: service.store.kvGetJson("summary:agent2api", null),
    };
    const accounts = service.store.listAccounts();
    return {
      engines,
      gateway: {
        ...service.store.gatewaySummary(),
        // Cross-engine cascade behaviour and how often it had to retry.
        cascadeMode: service.cascadeMode,
        failovers: service.gatewayFailovers,
      },
      federation: {
        // Bare model names are matched against both engines; `sharedModels` are
        // the ones both sides carry and the cascade can therefore split.
        catalogModels: await service.catalogSize(),
        sharedModels: await service.sharedModelCount(),
      },
      summaries,
      accounts: {
        magpie: accounts.filter((item) => item.engine === "magpie").length,
        agent2api: accounts.filter((item) => item.engine === "agent2api").length,
      },
      tokens: service.store.listTokens().filter((token) => token.kind === "client" && !token.disabled).length,
      routes: service.store.listRoutes().length,
      defaultEngine: service.store.defaultEngine(),
      readiness: service.readiness,
      config: {
        host: service.config.host,
        port: service.config.port,
        dataDir: service.config.dataDir,
        enginesDir: service.config.enginesDir,
        adminTokenPath: service.adminTokenPath,
        ports: {
          magpieGateway: service.config.magpie.gatewayPort,
          magpieWeb: service.config.magpie.webPort,
          agent2api: service.config.agent2api.port,
        },
      },
    };
  });

  // apifuli 每日签到状态。签到由 scripts/apifuli-checkin.mjs + 计划任务 Apifuli-Checkin
  // 执行（站方签到要账号登录态，API key 类账号无法在引擎侧签到），这里只读状态文件。
  app.get("/api/apifuli/checkin", async () => {
    const statePath = join(service.config.dataDir, "apifuli-checkin-state.json");
    try {
      const raw = readFileSync(statePath, "utf8");
      const state = JSON.parse(raw) as {
        lastRunAt?: string;
        results?: Array<{
          email: string;
          ok: boolean;
          already?: boolean | null;
          reward?: number | null;
          streak?: number | null;
          error?: string | null;
        }>;
      };
      const results = state.results ?? [];
      return {
        lastRunAt: state.lastRunAt ?? null,
        accounts: results.length,
        ok: results.filter((item) => item.ok).length,
        failed: results.filter((item) => !item.ok).length,
        totalReward: results.reduce((sum, item) => sum + Number(item.reward ?? 0), 0),
        results,
      };
    } catch {
      return { lastRunAt: null, accounts: 0, ok: 0, failed: 0, totalReward: 0, results: [] };
    }
  });

  app.get("/api/routing-policy", async () => service.routingPolicy.snapshot());

  app.post("/api/routing-policy/run", async () => service.routingPolicy.runNow());

  app.post("/api/routing-policy/preferred-account", async (request, reply) => {
    let body: unknown;
    try {
      body = jsonBody<unknown>(request);
    } catch {
      return reply.code(400).send({ error: "invalid JSON" });
    }
    const accountId = body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).accountId
      : undefined;
    if (accountId !== null && (typeof accountId !== "string" || !accountId.trim())) {
      return reply.code(400).send({ error: "accountId must be a non-empty string or null" });
    }
    try {
      return await service.routingPolicy.setPreferredAccount(accountId as string | null);
    } catch (error) {
      if (error instanceof RoutingPreferenceError) return reply.code(400).send({ error: error.message });
      return engineError(reply, error);
    }
  });

  // 每日推荐：GET 走 60 秒缓存，POST 强制重算（控制台「刷新」按钮）。
  app.get("/api/recommendations", async () => service.recommendationEngine.snapshot(false));

  app.post("/api/recommendations/refresh", async () => service.recommendationEngine.snapshot(true));

  // 账号调度网：账号×模型矩阵 + 半自动建议。GET 走 60 秒缓存，refresh 强制重算；
  // apply 只执行前端勾选的动作，逐条返回结果（不自动改账号状态）。
  app.get("/api/mesh", async (request) => {
    const query = request.query as { refresh?: string };
    return service.mesh.snapshot(query.refresh === "1");
  });

  app.post("/api/mesh/refresh", async () => service.mesh.snapshot(true));

  app.get("/api/mesh/manufacture", async (request) => {
    const query = request.query as { refresh?: string };
    // 制造与福利打通：签到进度 + 还有多少家免费 provider 没接入。
    const [manufacture, benefits] = await Promise.all([
      service.mesh.manufacture(query.refresh === "1"),
      listBenefitsWithStatus(service.store, service.adapters.agent2api, service.adapters.magpie).catch(() => null),
    ]);
    return {
      ...manufacture,
      unconnectedBenefits: benefits
        ? benefits.items.filter((item) => item.poolStatus === "missing").length
        : null,
    };
  });

  app.post("/api/mesh/apply", async (request, reply) => {
    const body = jsonBody<{ ids?: unknown }>(request);
    const ids = Array.isArray(body.ids)
      ? body.ids.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    if (!ids.length) return reply.code(400).send({ error: "ids required" });
    const result = await service.mesh.apply(ids);
    await service.aggregator.tick();
    return result;
  });

  app.get("/api/usage", async (request) => {
    const query = request.query as { engine?: string; limit?: string };
    const engine = query.engine && ENGINE_IDS.has(query.engine as EngineId) ? (query.engine as EngineId) : undefined;
    return {
      daily: service.store.listUsageDaily(engine, Math.min(Number(query.limit ?? 30), 365)),
      summaries: {
        magpie: service.store.kvGetJson("summary:magpie", null),
        agent2api: service.store.kvGetJson("summary:agent2api", null),
      },
    };
  });

  /**
   * Per-model consumption board. `days` snaps to the window the engines support
   * (Magpie: today / 7 / 30 / all); the response reports the window actually
   * used in `windowDays` plus any degradation in `notes`.
   */
  app.get("/api/usage/models", async (request) => {
    const query = request.query as { days?: string; refresh?: string };
    const days = Number(query.days ?? 7);
    return service.modelUsage(Number.isFinite(days) ? days : 7, query.refresh === "1");
  });

  app.get("/api/accounts", async () => ({ accounts: service.store.listAccounts() }));

  app.get("/api/quotas", async () => ({
    magpie: service.store.kvGetJson("quotas:magpie", null),
    agent2api: service.store.kvGetJson("quotas:agent2api", null),
  }));

  // ── Agent2API account actions (proxied to the engine) ────────────────

  app.get("/api/agent2api/providers", async (_request, reply) => {
    try {
      return { providers: await service.adapters.agent2api.providerOptions() };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── 自定义提供商（密钥池托管入口：一个 provider 可挂多把 key）────────

  app.get("/api/snow/accounts", async () => ({ accounts: service.snowCheckinManaged.list() }));

  app.post("/api/snow/accounts/migrate-legacy", async (request, reply) => {
    const body = jsonBody<{ confirm?: boolean }>(request);
    if (body.confirm !== true) return reply.code(400).send({ error: "Explicit confirmation is required to import the legacy Snow file" });
    const legacyPath = service.config.snowCheckinLegacyPath;
    if (!legacyPath || !existsSync(legacyPath)) return reply.code(404).send({ error: "Configured legacy Snow credential file was not found" });
    try {
      const result = await service.snowCheckinManaged.migrateLegacyFile(legacyPath, async (userId, token) => {
        try {
          const response = await fetch("https://snow-router.com/api/user/self", {
            headers: { Authorization: `Bearer ${token}`, "New-Api-User": String(userId), Accept: "application/json" },
            signal: AbortSignal.timeout(20_000), redirect: "error",
          });
          const profile: unknown = await response.json();
          return response.ok && !!profile && typeof profile === "object" && "success" in profile && profile.success === true &&
            "data" in profile && !!profile.data && typeof profile.data === "object" && "id" in profile.data && Number(profile.data.id) === userId;
        } catch { return false; }
      });
      return { migrated: result.migrated, sourceRemoved: result.sourceRemoved, encryptedBackupRetained: true };
    } catch (error) {
      request.log.error("Snow legacy credential migration failed; source file retained");
      return reply.code(502).send({ error: error instanceof Error ? error.message : "Snow legacy migration failed" });
    }
  });

  app.post("/api/snow/accounts", async (request, reply) => {
    const body = jsonBody<{ userId?: number; label?: string; accessToken?: string; inferenceApiKey?: string }>(request);
    const userId = body.userId;
    const label = body.label?.trim();
    const accessToken = body.accessToken;
    const inferenceApiKey = body.inferenceApiKey;
    if (!Number.isSafeInteger(userId) || !userId || !label || label.length > 48 ||
        (accessToken !== undefined && typeof accessToken !== "string") ||
        (typeof accessToken === "string" && !accessToken.trim()) ||
        typeof inferenceApiKey !== "string" || !inferenceApiKey.trim()) {
      return reply.code(400).send({ error: "userId, label, accessToken, inferenceApiKey required" });
    }
    const allManaged = service.snowCheckinManaged.list();
    const existingManaged = allManaged.find((account) => account.userId === userId);
    const mayLinkLegacy = existingManaged?.providerId === "unlinked" && existingManaged.engineAccountId === "unlinked";
    if (existingManaged && !mayLinkLegacy) return reply.code(409).send({ error: "Snow account is already fully managed" });
    const existingCredential = mayLinkLegacy
      ? service.snowCheckinManaged.credentials().find((account) => account.userId === userId)
      : undefined;
    const effectiveAccessToken = existingCredential?.accessToken ?? accessToken?.trim();
    if (!effectiveAccessToken) return reply.code(400).send({ error: "A Snow access token is required for this identity" });

    // Linking an imported legacy identity must use the already-saved token; do not echo or replace it.
    if (mayLinkLegacy && existingCredential?.accessToken && accessToken?.trim() && accessToken.trim() !== existingCredential.accessToken) {
      return reply.code(409).send({ error: "Supplied access token differs from the retained legacy token; refusing replacement" });
    }
    const baseUrl = "https://snow-router.com/v1";
    const model = "claude-fable-5-2";
    let previousProviders: Array<Record<string, unknown>>;
    let previousAccounts: Array<Record<string, unknown>>;
    try {
      previousProviders = await service.adapters.agent2api.customProviders();
      previousAccounts = await service.adapters.agent2api.accountRecords();
    } catch {
      return reply.code(503).send({ error: "Agent2API account management is unavailable" });
    }
    const existingProviderMatches = previousProviders.filter((provider) => String(provider.baseUrl ?? "").replace(/\/$/, "") === baseUrl);
    if (existingProviderMatches.length > 1) return reply.code(409).send({ error: "Multiple Snow providers exist; resolve duplicates first" });
    const existingProvider = existingProviderMatches[0];
    if (existingProvider) {
      const enabledModels = (Array.isArray(existingProvider.models) ? existingProvider.models : [])
        .filter((entry) => entry !== null && typeof entry === "object" && (entry as Record<string, unknown>).enabled !== false)
        .map((entry) => String((entry as Record<string, unknown>).id ?? "")).filter(Boolean);
      if (existingProvider.name !== "Snow Router claude-fable-5-2" || enabledModels.length !== 1 || enabledModels[0] !== model) {
        return reply.code(409).send({ error: "Existing Snow provider is not exclusively restricted to claude-fable-5-2" });
      }
    }

    // Validate the Snow account identity before adding or linking an inference key.
    try {
      const response = await fetch("https://snow-router.com/api/user/self", {
        headers: { Authorization: `Bearer ${effectiveAccessToken}`, "New-Api-User": String(userId), Accept: "application/json" },
        signal: AbortSignal.timeout(20_000), redirect: "error",
      });
      const profile: unknown = await response.json();
      if (!response.ok || !profile || typeof profile !== "object" || !("success" in profile) || profile.success !== true ||
          !("data" in profile) || !profile.data || typeof profile.data !== "object" || !("id" in profile.data) || Number(profile.data.id) !== userId) {
        return reply.code(401).send({ error: "Snow access token did not authenticate the supplied userId" });
      }
    } catch {
      return reply.code(502).send({ error: "Could not verify the Snow access token" });
    }

    // Verify this key directly against the chosen model; never enumerate or probe other models.
    try {
      const response = await fetch("https://snow-router.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${inferenceApiKey.trim()}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply exactly: OK" }], max_tokens: 4, stream: false }),
        signal: AbortSignal.timeout(30_000), redirect: "error",
      });
      const result: unknown = await response.json();
      const returned = result && typeof result === "object" && "model" in result ? String(result.model) : "";
      if (!response.ok || returned !== model) return reply.code(422).send({ error: "Inference API key could not successfully call claude-fable-5-2" });
    } catch {
      return reply.code(502).send({ error: "Could not verify claude-fable-5-2 with the inference API key" });
    }

    let createdProviderId: string | null = null;
    let createdAccountId: string | null = null;
    let shouldRemoveProvider = false;
    let accountCommitted = false;
    try {
      const accountLink = existingManaged?.engineAccountId && existingManaged.engineAccountId !== "unlinked"
        ? { providerId: existingManaged.providerId, engineAccountId: existingManaged.engineAccountId }
        : await (async () => {
          const matches = previousProviders.filter((provider) => String(provider.baseUrl ?? "").replace(/\/$/, "") === baseUrl);
          if (matches.length > 1) throw new Error("Multiple Snow providers exist; resolve duplicates first");
          const providerMatch = matches[0];
          if (providerMatch) {
            const provider = providerMatch;
            createdProviderId = String(provider.id ?? "");
            if (!createdProviderId || provider.name !== "Snow Router claude-fable-5-2") {
              throw new Error("Existing Snow provider has a different name; refusing to modify it");
            }
            const enabledModels = (Array.isArray(provider.models) ? provider.models : [])
              .filter((entry) => typeof entry !== "string" && entry?.enabled !== false)
              .map((entry) => String(entry?.id ?? ""))
              .filter(Boolean);
            if (enabledModels.length !== 1 || enabledModels[0] !== model) {
              throw new Error("Existing Snow provider is not restricted to claude-fable-5-2");
            }
            const created = await service.adapters.agent2api.createAccount({
              provider: createdProviderId,
              apiKey: inferenceApiKey,
              name: `snow:${userId}:${label}`,
            });
            const returnedId = (created as Record<string, unknown>).account_id ??
              (created as Record<string, unknown>).id ??
              ((created as Record<string, unknown>).account as Record<string, unknown> | undefined)?.account_id ??
              ((created as Record<string, unknown>).account as Record<string, unknown> | undefined)?.id;
            if (returnedId) createdAccountId = String(returnedId);
            else {
              const rows = await service.adapters.agent2api.accountRecords();
              const added = rows.filter((row) => {
                const id = String(row.account_id ?? row.id ?? row.accountId ?? "");
                const identity = `${String(row.name ?? row.label ?? "")} ${String(row.provider ?? "")}`;
                return id && String(row.provider) === createdProviderId && identity.includes(String(userId)) &&
                  !previousAccounts.some((old) => String(old.account_id ?? old.id ?? old.accountId ?? "") === id);
              });
              const account = added[0];
              if (added.length !== 1 || !account) throw new Error("Could not uniquely confirm the newly created Snow engine account");
              createdAccountId = String(account.account_id ?? account.id ?? account.accountId);
            }
            return { providerId: createdProviderId, engineAccountId: createdAccountId };
          }
          const created = await service.adapters.agent2api.createCustomProvider({
            name: "Snow Router claude-fable-5-2", baseUrl, apiKey: inferenceApiKey, protocol: "chat_completions",
          });
          const providerId = (created as Record<string, unknown>).id ??
            ((created as Record<string, unknown>).provider as Record<string, unknown> | undefined)?.id;
          if (!providerId) throw new Error("Agent2API did not return the new Snow provider ID");
          createdProviderId = String(providerId);
          shouldRemoveProvider = true;
          const createdEntry = created as Record<string, unknown>;
          const bundledAccount = createdEntry.account as Record<string, unknown> | undefined;
          const bundledAccountId = createdEntry.account_id ?? createdEntry.accountId ?? bundledAccount?.account_id ?? bundledAccount?.accountId ?? bundledAccount?.id;
          if (bundledAccountId) createdAccountId = String(bundledAccountId);
          const providers = await service.adapters.agent2api.customProviders();
          const provider = providers.find((entry) => String(entry.id) === createdProviderId);
          if (!provider) throw new Error("Could not confirm the new Snow provider");
          const mappings = Array.isArray(provider.mappings) ? provider.mappings as Array<Record<string, unknown>> : [];
          const entries = Array.isArray(provider.models) ? provider.models : [];
          const targetEntries = entries.filter((entry) => typeof entry !== "string" && entry?.id === model);
          if (targetEntries.length > 1) throw new Error("Snow provider contains duplicate target models");
          await service.adapters.agent2api.setCustomModels(createdProviderId,
            targetEntries.length ? [{ ...targetEntries[0], id: model, enabled: true }] : [{ id: model, enabled: true, reasoning: "" }],
            mappings);
          const confirmedProviders = await service.adapters.agent2api.customProviders();
          const confirmed = confirmedProviders.find((entry) => String(entry.id) === createdProviderId);
          const confirmedModels: unknown[] = Array.isArray(confirmed?.models) ? confirmed.models : [];
          const enabled = confirmedModels
            .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object" && !Array.isArray(entry) &&
              (entry as Record<string, unknown>).enabled !== false)
            .map((entry) => String(entry.id ?? "")).filter(Boolean);
          if (enabled.length !== 1 || enabled[0] !== model) throw new Error("Snow provider model allowlist verification failed");
          // Agent2API's createCustomProvider creates the provider and its first
          // API-key account atomically. Do not call createAccount here as well.
          const rows = await service.adapters.agent2api.accountRecords();
          const previousIds = new Set(previousAccounts.map((row) => String(row.account_id ?? row.accountId ?? row.id ?? "")));
          const added = rows.filter((row) => {
            const id = String(row.account_id ?? row.accountId ?? row.id ?? "");
            return id && String(row.provider) === createdProviderId && !previousIds.has(id);
          });
          const account = added[0];
          if (added.length !== 1 || !account) throw new Error("Could not uniquely confirm the first account created with the new Snow provider");
          createdAccountId = String(account.account_id ?? account.accountId ?? account.id ?? "");
          if (!createdAccountId) throw new Error("New Snow provider account ID is missing");
          return { providerId: createdProviderId, engineAccountId: createdAccountId };
        })();
        createdProviderId = String(accountLink.providerId);
        createdAccountId = String(accountLink.engineAccountId);

      // Persist the check-in credential only after the independent inference account exists.
      if (!createdProviderId || !createdAccountId) throw new Error("Snow inference account was not confirmed");
      const linked = service.snowCheckinManaged.add({
        userId,
        label,
        accessToken: effectiveAccessToken,
        providerId: createdProviderId,
        engineAccountId: createdAccountId,
        allowExistingUnlinked: mayLinkLegacy,
      });
      accountCommitted = true;
      try {
        service.routingPolicy.invalidate();
        service.mesh.invalidate();
        await service.aggregator.tick();
        service.refreshEngineCatalog();
      } catch { /* account was committed; catalog refresh can be retried */ }
      return reply.code(201).send({
        account: linked,
        modelRestrictedTo: model,
      });
    } catch (error) {
      if (!accountCommitted && createdAccountId) {
        await service.adapters.agent2api.deleteAccount(createdAccountId).catch(() => undefined);
      }
      if (!accountCommitted && createdProviderId && shouldRemoveProvider) {
        await service.adapters.agent2api.removeCustomProvider(createdProviderId).catch(() => undefined);
      }
      request.log.error("Snow account onboarding failed; rollback attempted where safe");
      return reply.code(502).send({ error: "Snow account onboarding failed; check the local platform log for sanitized details" });
    }
  });

  app.delete("/api/snow/accounts/:userId", async (request, reply) => {
    const { userId: text } = request.params as { userId: string };
    const userId = Number(text);
    if (!Number.isSafeInteger(userId) || userId <= 0) return reply.code(400).send({ error: "userId must be a positive integer" });
    try {
      const removed = await service.snowCheckinManaged.removeWith(userId, async (account) => {
        // Keep the check-in account locked while deleting its unique inference key.
        if (account.engineAccountId && account.engineAccountId !== "unlinked") {
          await service.adapters.agent2api.deleteAccount(account.engineAccountId);
        }
      });
      if (!removed) return reply.code(404).send({ error: "Snow account not found" });
      service.routingPolicy.invalidate();
      service.mesh.invalidate();
      try { await service.aggregator.tick(); } catch { /* account removal already succeeded */ }
      return { removed: true, userId };
    } catch (error) {
      request.log.error({ err: error }, "Snow account removal failed");
      return reply.code(502).send({ error: "Snow account removal failed; inspect the account list before retrying" });
    }
  });

  app.get("/api/agent2api/custom-providers", async (_request, reply) => {
    try {
      const providers = await service.adapters.agent2api.customProviders();
      const accounts = await service.adapters.agent2api.accountRecords();
      return {
        providers: providers.map((provider) => ({
          ...provider,
          accountCount: accounts.filter((account) => String(account.provider) === String(provider.id)).length,
        })),
      };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/custom-providers", async (request, reply) => {
    const body = jsonBody<{ name?: string; baseUrl?: string; apiKey?: string; protocol?: string }>(request);
    const name = body.name?.trim();
    const baseUrl = body.baseUrl?.trim();
    if (!name || !baseUrl) return reply.code(400).send({ error: "name and baseUrl required" });
    try {
      const result = await service.adapters.agent2api.createCustomProvider({
        name,
        baseUrl,
        apiKey: body.apiKey?.trim() ?? "",
        protocol: body.protocol ?? "chat_completions",
      });
      await service.aggregator.tick();
      service.refreshEngineCatalog();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/custom-providers/models", async (request, reply) => {
    const body = jsonBody<{ providerId?: string; models?: Array<Record<string, unknown>>; mappings?: Array<Record<string, unknown>> }>(request);
    const providerId = body.providerId?.trim();
    if (!providerId) return reply.code(400).send({ error: "providerId required" });
    if (!Array.isArray(body.models)) return reply.code(400).send({ error: "models must be an array" });
    try {
      const result = await service.adapters.agent2api.setCustomModels(providerId, body.models, body.mappings ?? []);
      service.refreshEngineCatalog();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/custom-providers/fetch-models", async (request, reply) => {
    const body = jsonBody<{ providerId?: string }>(request);
    const providerId = body.providerId?.trim();
    if (!providerId) return reply.code(400).send({ error: "providerId required" });
    try {
      return await service.adapters.agent2api.fetchCustomModels(providerId);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/custom-providers/remove", async (request, reply) => {
    const body = jsonBody<{ providerId?: string }>(request);
    const providerId = body.providerId?.trim();
    if (!providerId) return reply.code(400).send({ error: "providerId required" });
    try {
      const result = await service.adapters.agent2api.removeCustomProvider(providerId);
      await service.aggregator.tick();
      service.refreshEngineCatalog();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── 模型别名（透传 Agent2API mapping，改动立即对所有客户端生效）──────

  app.get("/api/agent2api/model-mappings", async (_request, reply) => {
    try {
      return { mappings: await service.adapters.agent2api.modelMappings() };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/model-mappings", async (request, reply) => {
    const body = jsonBody<{ provider?: string; target?: string; alias?: string }>(request);
    const provider = body.provider?.trim();
    const target = body.target?.trim();
    const alias = body.alias?.trim();
    if (!provider || !target || !alias) {
      return reply.code(400).send({ error: "provider, target and alias required" });
    }
    try {
      await service.adapters.agent2api.addModelMapping({ provider, target, alias });
      // The engine resolves aliases on the next request, but the control
      // plane caches the merged catalog for bare-name lookups — drop that cache
      // so /gw/v1/models and routing candidates see the new name immediately.
      service.refreshEngineCatalog();
      return { ok: true };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/model-mappings/remove", async (request, reply) => {
    const body = jsonBody<{ provider?: string; target?: string; alias?: string }>(request);
    const provider = body.provider?.trim();
    const target = body.target?.trim();
    const alias = body.alias?.trim();
    if (!provider || !target || !alias) {
      return reply.code(400).send({ error: "provider, target and alias required" });
    }
    try {
      await service.adapters.agent2api.removeModelMapping({ provider, target, alias });
      service.refreshEngineCatalog();
      return { ok: true };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── 模型目录同步（让引擎实拉上游清单，新模型随后进入 /v1/models）────────

  app.post("/api/agent2api/models/refresh", async (_request, reply) => {
    try {
      const result = await service.adapters.agent2api.refreshModels();
      const rows = Array.isArray(result.results) ? result.results : [];
      // The engine rewrote its catalog just now; drop the control plane's merged
      // cache too, otherwise the button looks like it did nothing for up to a minute.
      service.refreshEngineCatalog();
      return {
        ok: true,
        refreshed: count(result.refreshed),
        skipped: count(result.skipped),
        failed: count(result.failed),
        total: Array.isArray(result.models) ? result.models.length : 0,
        results: rows
          .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
          .map((row) => ({
            provider: String(row.provider ?? ""),
            label: String(row.providerLabel ?? row.provider ?? ""),
            status: String(row.status ?? ""),
            message: String(row.message ?? ""),
          })),
      };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  /**
   * 模型目录同步的台账与手动入口。定时任务每天跑同一套逻辑（`catalog-sync.ts`）：
   * 刷全家清单 + 把「没有可用目录账号」的家拿一条冷账号试着唤醒。这里只是把同一
   * 轮子暴露给界面与排障，不额外引入第二种刷新路径。
   */
  app.get("/api/models/sync", async () => ({
    state: service.catalogSyncState(),
    running: service.catalogSyncBusy,
    nextIntervalMs: service.config.modelRefreshMs ?? 24 * 60 * 60_000,
    enabled: service.config.modelRefreshEnabled !== false,
  }));

  app.post("/api/models/sync", async (request, reply) => {
    if (service.catalogSyncBusy) return reply.code(409).send({ error: "同步已在进行中" });
    const body = jsonBody<{ revive?: unknown }>(request);
    try {
      const report = await service.syncCatalogNow(
        typeof body?.revive === "boolean" ? { revive: body.revive } : {},
      );
      await service.aggregator.tick().catch(() => undefined);
      return { ok: true, ...report };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/accounts", async (request, reply) => {
    const body = jsonBody<{
      provider?: string;
      name?: string;
      apiKey?: string;
      fields?: Record<string, unknown>;
    }>(request);
    const input = buildAccountPayload(body);
    if (!input) return reply.code(400).send({ error: "provider required" });
    try {
      const result = await service.adapters.agent2api.createAccount(input);
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── 新手任务（Loomy / 小浣熊 / CodeArts / OfficeAce / 智谱）─────────────
  app.get("/api/agent2api/accounts/:id/onboarding", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { refresh } = request.query as { refresh?: string };
    try {
      return await service.adapters.agent2api.onboarding(id, refresh === "1");
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/accounts/:id/onboarding/claim", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await service.adapters.agent2api.claimOnboarding(id);
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── Loomy 短信登录 ───────────────────────────────────────────────────
  app.post("/api/onboard/sms/send", async (request, reply) => {
    const body = jsonBody<{ phone?: string }>(request);
    const phone = body.phone?.trim();
    if (!phone) return reply.code(400).send({ error: "phone required" });
    try {
      return await service.adapters.agent2api.loomySmsSend(phone);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/onboard/sms/verify", async (request, reply) => {
    const body = jsonBody<{ phone?: string; code?: string; msgid?: string; name?: string }>(request);
    const phone = body.phone?.trim();
    const code = body.code?.trim();
    if (!phone) return reply.code(400).send({ error: "phone required" });
    if (!code) return reply.code(400).send({ error: "code required" });
    try {
      const result = await service.adapters.agent2api.loomySmsVerify({
        phone,
        code,
        msgid: body.msgid?.trim(),
        name: body.name?.trim(),
      });
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── WorkBuddy 成长任务 / 猫猫旅行 ─────────────────────────────────────
  app.get("/api/agent2api/accounts/:id/growth", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await service.adapters.agent2api.growth(id);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/accounts/:id/growth/task", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = jsonBody<{ code?: string; mode?: "full" | "claim" }>(request);
    const code = body.code?.trim();
    if (!code) return reply.code(400).send({ error: "code required" });
    const mode = body.mode === "claim" ? "claim" : "full";
    try {
      const result = await service.adapters.agent2api.growthTask(id, code, mode);
      service.routingPolicy.invalidate();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/accounts/:id/growth/school", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = jsonBody<Record<string, unknown>>(request);
    try {
      const result = await service.adapters.agent2api.growthSchool(id, body);
      service.routingPolicy.invalidate();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/accounts/:id/growth/travel", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await service.adapters.agent2api.growthTravel(id);
      service.routingPolicy.invalidate();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.get("/api/agent2api/travel-schedule", async (_request, reply) => {
    try {
      return await service.adapters.agent2api.travelSchedule();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/travel-schedule", async (request, reply) => {
    const body = jsonBody<{ enabled?: boolean; times?: string[] }>(request);
    try {
      return await service.adapters.agent2api.configureTravelSchedule(body);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/travel-schedule/run", async (_request, reply) => {
    try {
      const result = await service.adapters.agent2api.runTravelSchedule();
      service.routingPolicy.invalidate();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── 账号注册（onboarding）：把各平台账号自动化导入账号池 ──────────────
  // 与上面的通用 accounts 接口相比，这里替调用方处理两件事：授权流的发起/轮询，
  // 以及自定义提供商（custom-*）用 apiKey、其余用 token 的字段差异。

  app.post("/api/onboard/oauth", async (request, reply) => {
    const body = jsonBody<{ provider?: string }>(request);
    const provider = body.provider?.trim();
    if (!provider) return reply.code(400).send({ error: "provider required" });
    try {
      if (onboardModeFor(provider) === "browser") return await startOnboard(service.adapters.agent2api, provider);
      return await service.adapters.agent2api.startLogin(provider);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.get("/api/onboard/oauth/status", async (request, reply) => {
    const { state } = request.query as { state?: string };
    if (!state?.trim()) return reply.code(400).send({ error: "state required" });
    try {
      return await service.adapters.agent2api.loginStatus(state.trim());
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.delete("/api/onboard/accounts/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await service.adapters.agent2api.deleteAccount(id);
      service.routingPolicy.invalidate();
      service.mesh.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── 免费额度/福利监控 ────────────────────────────────────────────────
  app.get("/api/benefits", async (_request, reply) => {
    try {
      return await listBenefitsWithStatus(service.store, service.adapters.agent2api, service.adapters.magpie);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/benefits/refresh", async (_request, reply) => {
    try {
      const count = await syncBenefits(service.store, (level, message) => {
        if (level === "warn") service.logger.warn("benefits", message);
        else service.logger.info("benefits", message);
      });
      return { ok: true, count, syncedAt: service.store.benefitsSyncedAt() };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // 一键接入：填密钥 → 按能力自动选边（账号型 Agent2API / 纯 key 型 Magpie），
  // 拉模型后立刻入网关与调度网。
  const handleBenefitConnect = async (
    request: import("fastify").FastifyRequest,
    reply: import("fastify").FastifyReply,
    forcedMode?: "add",
  ) => {
    const body = jsonBody<{ slug?: string; token?: string; name?: string; engine?: string; mode?: string }>(request);
    const slug = body.slug?.trim();
    const token = body.token?.trim();
    if (!slug) return reply.code(400).send({ error: "slug required" });
    if (!token) return reply.code(400).send({ error: "token required" });
    const engine =
      body.engine === "magpie" || body.engine === "agent2api" ? body.engine : "auto";
    // mode=add：同 provider 追加轮换账号（仅 agent2api 自定义分支生效）
    const mode = forcedMode ?? (body.mode === "add" ? "add" : "update");
    try {
      const result = await connectBenefit(
        service.store,
        service.adapters.agent2api,
        service.adapters.magpie,
        { slug, token, name: body.name?.trim(), engine, mode },
      );
      await service.aggregator.tick();
      service.refreshEngineCatalog();
      service.mesh.invalidate();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  };
  app.post("/api/benefits/connect", (request, reply) => handleBenefitConnect(request, reply));
  // 追加轮换专用端点：旧版控制台没有这个路由（404），UI 据此提示重启而不是误覆盖密钥
  app.post("/api/benefits/connect-rotate", (request, reply) => handleBenefitConnect(request, reply, "add"));

  // 清掉一条福利记录（加入忽略名单，之后每日同步不再恢复）
  app.post("/api/benefits/dismiss", async (request, reply) => {
    const body = jsonBody<{ slug?: string }>(request);
    const slug = body.slug?.trim();
    if (!slug) return reply.code(400).send({ error: "slug required" });
    service.store.dismissBenefit(slug);
    return { ok: true };
  });

  // ── 统一接入入口（OAuth 授权 / 令牌粘贴）────────────────────────────
  app.get("/api/onboard/capabilities", async (_request, reply) => {
    try {
      return { capabilities: await listOnboardCapabilities(service.adapters.agent2api) };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/onboard/start", async (request, reply) => {
    const body = jsonBody<{ provider?: string }>(request);
    const provider = body.provider?.trim();
    if (!provider) return reply.code(400).send({ error: "provider required" });
    try {
      return await startOnboard(service.adapters.agent2api, provider);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.get("/api/onboard/status", async (request, reply) => {
    const { state } = request.query as { state?: string };
    if (!state?.trim()) return reply.code(400).send({ error: "state required" });
    try {
      const result = await pollOnboard(service.adapters.agent2api, state.trim());
      if (!result.pending && result.accountId) {
        service.routingPolicy.invalidate();
        await service.aggregator.tick();
      }
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/onboard/token", async (request, reply) => {
    const body = jsonBody<{ provider?: string; token?: string; name?: string }>(request);
    const provider = body.provider?.trim();
    const token = body.token?.trim();
    if (!provider) return reply.code(400).send({ error: "provider required" });
    if (!token) return reply.code(400).send({ error: "token required" });
    try {
      const result = await onboardWithToken(service.store, service.adapters.agent2api, {
        providerId: provider,
        token,
        name: body.name?.trim(),
      });
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return { ok: true, ...result };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── QuWork 客户端账号导入 ─────────────────────────────────────────────
  // 复用当前客户端本机的登录态把账号落进池子（新号追加、旧号保留）。只接受可选
  // name，出现 db/adopt/id 等字段一律拒绝——绝不透传任意 db/path/argv 给同步脚本。
  app.post("/api/onboard/quwork/import", async (request, reply) => {
    const body = jsonBody<Record<string, unknown>>(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "body must be an object" });
    }
    if (Object.keys(body).some((key) => key !== "name")) {
      return reply.code(400).send({ error: "only name is allowed" });
    }
    if (body.name !== undefined && (typeof body.name !== "string" || body.name.trim().length > 80)) {
      return reply.code(400).send({ error: "name must be a string of at most 80 characters" });
    }
    try {
      const result = await importQuworkAccount({ name: body.name });
      service.refreshEngineCatalog();
      // tick 失败不能掩盖已经成功的导入：记日志，仍把导入结果返回给前端。
      try {
        await service.aggregator.tick();
      } catch (tickError) {
        service.logger.warn("onboard", `quwork import ok but aggregator.tick failed: ${(tickError as Error).message}`);
      }
      return { ok: true, ...result };
    } catch (error) {
      const statusCode = error instanceof QuworkImportError ? error.statusCode : 502;
      return reply.code(statusCode).send({ error: (error as Error).message });
    }
  });

  // ── AIHOT Token 羊毛 ─────────────────────────────────────────────────
  app.get("/api/aihot/deals", async (_request, reply) => {
    try {
      const [capabilities, magpieIds, sources, center] = await Promise.all([
        listOnboardCapabilities(service.adapters.agent2api),
        listMagpieProviderIds(service.adapters.magpie),
        collectProviderSources(service.adapters.agent2api, service.adapters.magpie),
        service.adapters.agent2api.checkinCenter().catch(() => null),
      ]);
      const checkinByProvider = new Map<string, { done: number; total: number }>();
      const groups = (center as { daily?: { providers?: Array<Record<string, unknown>> } } | null)?.daily?.providers ?? [];
      for (const group of groups) {
        const id = String(group.id ?? "");
        if (id) {
          checkinByProvider.set(id, {
            done: Number(group.doneCount ?? 0),
            total: Number(group.totalCount ?? 0),
          });
        }
      }
      return listAihotDealsWithStatus(
        service.store,
        capabilities.map((cap) => cap.providerId),
        magpieIds,
        sources,
        checkinByProvider,
      );
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // 多源聚合视图：AIHOT 活动 + freellm provider 级（+ 后续源），带每源健康状态。
  app.get("/api/deals", async (request) => {
    const query = request.query as {
      source?: string; q?: string; obtain?: string; category?: string; kind?: string;
      freebieOnly?: string; freshOnly?: string; maxAgeDays?: string; minScore?: string;
    };
    const source = query.source?.trim() || undefined;
    const [capabilities, magpieIds, sources, center] = await Promise.all([
      listOnboardCapabilities(service.adapters.agent2api),
      listMagpieProviderIds(service.adapters.magpie),
      collectProviderSources(service.adapters.agent2api, service.adapters.magpie),
      service.adapters.agent2api.checkinCenter().catch(() => null),
    ]);
    const checkinByProvider = new Map<string, { done: number; total: number }>();
    const groups = (center as { daily?: { providers?: Array<Record<string, unknown>> } } | null)?.daily?.providers ?? [];
    for (const group of groups) {
      const id = String(group.id ?? "");
      if (id) {
        checkinByProvider.set(id, {
          done: Number(group.doneCount ?? 0),
          total: Number(group.totalCount ?? 0),
        });
      }
    }
    const rows = service.store.listDealFeed(source);
    const decorated = decorateDealFeed({
      store: service.store,
      rows,
      engineProviderIds: capabilities.map((cap) => cap.providerId),
      magpieProviderIds: magpieIds,
      providerSources: sources,
      checkinByProvider,
    }).map((item) => ({ ...item, ...enrichDeal({ ...item, firstSeenAt: item.firstSeenAt }, Date.now()) }));
    const items = filterDeals(decorated, {
      q: query.q,
      obtain: query.obtain,
      category: query.category,
      kind: query.kind,
      freebieOnly: query.freebieOnly === "1" || query.freebieOnly === "true",
      freshOnly: query.freshOnly === "1" || query.freshOnly === "true",
      maxAgeDays: query.maxAgeDays ? Number(query.maxAgeDays) : 0,
      minScore: query.minScore ? Number(query.minScore) : 0,
    });
    return {
      items,
      total: decorated.length,
      freshCount: decorated.filter((item) => item.isFresh).length,
      freebieCount: decorated.filter((item) => item.isFreebie).length,
      sources: DEAL_SOURCES.map((item) => ({
        id: item.id,
        name: item.name,
        homepage: item.homepage,
        ok: !service.store.kvGet(`deal_source:${item.id}:error`),
        count: Number(service.store.kvGet(`deal_source:${item.id}:count`) ?? 0),
        error: service.store.kvGet(`deal_source:${item.id}:error`) || null,
        at: Number(service.store.kvGet(`deal_source:${item.id}:at`) ?? 0),
      })),
    };
  });

  app.post("/api/deals/refresh", async (_request, reply) => {
    try {
      const statuses = await syncDealFeed(service.store, (level, message) => {
        if (level === "warn") service.logger.warn("deals", message);
        else service.logger.info("deals", message);
      });
      return { ok: true, sources: statuses };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // 用注册表元数据接入（AIHOT 条目）：有 base_url 就能接，不必先在 benefits 表里。
  app.post("/api/aihot/connect", async (request, reply) => {
    const body = jsonBody<{ provider?: string; baseUrl?: string; token?: string; name?: string; engine?: string }>(request);
    const provider = body.provider?.trim();
    const token = body.token?.trim();
    if (!provider) return reply.code(400).send({ error: "provider required" });
    if (!token) return reply.code(400).send({ error: "token required" });
    const engine =
      body.engine === "magpie" || body.engine === "agent2api" ? body.engine : "auto";
    try {
      const result = await connectProviderByMeta(
        service.adapters.agent2api,
        service.adapters.magpie,
        {
          name: body.name?.trim() || provider,
          baseUrl: body.baseUrl?.trim() ?? "",
          token,
          engine,
        },
      );
      await service.aggregator.tick();
      service.refreshEngineCatalog();
      service.mesh.invalidate();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/aihot/deals/refresh", async (_request, reply) => {    try {
      const count = await syncAihotDeals(service.store, (level, message) => {
        if (level === "warn") service.logger.warn("aihot", message);
        else service.logger.info("aihot", message);
      });
      return { ok: true, count, syncedAt: service.store.aihotSyncedAt() };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // 补全模型清单：接入了但模型为空时，用账号里存的密钥重新拉一次
  app.post("/api/benefits/refresh-models", async (request, reply) => {
    const body = jsonBody<{ slug?: string }>(request);
    const slug = body.slug?.trim();
    if (!slug) return reply.code(400).send({ error: "slug required" });
    try {
      const result = await refreshBenefitModels(service.store, service.adapters.agent2api, slug);
      service.refreshEngineCatalog();
      return { ok: true, ...result };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // 真实调用探测：验证密钥与模型是否真的可用（会消耗少量额度）
  app.post("/api/benefits/probe", async (request, reply) => {
    const body = jsonBody<{ slug?: string }>(request);
    const slug = body.slug?.trim();
    if (!slug) return reply.code(400).send({ error: "slug required" });
    try {
      return { ok: true, ...(await probeBenefit(service.store, service.adapters.agent2api, slug)) };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/benefits/probe-all", async (_request, reply) => {
    try {
      const items = (await listBenefitsWithStatus(service.store, service.adapters.agent2api)).items.filter(
        (item) => item.poolStatus !== "missing",
      );
      const results: Array<Record<string, unknown>> = [];
      for (const item of items) {
        try {
          results.push({ ...(await probeBenefit(service.store, service.adapters.agent2api, item.slug)) });
        } catch (error) {
          results.push({ slug: item.slug, status: "failed", error: (error as Error).message });
        }
      }
      const ok = results.filter((item) => item.status === "ok").length;
      return { ok: true, total: results.length, passed: ok, failed: results.length - ok, results };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.patch("/api/agent2api/accounts/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const changes = jsonBody<Record<string, unknown>>(request);
    if (Object.keys(changes).length === 0) return reply.code(400).send({ error: "no changes supplied" });
    try {
      const result = await service.adapters.agent2api.updateAccount(id, changes);
      service.routingPolicy.invalidate();
      service.mesh.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.delete("/api/agent2api/accounts/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await service.adapters.agent2api.deleteAccount(id);
      service.routingPolicy.invalidate();
      service.mesh.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/accounts/:id/checkin", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await service.adapters.agent2api.checkin(id);
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/checkin", async (request, reply) => {
    const body = jsonBody<{ id?: string }>(request);
    try {
      const result = await service.adapters.agent2api.checkin(body.id);
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // Refresh with a before→after diff so the console can show concrete numbers.
  // The engine response shape is unchanged; `changes` is appended.
  app.post("/api/agent2api/accounts/:id/refresh", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await service.adapters.agent2api.refreshUsageDetailed(id);
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/usage/refresh", async (_request, reply) => {
    try {
      const result = await service.adapters.agent2api.refreshUsageDetailed();
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── Agent2API check-in status / ledger (engine-aggregated views) ─────

  app.get("/api/agent2api/checkin-center", async (_request, reply) => {
    try {
      return await service.adapters.agent2api.checkinCenter();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.get("/api/agent2api/checkin-records", async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const intParam = (key: string): number | undefined => {
      const raw = query[key];
      if (raw === undefined || raw === "") return undefined;
      const value = Number(raw);
      return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
    };
    const textParam = (key: string): string | undefined => {
      const raw = query[key];
      return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
    };
    // Same clamp as the engine's own query parsing (1..1000, default 200).
    const limit = Math.min(Math.max(intParam("limit") ?? 200, 1), 1000);
    try {
      return await service.adapters.agent2api.checkinRecords({
        limit,
        offset: intParam("offset"),
        outcome: textParam("outcome"),
        kind: textParam("kind"),
        provider: textParam("provider"),
        keyword: textParam("keyword"),
        start: intParam("start"),
        end: intParam("end"),
      });
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── Agent2API scheduled check-in ─────────────────────────────────────

  app.get("/api/agent2api/checkin-schedules", async (_request, reply) => {
    try {
      return await service.adapters.agent2api.checkinState();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/checkin-schedules", async (request, reply) => {
    const body = jsonBody<{
      id?: string;
      label?: string;
      enabled?: boolean;
      time?: string;
      providers?: string[];
    }>(request);
    if (body.time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time)) {
      return reply.code(400).send({ error: "time must be HH:MM" });
    }
    if (body.providers !== undefined && (!Array.isArray(body.providers) || body.providers.some((id) => typeof id !== "string"))) {
      return reply.code(400).send({ error: "providers must be a string array" });
    }
    const input: Record<string, unknown> = {};
    if (body.id !== undefined) input.id = body.id;
    if (body.label !== undefined) input.label = body.label;
    if (body.enabled !== undefined) input.enabled = body.enabled;
    if (body.time !== undefined) input.time = body.time;
    if (body.providers !== undefined) input.providers = body.providers;
    try {
      return await service.adapters.agent2api.saveCheckinSchedule(input);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/checkin-schedules/:id/delete", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await service.adapters.agent2api.deleteCheckinSchedule(id);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/checkin-schedules/:id/run", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await service.adapters.agent2api.runCheckinSchedule(id);
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/auto-checkin", async (request, reply) => {
    const body = jsonBody<{ enabled?: boolean }>(request);
    if (typeof body.enabled !== "boolean") {
      return reply.code(400).send({ error: "enabled boolean required" });
    }
    try {
      return await service.adapters.agent2api.configureAutoCheckin(body.enabled);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/auto-checkin/run", async (_request, reply) => {
    try {
      const result = await service.adapters.agent2api.runAutoCheckin();
      service.routingPolicy.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── Agent2API plugin host ────────────────────────────────────────────

  app.get("/api/agent2api/plugins", async (_request, reply) => {
    try {
      return await service.adapters.agent2api.plugins();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.get("/api/agent2api/plugins/release", async (_request, reply) => {
    try {
      return await service.adapters.agent2api.pluginRelease();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.get("/api/agent2api/plugins/progress", async (_request, reply) => {
    try {
      return { operation: await service.adapters.agent2api.pluginProgress() };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/plugins/install", async (request, reply) => {
    const body = jsonBody<{ id?: string; target?: string }>(request);
    if (!body.id?.trim()) return reply.code(400).send({ error: "plugin id required" });
    try {
      return await service.adapters.agent2api.installPlugin(body.id.trim(), body.target?.trim() || undefined);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/plugins/update", async (request, reply) => {
    const body = jsonBody<{ id?: string; target?: string }>(request);
    try {
      return await service.adapters.agent2api.updatePlugin(body.id?.trim() || undefined, body.target?.trim() || undefined);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/plugins/uninstall", async (request, reply) => {
    const body = jsonBody<{ id?: string }>(request);
    if (!body.id?.trim()) return reply.code(400).send({ error: "plugin id required" });
    try {
      return await service.adapters.agent2api.uninstallPlugin(body.id.trim());
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/plugins/enable", async (request, reply) => {
    const body = jsonBody<{ id?: string; enabled?: boolean }>(request);
    if (!body.id?.trim() || typeof body.enabled !== "boolean") {
      return reply.code(400).send({ error: "id and enabled boolean required" });
    }
    try {
      return await service.adapters.agent2api.enablePlugin(body.id.trim(), body.enabled);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── Magpie configuration proxy ───────────────────────────────────────

  app.get("/api/magpie/state", async (_request, reply) => {
    try {
      return await service.adapters.magpie.state();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/magpie/profiles/:action", async (request, reply) => {
    const { action } = request.params as { action: string };
    if (!["save", "use", "delete", "rename"].includes(action)) {
      return reply.code(404).send({ error: "unknown profile action" });
    }
    const body = jsonBody<Record<string, unknown>>(request);
    try {
      const result = await service.adapters.magpie.profileAction(
        action as "save" | "use" | "delete" | "rename",
        body,
      );
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.get("/api/magpie/providers", async (_request, reply) => {
    try {
      return await service.adapters.magpie.providerConfig();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/magpie/providers", async (request, reply) => {
    const body = jsonBody<Record<string, unknown>>(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "provider object required" });
    }
    try {
      const result = await service.adapters.magpie.saveProvider(body);
      service.mesh.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/magpie/providers/delete", async (request, reply) => {
    const body = jsonBody<{ id?: string }>(request);
    if (!body.id?.trim()) return reply.code(400).send({ error: "provider id required" });
    try {
      const result = await service.adapters.magpie.deleteProvider(body.id.trim());
      service.mesh.invalidate();
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.get("/api/magpie/groups", async (_request, reply) => {
    try {
      return await service.adapters.magpie.groups();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/magpie/groups", async (request, reply) => {
    const body = jsonBody<Record<string, unknown>>(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "routing group object required" });
    }
    try {
      return await service.adapters.magpie.saveGroup(body);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/magpie/groups/delete", async (request, reply) => {
    const body = jsonBody<{ id?: string }>(request);
    if (!body.id?.trim()) return reply.code(400).send({ error: "group id required" });
    try {
      return await service.adapters.magpie.deleteGroup(body.id.trim());
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/magpie/agents/set", async (request, reply) => {
    const body = jsonBody<{ agent?: string; field?: string; value?: unknown }>(request);
    if (!body.agent?.trim() || !body.field?.trim()) {
      return reply.code(400).send({ error: "agent and field required" });
    }
    try {
      return await service.adapters.magpie.setAgentField(body.agent.trim(), body.field.trim(), body.value);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/magpie/agents/rescan", async (_request, reply) => {
    try {
      return await service.adapters.magpie.rescanAgents();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/magpie/quotas/refresh", async (request, reply) => {
    const body = jsonBody<{ provider?: string; user?: string }>(request);
    try {
      const result = await service.adapters.magpie.refreshQuotas(
        body.provider?.trim() || undefined,
        body.user?.trim() || undefined,
      );
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── optional gateway body capture ────────────────────────────────────

  app.get("/api/gateway-debug", async () => ({
    settings: service.store.gatewayDebugSettings(),
    entries: service.store.listGatewayDebug(100),
  }));

  app.patch("/api/gateway-debug", async (request, reply) => {
    const body = jsonBody<Partial<GatewayDebugSettings>>(request);
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return reply.code(400).send({ error: "enabled must be a boolean" });
    }
    if (body.retentionDays !== undefined && !Number.isFinite(Number(body.retentionDays))) {
      return reply.code(400).send({ error: "retentionDays must be a number" });
    }
    if (body.maxBytes !== undefined && !Number.isFinite(Number(body.maxBytes))) {
      return reply.code(400).send({ error: "maxBytes must be a number" });
    }
    return { settings: service.store.setGatewayDebugSettings(body) };
  });

  app.get("/api/gateway-debug/:id", async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: "invalid id" });
    const entry = service.store.getGatewayDebug(id);
    if (!entry) return reply.code(404).send({ error: "not found or expired" });
    return { entry };
  });

  app.delete("/api/gateway-debug", async () => {
    service.store.clearGatewayDebug();
    return { ok: true };
  });

  app.get("/api/models", async () => ({ data: await service.mergedModels() }));

  app.get("/api/events", async (request) => {
    const query = request.query as { limit?: string };
    return { events: service.store.listEvents(Math.min(Number(query.limit ?? 100), 500)) };
  });

  app.get("/api/tokens", async () => ({ tokens: service.store.listTokens() }));

  app.post("/api/tokens", async (request, reply) => {
    const body = jsonBody<{ name?: string }>(request);
    const name = body.name?.trim();
    if (!name) return reply.code(400).send({ error: "name required" });
    const { record, token } = service.store.createToken(name, "client");
    service.logger.info("tokens", `created client token ${record.id}`);
    return { token, record };
  });

  app.patch("/api/tokens/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (id === "admin") return reply.code(400).send({ error: "the admin token cannot be disabled" });
    const body = jsonBody<{ disabled?: boolean }>(request);
    if (typeof body.disabled !== "boolean") return reply.code(400).send({ error: "disabled boolean required" });
    service.store.setTokenDisabled(id, body.disabled);
    return { ok: true };
  });

  app.delete("/api/tokens/:id", async (request) => {
    const { id } = request.params as { id: string };
    if (id === "admin") throw new Error("the admin token cannot be deleted");
    service.store.deleteToken(id);
    return { ok: true };
  });

  app.get("/api/routes", async () => ({
    routes: service.store.listRoutes(),
    defaultEngine: service.store.defaultEngine(),
  }));

  app.post("/api/routes", async (request, reply) => {
    const body = jsonBody<{
      pattern?: string;
      engine?: string;
      targetModel?: string | null;
      priority?: number;
      enabled?: boolean;
    }>(request);
    const pattern = body.pattern?.trim();
    if (!pattern) return reply.code(400).send({ error: "pattern required" });
    if (!body.engine || !ENGINE_IDS.has(body.engine as EngineId)) {
      return reply.code(400).send({ error: "engine must be magpie or agent2api" });
    }
    return {
      route: service.store.upsertRoute({
        pattern,
        engine: body.engine as EngineId,
        targetModel: body.targetModel ?? null,
        priority: Number.isFinite(body.priority) ? Number(body.priority) : 0,
        enabled: body.enabled !== false,
      }),
    };
  });

  app.delete("/api/routes/:id", async (request) => {
    const { id } = request.params as { id: string };
    service.store.deleteRoute(id);
    return { ok: true };
  });

  app.post("/api/routes/default", async (request, reply) => {
    const body = jsonBody<{ engine?: string }>(request);
    if (!body.engine || !ENGINE_IDS.has(body.engine as EngineId)) {
      return reply.code(400).send({ error: "engine must be magpie or agent2api" });
    }
    service.store.setDefaultEngine(body.engine as EngineId);
    return { ok: true, defaultEngine: body.engine };
  });

  app.get("/api/engines/:id/logs", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!ENGINE_IDS.has(id as EngineId)) return reply.code(404).send({ error: "unknown engine" });
    const query = request.query as { lines?: string };
    const lines = Math.max(1, Math.min(Number(query.lines ?? 200), 2000));
    return { id, lines: service.engineLogs(id as EngineId, lines) };
  });

  app.get("/api/engines/ui-links", async () => ({
    links: service.engineUiLinks(),
    // Agent2API's browser panel keeps its management key in localStorage and
    // asks for it on first load; this lets the admin copy it without opening
    // data files. It is the same gateway key the control plane uses.
    keys: { agent2api: service.engineKeys.agent2apiApiKey },
  }));

  app.post("/api/engines/:id/:action", async (request, reply) => {
    const { id, action } = request.params as { id: string; action: string };
    if (!ENGINE_IDS.has(id as EngineId)) return reply.code(404).send({ error: "unknown engine" });
    const engine = id as EngineId;
    if (action === "start") {
      void service.startEngine(engine).catch((error: Error) => service.logger.error(engine, error.message));
      return reply.code(202).send({ ok: true, action });
    }
    if (action === "stop") {
      await service.stopEngine(engine);
      return { ok: true, action };
    }
    if (action === "restart") {
      void service.restartEngine(engine).catch((error: Error) => service.logger.error(engine, error.message));
      return reply.code(202).send({ ok: true, action });
    }
    return reply.code(404).send({ error: "unknown action" });
  });

  app.post("/api/admin/rotate-token", async () => {
    const token = service.resetAdminToken();
    return { token };
  });

  app.get("/api/config", async () => ({
    host: service.config.host,
    port: service.config.port,
    dataDir: service.config.dataDir,
    enginesDir: service.config.enginesDir,
    uiDist: service.config.uiDist,
    ports: {
      magpieGateway: service.config.magpie.gatewayPort,
      magpieWeb: service.config.magpie.webPort,
      agent2api: service.config.agent2api.port,
    },
  }));

  // ── 直连语音提供商（Rime TTS/STT）──────────────────────────────────────

  app.get("/api/voice/providers", async () => {
    const providers = service.store.listVoiceProviders().map((provider) => {
      const keys = service.store.listVoiceKeys(provider.id).map(({ envelope: _envelope, ...rest }) => rest);
      return { ...provider, keyCount: keys.length, keys };
    });
    return {
      providers,
      protocols: Object.values(VOICE_PROTOCOLS).map((protocol) => ({
        id: protocol.id,
        label: protocol.label,
        stt: Boolean(protocol.sttBaseUrl),
        sttLanguages: protocol.sttLanguages ?? [],
        models: protocol.models.map((model) => ({
          id: model.id,
          label: model.label,
          languages: model.languages,
          maxChars: model.maxChars,
        })),
      })),
      catalog: await rimeVoiceCatalog(),
    };
  });

  app.post("/api/voice/providers", async (request, reply) => {
    const body = jsonBody<{ name?: string; protocol?: string }>(request);
    const name = body.name?.trim();
    const protocol = body.protocol?.trim();
    if (!name || !protocol) return reply.code(400).send({ error: "name and protocol required" });
    if (!VOICE_PROTOCOLS[protocol]) {
      return reply.code(400).send({ error: `未知协议：${protocol}（支持 ${Object.keys(VOICE_PROTOCOLS).join(" / ")}）` });
    }
    const provider = service.store.createVoiceProvider({ name, protocol });
    service.refreshEngineCatalog();
    service.logger.info("voice", `创建语音提供商「${name}」（${protocol}）`);
    return { provider };
  });

  app.post("/api/voice/providers/remove", async (request, reply) => {
    const body = jsonBody<{ id?: string }>(request);
    const id = body.id?.trim();
    if (!id) return reply.code(400).send({ error: "id required" });
    service.store.removeVoiceProvider(id);
    service.refreshEngineCatalog();
    return { ok: true };
  });

  app.post("/api/voice/providers/enable", async (request, reply) => {
    const body = jsonBody<{ id?: string; enabled?: boolean }>(request);
    const id = body.id?.trim();
    if (!id || typeof body.enabled !== "boolean") return reply.code(400).send({ error: "id and enabled required" });
    service.store.setVoiceProviderEnabled(id, body.enabled);
    service.refreshEngineCatalog();
    return { ok: true };
  });

  /**
   * 录入密钥。支持一次多把（`keys` 数组或换行分隔的字符串），逐把加密落库。
   * 明文只在请求体里出现一次，响应只回掩码。
   */
  app.post("/api/voice/keys", async (request, reply) => {
    const body = jsonBody<{ providerId?: string; key?: string; keys?: string[] | string }>(request);
    const providerId = body.providerId?.trim();
    const provider = providerId ? service.store.getVoiceProvider(providerId) : null;
    if (!provider) return reply.code(400).send({ error: "providerId not found" });

    const raw = Array.isArray(body.keys) ? body.keys : body.keys != null ? [body.keys] : body.key != null ? [body.key] : [];
    const plaintexts = [...new Set(raw.flatMap((item) => String(item).split(/\r?\n/)).map((item) => item.trim()).filter(Boolean))];
    if (plaintexts.length === 0) return reply.code(400).send({ error: "key required" });

    const added = plaintexts.map((plaintext) => {
      const record = service.store.addVoiceKey({
        providerId: provider.id,
        label: `${provider.name} #${service.store.listVoiceKeys(provider.id).length + 1}`,
        masked: maskKey(plaintext),
        envelope: service.secrets.encrypt(plaintext),
      });
      const { envelope: _envelope, ...rest } = record;
      return rest;
    });
    service.refreshEngineCatalog();
    service.logger.info("voice", `「${provider.name}」录入 ${added.length} 把密钥`);
    service.store.addEvent("info", "voice", `录入 ${added.length} 把密钥到「${provider.name}」`);
    return { added };
  });

  app.delete("/api/voice/keys/:id", async (request) => {
    const { id } = request.params as { id: string };
    service.store.removeVoiceKey(id);
    service.refreshEngineCatalog();
    return { ok: true };
  });

  app.post("/api/voice/keys/enable", async (request, reply) => {
    const body = jsonBody<{ id?: string; enabled?: boolean }>(request);
    const id = body.id?.trim();
    if (!id || typeof body.enabled !== "boolean") return reply.code(400).send({ error: "id and enabled required" });
    service.store.setVoiceKeyEnabled(id, body.enabled);
    service.refreshEngineCatalog();
    return { ok: true };
  });

  /** 测试密钥：传 `id` 测已入库的，传 `key` 测还没入库的。 */
  app.post("/api/voice/keys/test", async (request, reply) => {
    const body = jsonBody<{ id?: string; key?: string; providerId?: string; model?: string }>(request);
    const model = body.model?.trim() || "rime/mistv3";
    let plaintext = body.key?.trim() ?? "";
    let providerId = body.providerId?.trim() ?? "";
    if (!plaintext && body.id) {
      const key = service.store.listVoiceKeys().find((item) => item.id === body.id);
      if (!key) return reply.code(404).send({ error: "key not found" });
      plaintext = service.secrets.decrypt(key.envelope);
      providerId = key.providerId;
    }
    if (!plaintext) return reply.code(400).send({ error: "id or key required" });
    if (!providerId) return reply.code(400).send({ error: "providerId required" });
    try {
      return { result: await testVoiceKey(service.voicePool(), providerId, plaintext, model) };
    } catch (error) {
      return reply.code(502).send({ error: (error as Error).message });
    }
  });

  // ── 生图入口 ──────────────────────────────────────────────────────────
  // 网关的 `/gw/*` 走网关 Key 鉴权，浏览器不该拿那个凭据；控制台本来就有
  // admin 身份，所以这里由服务端**自调用**网关的图片端点，落盘后把文件名
  // 与预览地址交回前端。前端只需要 admin 凭据。

  const imageAdmin = { preHandler: requireAdmin(service) };
  app.get("/api/image/horde/config", imageAdmin, async () => service.hordeImages.config());
  app.post("/api/image/horde/config", imageAdmin, async (request, reply) => {
    try {
      const body = jsonBody<{ apiKey?: unknown }>(request);
      return await service.hordeImages.saveKey(body.apiKey);
    } catch (error) {
      if (error instanceof HordeError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
      return reply.code(400).send({ error: "invalid AI Horde configuration" });
    }
  });
  app.get("/api/image/jobs/:id", imageAdmin, async (request, reply) => {
    const principal = authenticateAdmin(request, service)!;
    try {
      const { id } = request.params as { id: string };
      return { job: await service.hordeImages.get(id, hordeOwner(principal)) };
    } catch (error) {
      if (error instanceof HordeError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
      return engineError(reply, error);
    }
  });
  app.delete("/api/image/jobs/:id", imageAdmin, async (request, reply) => {
    const principal = authenticateAdmin(request, service)!;
    try {
      const { id } = request.params as { id: string };
      return { job: await service.hordeImages.cancel(id, hordeOwner(principal)) };
    } catch (error) {
      if (error instanceof HordeError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
      return engineError(reply, error);
    }
  });

  /** 可生图的引擎模型，以及已配置密钥的直连 AI Horde 模型。 */
  app.get("/api/image/models", async (_request, reply) => {
    try {
      const horde = service.hordeImages?.models() ?? [];
      const hexide = service.hexideImages?.models() ?? [];
      const models = await service.adapters.agent2api.models().catch((error: unknown) => {
        if (horde.length || hexide.length) return [];
        throw error;
      });
      const items = [...models, ...horde, ...hexide]
        .filter((item) => item.kind === "image" && item.supportsImageGeneration)
        .map((item) => ({ id: item.id, name: item.name, ownedBy: item.ownedBy }));
      return { items };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  /** Hexide 直连生图的 Key 托管状态与录入。 */
  app.get("/api/image/hexide/config", async (_request, reply) => {
    try {
      return service.hexideImages.config();
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/image/hexide/config", async (request, reply) => {
    const body = jsonBody<{ apiKey?: string }>(request);
    try {
      return service.hexideImages.saveKey(body.apiKey);
    } catch (error) {
      if (error instanceof HexideImageError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      return engineError(reply, error);
    }
  });

  app.post("/api/image/generate", async (request, reply) => {
    const body = jsonBody<{ model?: string; prompt?: string; size?: string; n?: number }>(request);
    const model = typeof body.model === "string" ? body.model.trim() : "";
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!model) return reply.code(400).send({ error: "model required" });
    if (!prompt) return reply.code(400).send({ error: "prompt required" });
    if (isHordeModel(model)) {
      const principal = authenticateAdmin(request, service);
      if (!principal) return reply.code(401).send({ error: "unauthorized" });
      try {
        const job = await service.hordeImages.submit({ ...body, model, prompt }, hordeOwner(principal), principal.id);
        return reply.code(202).send({ ok: true, job });
      } catch (error) {
        if (error instanceof HordeError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
        return engineError(reply, error);
      }
    }
    // Hexide 直连生图：不经引擎账号池，走平台自己的密钥托管。
    if (isHexideImageModel(model)) {
      try {
        const result = await service.hexideImages.generate({ model, prompt });
        return {
          ok: true,
          ...result,
          url: `/api/image/files/${encodeURIComponent(result.fileName)}`,
        };
      } catch (error) {
        if (error instanceof HexideImageError) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        return engineError(reply, error);
      }
    }
    try {
      const result = await generateImage({
        gatewayBase: `http://${service.config.host}:${service.config.port}/gw`,
        gatewayKey: service.adminToken,
        dataDir: service.config.dataDir,
        input: { model, prompt, size: body.size, n: body.n },
      });
      return {
        ok: true,
        ...result,
        // 前端拿这个地址去 <img src> 取图（走 admin 鉴权钩子）。
        url: `/api/image/files/${encodeURIComponent(result.fileName)}`,
      };
    } catch (error) {
      if (error instanceof ImageGenError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      return engineError(reply, error);
    }
  });

  /** 取回落盘的图：文件名必须落在 images 目录内（防目录穿越）。 */
  app.get("/api/image/files/:name", async (request, reply) => {
    const { name } = request.params as { name: string };
    const target = resolveImageFile(service.config.dataDir, name);
    if (!target) return reply.code(400).send({ error: "invalid file name" });
    if (!existsSync(target)) return reply.code(404).send({ error: "not found" });
    const contentType = /\.webp$/i.test(name) ? "image/webp" : /\.jpe?g$/i.test(name) ? "image/jpeg" : "image/png";
    return reply.type(contentType).header("x-content-type-options", "nosniff").send(createReadStream(target));
  });
}

export { SESSION_COOKIE };
