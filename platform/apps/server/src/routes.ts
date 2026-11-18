import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { GatewayDebugSettings } from "@coding-hub/core";
import { authenticateAdmin, clearSessionCookie, createSessionToken, setSessionCookie, SESSION_COOKIE } from "./auth.js";
import { connectBenefit, listBenefitsWithStatus, probeBenefit, refreshBenefitModels, syncBenefits } from "./benefits.js";
import { listAihotDealsWithStatus, syncAihotDeals } from "./aihot-deals.js";
import { listOnboardCapabilities, onboardWithToken, pollOnboard, startOnboard } from "./onboard.js";
import { rawBody } from "./gateway.js";
import type { PlatformService } from "./service.js";

type EngineId = "magpie" | "agent2api";
const ENGINE_IDS = new Set<EngineId>(["magpie", "agent2api"]);

function jsonBody<T>(request: FastifyRequest): T {
  const raw = rawBody(request);
  if (!raw.length) return {} as T;
  return JSON.parse(raw.toString("utf8")) as T;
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

export function requireAdmin(service: PlatformService) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!authenticateAdmin(request, service)) unauthorized(reply);
  };
}

/** Routes that require an authenticated admin; everything below is admin-only. */
export function registerControlRoutes(app: FastifyInstance, service: PlatformService): void {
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

  app.get("/api/routing-policy", async () => service.routingPolicy.snapshot());

  app.post("/api/routing-policy/run", async () => service.routingPolicy.runNow());

  // 每日推荐：GET 走 60 秒缓存，POST 强制重算（控制台「刷新」按钮）。
  app.get("/api/recommendations", async () => service.recommendationEngine.snapshot(false));

  app.post("/api/recommendations/refresh", async () => service.recommendationEngine.snapshot(true));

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
    const body = jsonBody<{ providerId?: string; models?: Array<Record<string, unknown>> }>(request);
    const providerId = body.providerId?.trim();
    if (!providerId) return reply.code(400).send({ error: "providerId required" });
    if (!Array.isArray(body.models)) return reply.code(400).send({ error: "models must be an array" });
    try {
      const result = await service.adapters.agent2api.setCustomModels(providerId, body.models);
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

  app.post("/api/agent2api/accounts", async (request, reply) => {
    const body = jsonBody<{ provider?: string; name?: string; fields?: Record<string, unknown> }>(request);
    const provider = body.provider?.trim();
    if (!provider) return reply.code(400).send({ error: "provider required" });
    const fields = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields)
      ? body.fields
      : {};
    const input: Record<string, unknown> = { ...fields, provider };
    if (body.name?.trim()) input.name = body.name.trim();
    try {
      const result = await service.adapters.agent2api.createAccount(input);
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
      return await service.adapters.agent2api.growthTask(id, code, mode);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/accounts/:id/growth/school", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = jsonBody<Record<string, unknown>>(request);
    try {
      return await service.adapters.agent2api.growthSchool(id, body);
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/accounts/:id/growth/travel", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await service.adapters.agent2api.growthTravel(id);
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
      return await service.adapters.agent2api.runTravelSchedule();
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
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── 免费额度/福利监控 ────────────────────────────────────────────────
  app.get("/api/benefits", async (_request, reply) => {
    try {
      return await listBenefitsWithStatus(service.store, service.adapters.agent2api);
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

  // 一键接入：填密钥 → 自动入池（原生 provider 直接建账号；其余建自定义 provider）
  app.post("/api/benefits/connect", async (request, reply) => {
    const body = jsonBody<{ slug?: string; token?: string; name?: string }>(request);
    const slug = body.slug?.trim();
    const token = body.token?.trim();
    if (!slug) return reply.code(400).send({ error: "slug required" });
    if (!token) return reply.code(400).send({ error: "token required" });
    try {
      const result = await connectBenefit(service.store, service.adapters.agent2api, {
        slug,
        token,
        name: body.name?.trim(),
      });
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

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
      if (!result.pending && result.accountId) await service.aggregator.tick();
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
      await service.aggregator.tick();
      return { ok: true, ...result };
    } catch (error) {
      return engineError(reply, error);
    }
  });

  // ── AIHOT Token 羊毛 ─────────────────────────────────────────────────
  app.get("/api/aihot/deals", async (_request, reply) => {
    try {
      const capabilities = await listOnboardCapabilities(service.adapters.agent2api);
      return listAihotDealsWithStatus(
        service.store,
        capabilities.map((cap) => cap.providerId),
      );
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/aihot/deals/refresh", async (_request, reply) => {
    try {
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
      await service.aggregator.tick();
      return result;
    } catch (error) {
      return engineError(reply, error);
    }
  });

  app.post("/api/agent2api/usage/refresh", async (_request, reply) => {
    try {
      const result = await service.adapters.agent2api.refreshUsageDetailed();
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
}

export { SESSION_COOKIE };
