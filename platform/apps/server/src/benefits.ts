import type { BenefitRecord, Store } from "@coding-hub/core";
import type { Agent2ApiAdapter, MagpieAdapter } from "@coding-hub/engines";
import type { ProviderAliasSource } from "./aihot-deals.js";

/** 福利接入的目标引擎：账号型走 Agent2API，纯 key/媒体走 Magpie。 */
export type BenefitEngine = "magpie" | "agent2api";

/**
 * 收集引擎真实 provider 清单，供 AIHOT 动态认名。
 * 硬编码别名只覆盖 27 家；这里把 providerOptions 的 label、自定义 provider 的
 * name、Magpie provider 的 name 都变成匹配源，新插件上线无需改代码。
 */
export async function collectProviderSources(
  agent2api: Agent2ApiAdapter,
  magpie: MagpieAdapter,
): Promise<ProviderAliasSource[]> {
  const [options, customs, magpieProviders] = await Promise.all([
    agent2api.providerOptions().catch(() => [] as Array<{ id: string; label: string }>),
    agent2api.customProviders().catch(() => [] as Array<Record<string, unknown>>),
    magpie.providerConfig().then(extractMagpieProviders).catch(() => [] as MagpieProviderShape[]),
  ]);
  return [
    ...options.map((option) => ({ id: option.id, label: option.label, engine: "agent2api" as const })),
    ...customs.map((provider) => ({
      id: String(provider.id ?? ""),
      label: String(provider.name ?? provider.id ?? ""),
      engine: "agent2api" as const,
    })),
    ...magpieProviders.map((provider) => ({
      id: provider.id,
      label: provider.name || provider.id,
      engine: "magpie" as const,
    })),
  ].filter((item) => item.id);
}

/**
 * 免费额度/福利监控。
 *
 * 数据源：open-free-llm-api/awesome-freellm-apis 的 status.json（每日自动健康检查、
 * 31 家 provider / 542 个免费模型）。这份数据自带 base_url 与 api_key_url，正好能
 * 和工厂的账号池、自定义 provider 体系对上。
 *
 * 这里只做「发现与接入」，不代做注册：拿到 key 之后的入库由 onboard 链路完成。
 */

const SOURCE_URL =
  process.env.BENEFITS_SOURCE_URL ||
  "https://raw.githubusercontent.com/open-free-llm-api/awesome-freellm-apis/main/status.json";

export interface BenefitStatusItem extends BenefitRecord {
  /**
   * connected = 已接入且有可用模型；partial = 有账号但模型清单为空（还调不了）；
   * missing = 还没接入
   */
  poolStatus: "connected" | "partial" | "missing";
  /** 命中的接入点：native（原生 provider id）或自定义 provider 名称 */
  matched: string[];
  /** 已登记的可执行模型数；-1 表示原生 provider（目录由引擎管理，不在此统计） */
  modelCount: number;
  /** 最近一次真实调用探测：ok / failed / null（未探测） */
  probeStatus: "ok" | "failed" | null;
  probeError: string;
  probeAt: number | null;
}

export interface BenefitsSnapshot {
  items: BenefitStatusItem[];
  syncedAt: number | null;
  /** 最近一次同步失败原因（成功时清空），让页面能提示「为什么没更新」。 */
  syncError: string | null;
}

type Log = (level: "info" | "warn", message: string) => void;

/** 拉取一份全量快照并整体替换本地表，返回 provider 数量。 */
export async function syncBenefits(store: Store, log: Log): Promise<number> {
  const response = await fetch(SOURCE_URL, {
    headers: { accept: "application/json", "user-agent": "coding-hub-benefits/1.0" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`福利数据源返回 HTTP ${response.status}`);
  const payload = (await response.json()) as { providers?: Array<Record<string, unknown>> };
  const providers = Array.isArray(payload.providers) ? payload.providers : [];

  const rows = providers
    .map((item) => ({
      slug: String(item.slug ?? item.provider ?? ""),
      provider: String(item.provider ?? item.slug ?? ""),
      status: String(item.status ?? "Unknown"),
      freeModels: Number(item.free_models_count ?? 0),
      maxContext: item.max_context == null ? null : Number(item.max_context),
      protocols: Array.isArray(item.verified_protocols) ? item.verified_protocols.map(String) : [],
      tagline: String(item.tagline ?? ""),
      baseUrl: String(item.base_url ?? ""),
      apiKeyUrl: String(item.api_key_url ?? ""),
    }))
    .filter((row) => row.slug && row.provider);

  store.replaceBenefits(rows);
  store.kvSet("benefits_sync_error", "");
  // 用户清掉的条目：同步后不再恢复
  for (const slug of store.listDismissedBenefits()) {
    store.removeBenefit(slug);
  }
  log("info", `benefits 同步完成：${rows.length} 家 provider（数据源 ${SOURCE_URL}）`);
  return rows.length;
}

/** 福利列表 + 与账号池的匹配结果。 */
export async function listBenefitsWithStatus(
  store: Store,
  agent2api: Agent2ApiAdapter,
  magpie?: MagpieAdapter,
): Promise<BenefitsSnapshot> {
  const benefits = store.listBenefits();
  const accounts = store.listAccounts().filter((item) => item.engine === "agent2api");
  const accountProviders = new Set(accounts.map((item) => normalize(item.provider)));
  const probes = new Map(store.listBenefitProbes().map((probe) => [probe.slug, probe]));

  const customProviders = await agent2api
    .customProviders()
    .catch(() => [] as Array<Record<string, unknown>>);
  const customByName = new Map<string, Record<string, unknown>>();
  for (const provider of customProviders) {
    const name = String(provider.name ?? provider.id ?? "");
    if (name) customByName.set(name, provider);
  }
  const magpieProviders = magpie
    ? await magpie.providerConfig().then(extractMagpieProviders).catch(() => [] as MagpieProviderShape[])
    : [];

  const items = benefits.map((benefit) => {
    const matched: string[] = [];
    const slug = normalize(benefit.slug);
    const providerName = normalize(benefit.provider);
    const nativeHit = accountProviders.has(slug) || accountProviders.has(providerName);
    if (nativeHit) matched.push("agent2api:" + (accountProviders.has(slug) ? benefit.slug : benefit.provider));

    // 自定义 provider 用 base_url 的 host 匹配，但要求名称也对得上 ——
    // 否则上游数据里一个填错的 baseUrl 会把别家误判成已接入。
    const host = safeHost(benefit.baseUrl);
    if (host) {
      for (const [name, provider] of customByName) {
        if (safeHost(String(provider.baseUrl ?? "")) === host && namesCompatible(benefit.provider, name)) {
          matched.push(`agent2api:${name}`);
        }
      }
    }

    // Magpie 侧：provider id / name 必须与 slug 或平台名严格相等才算命中。
    // 不做词根模糊匹配 —— 否则 "Kilo Code" 会撞上 "minimax-code" 这种共享
    // 通用词（code/lab/ai）的假阳性，把别家的 provider 标成已接入。
    const magpieHit = magpieProviders.find(
      (provider) =>
        normalize(provider.id) === slug ||
        normalize(provider.name) === slug ||
        normalize(provider.id) === providerName ||
        normalize(provider.name) === providerName,
    );
    if (magpieHit) matched.push(`magpie:${magpieHit.id}`);

    const customModelCount = matched
      .filter((item) => item.startsWith("agent2api:"))
      .reduce((max, item) => {
        const provider = customByName.get(item.slice("agent2api:".length));
        const models = provider?.models;
        return Array.isArray(models) ? Math.max(max, models.length) : max;
      }, 0);
    const magpieModelCount = magpieHit ? (magpieHit.models ?? []).length : 0;
    const modelCount = nativeHit ? -1 : Math.max(customModelCount, magpieModelCount);
    const hasModels = nativeHit || modelCount > 0;

    const poolStatus: BenefitStatusItem["poolStatus"] =
      matched.length === 0 ? "missing" : hasModels ? "connected" : "partial";

    const probe = probes.get(benefit.slug);
    return {
      ...benefit,
      poolStatus,
      matched,
      modelCount,
      probeStatus: (probe?.status as "ok" | "failed" | undefined) ?? null,
      probeError: probe?.error ?? "",
      probeAt: probe?.probedAt ?? null,
    };
  });

  return { items, syncedAt: store.benefitsSyncedAt(), syncError: store.kvGet("benefits_sync_error") || null };
}

interface MagpieProviderShape {
  id: string;
  name: string;
  keys: string[];
  models: string[];
}

/** 供 AIHOT/状态面板复用的 Magpie provider id+name 列表。 */
export async function listMagpieProviderIds(magpie: MagpieAdapter): Promise<string[]> {
  const providers = await magpie.providerConfig().then(extractMagpieProviders).catch(() => [] as MagpieProviderShape[]);
  return providers.flatMap((provider) => [provider.id, provider.name]).filter(Boolean);
}

/** Magpie 的 providers 配置可能是数组、`{providers:[...]}` 或 id→provider 字典。 */
function extractMagpieProviders(raw: Record<string, unknown> | null | undefined): MagpieProviderShape[] {
  if (!raw) return [];
  const container = record(raw.providers) ?? record(raw);
  const values = Array.isArray(raw.providers)
    ? raw.providers
    : Array.isArray(raw)
      ? raw
      : Object.values(container ?? {});
  return values
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => ({
      id: String(item.id ?? item.name ?? ""),
      name: String(item.name ?? item.id ?? ""),
      // Magpie 的 keys 是 KeyAccount 对象（{key: "sk-..."}）；兼容历史字符串形态，
      // 统一归一成纯文本 key 列表（仅用于去重/掩码过滤，不直接回写）。
      keys: Array.isArray(item.keys)
        ? item.keys
            .map((entry) => (typeof entry === "string" ? entry : String(record(entry)?.key ?? "")))
            .filter(Boolean)
        : [],
      models: Array.isArray(item.models)
        ? item.models
            .map((model) =>
              typeof model === "string" ? model : String(record(model)?.id ?? ""),
            )
            .filter(Boolean)
        : [],
    }))
    .filter((item) => item.id);
}

/**
 * 重新拉取某家自定义 provider 的上游模型清单（用于「接入了但模型为空」的补全）。
 * 密钥用接入时存进账号的那把，不需要再传。
 */
export async function refreshBenefitModels(
  store: Store,
  agent2api: Agent2ApiAdapter,
  slug: string,
): Promise<{ provider: string; models: number }> {
  const benefit = store.listBenefits().find((item) => item.slug === slug);
  if (!benefit) throw new Error(`未知福利条目：${slug}`);

  const host = safeHost(benefit.baseUrl);
  const customProviders = await agent2api.customProviders();
  const provider = customProviders.find(
    (item) =>
      safeHost(String(item.baseUrl ?? "")) === host && namesCompatible(benefit.provider, String(item.name ?? "")),
  );
  if (!provider) throw new Error("未找到对应的自定义提供商，请先接入");
  const providerId = String(provider.id ?? "");

  const fetched = await agent2api.fetchCustomModels(providerId);
  const models = Array.isArray(fetched.models) ? fetched.models : [];
  if (models.length) {
    await agent2api.setCustomModels(providerId, models.map((id) => ({ id, enabled: true })));
  }
  return { provider: providerId, models: models.length };
}

export interface BenefitProbeResult {
  slug: string;
  status: "ok" | "failed";
  model: string;
  error: string;
  probedAt: number;
}

/**
 * 真实调用一次，验证接入是否真的可用（模型清单有 ≠ 密钥有效）。
 * 自定义 provider 用已登记模型；原生 provider 从引擎目录里挑一个。
 */
export async function probeBenefit(
  store: Store,
  agent2api: Agent2ApiAdapter,
  slug: string,
): Promise<BenefitProbeResult> {
  const benefit = store.listBenefits().find((item) => item.slug === slug);
  if (!benefit) throw new Error(`未知福利条目：${slug}`);

  const accounts = store.listAccounts().filter((item) => item.engine === "agent2api");
  let providerId = "";
  let model = "";
  let accountId: string | undefined;

  const customProviders = await agent2api.customProviders();
  const host = safeHost(benefit.baseUrl);
  const custom = customProviders.find(
    (item) =>
      safeHost(String(item.baseUrl ?? "")) === host && namesCompatible(benefit.provider, String(item.name ?? "")),
  );
  if (custom) {
    providerId = String(custom.id ?? "");
    const models = (Array.isArray(custom.models) ? custom.models : []).filter(
      (item) => item && item.enabled !== false,
    );
    if (!models.length) throw new Error("该 provider 还没有可用模型，请先拉取模型");
    model = String(models[0].id ?? "");
    const account = accounts.find((item) => item.provider === providerId && item.enabled);
    accountId = account?.engineId;
  } else {
    const options = await agent2api.providerOptions();
    const native = options.find(
      (option) => normalize(option.id) === normalize(benefit.slug) || normalize(option.label) === normalize(benefit.provider),
    );
    if (!native) throw new Error("该 provider 还没接入");
    providerId = native.id;
    const account = accounts.find((item) => normalize(item.provider) === normalize(providerId) && item.enabled);
    if (!account) throw new Error("该 provider 没有可用账号");
    accountId = account.engineId;
    const catalog = await agent2api.models();
    const mine = catalog.find((item) => normalize(item.ownedBy ?? "") === normalize(providerId));
    if (!mine) throw new Error("引擎目录里没有该家的模型");
    model = mine.id;
  }

  const result = await agent2api.testModel({ provider: providerId, model, accountId });
  const data = (result?.data ?? result) as { status?: number; success?: boolean; error?: string | null };
  const ok = data?.success === true || data?.status === 200;
  const error = ok ? "" : String(data?.error ?? "调用失败");
  const probe: BenefitProbeResult = {
    slug,
    status: ok ? "ok" : "failed",
    model,
    error,
    probedAt: Date.now(),
  };
  store.setBenefitProbe(slug, probe.status, model, error);
  return probe;
}

/** 名称是否对得上（共享一个有效词根即认为同一家，避免 baseUrl 填错导致误判）。 */
function namesCompatible(a: string, b: string): boolean {
  const stop = new Set(["ai", "lab", "labs", "api", "cloud", "inc", "llc", "com", "the", "and", "for", "with"]);
  const tokens = (name: string) =>
    name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 2 && !stop.has(token));
  const left = tokens(a);
  const right = tokens(b);
  if (!left.length || !right.length) return false;
  return left.some((token) => right.includes(token));
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function safeHost(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

export interface ConnectResult {
  /**
   * native = Agent2API 原生 provider；custom = 新建 Agent2API 自定义 provider；
   * custom-existing = 复用 Agent2API 自定义 provider；
   * magpie = 新建 Magpie provider；magpie-existing = 复用 Magpie provider。
   */
  mode: "native" | "custom" | "custom-existing" | "magpie" | "magpie-existing";
  engine: BenefitEngine;
  provider: string;
  /** 拉取到的模型数量（自定义 / Magpie 路径）。 */
  models?: number;
  /** custom-existing 时：true = 更新了既有账号的密钥，false = 新建了账号。 */
  updated?: boolean;
  /** custom-existing + mode=add 时：true = 追加了轮换账号（不动旧密钥）。 */
  added?: boolean;
  /** 为什么落到这个引擎（auto 判定的理由）。 */
  reason: string;
  result: Record<string, unknown>;
}

/**
 * 按「各自最擅长」决定一家福利接到哪个引擎。
 *
 * - Agent2API 有原生 provider（workbuddy/qoder/trae/…）→ Agent2API：签到、新手
 *   任务、额度追踪都在账号体系里，只有它做得了。
 * - Magpie 已有同名 provider → 复用，不重复建。
 * - 其余纯 API key → Magpie key 池：多 key 轮换、协议适配、生图/视频/音频都
 *   是那边更强。
 */
export async function resolveBenefitEngine(
  agent2api: Agent2ApiAdapter,
  magpie: MagpieAdapter,
  benefit: BenefitRecord,
  requested: "auto" | BenefitEngine = "auto",
): Promise<{ engine: BenefitEngine; reason: string }> {
  if (requested !== "auto") {
    return { engine: requested, reason: "手动指定" };
  }
  const options = await agent2api.providerOptions().catch(() => []);
  const native = options.find(
    (option) => normalize(option.id) === normalize(benefit.slug) || normalize(option.label) === normalize(benefit.provider),
  );
  if (native) {
    return { engine: "agent2api", reason: `Agent2API 原生 provider（${native.id}）` };
  }
  // agent2api 的自定义 provider（baseUrl host + 名称词根匹配）也算已接入：
  // 否则「更新密钥」会被误路由去 Magpie 建重复家。
  // 调用方可能只 stub 了 providerOptions，这里对缺方法/同步抛错都要兜住。
  const customs = ((await Promise.resolve()
    .then(() => agent2api.customProviders?.())
    .catch(() => [])) ?? []) as Array<Record<string, unknown>>;
  const customHost = safeHost(benefit.baseUrl);
  const custom = customs.find(
    (item) =>
      safeHost(String(item.baseUrl ?? "")) === customHost &&
      namesCompatible(benefit.provider, String(item.name ?? "")),
  );
  if (custom) {
    return { engine: "agent2api", reason: `Agent2API 自定义 provider（${custom.id}）` };
  }
  const providers = await magpie.providerConfig().then(extractMagpieProviders).catch(() => [] as MagpieProviderShape[]);
  const hit = providers.find(
    (provider) =>
      normalize(provider.id) === normalize(benefit.slug) ||
      normalize(provider.name) === normalize(benefit.provider) ||
      normalize(provider.id) === normalize(benefit.provider),
  );
  if (hit) {
    return { engine: "magpie", reason: `Magpie 已有 provider（${hit.id}）` };
  }
  return { engine: "magpie", reason: "纯 API key，进 Magpie key 池（多 key 轮换 + 协议/媒体能力）" };
}

/** 用 key 直接问上游要模型清单；失败返回空数组，不阻塞接入。 */
async function fetchUpstreamModels(baseUrl: string, token: string): Promise<string[]> {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (!base) return [];
  const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return [];
    const payload = (await response.json()) as { data?: Array<{ id?: unknown }> };
    return (payload.data ?? [])
      .map((item) => String(item.id ?? ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "benefit"
  );
}

/** Magpie 读回的 key 是掩码；掩码绝不能写回去，否则会毁掉已有密钥。 */
function looksMasked(value: string): boolean {
  return !value || value.includes("*") || value.length < 20;
}

/** 把一家 provider 接进 Magpie：建 provider（或复用），灌 key，拉模型。 */
export async function connectMagpieProvider(
  magpie: MagpieAdapter,
  input: { name: string; slug: string; baseUrl: string; token: string },
  reason: string,
): Promise<ConnectResult> {
  const providers = await magpie.providerConfig().then(extractMagpieProviders).catch(() => [] as MagpieProviderShape[]);
  const hit = providers.find(
    (provider) =>
      normalize(provider.id) === normalize(input.slug) ||
      normalize(provider.name) === normalize(input.name) ||
      normalize(provider.id) === normalize(input.name),
  );
  const id = hit?.id ?? slugify(input.slug || input.name);
  const models = await fetchUpstreamModels(input.baseUrl, input.token);
  // 已有 provider：只回写非掩码的真实 key，避免把 "***" 存进去。
  const existingKeys = (hit?.keys ?? []).filter((key) => !looksMasked(key));
  const keys = [...new Set([...existingKeys, input.token])];
  const body: Record<string, unknown> = {
    id,
    name: hit?.name || input.name,
    key: input.token,
    // Magpie 的 /api/provider/save 里 keys 必须是 KeyAccount 对象数组（{key}），
    // 传字符串会 400: cannot unmarshal string into ...provider.KeyAccount。
    keys: keys.map((key) => ({ key })),
    // chat 是聊天端点 URL（字符串）。布尔 true 是老 schema 的开关写法，
    // 现在会 400: cannot unmarshal bool into Go struct field .Provider.chat of type string。
    chat: input.baseUrl,
  };
  const mergedModels = models.length ? models : (hit?.models ?? []);
  if (mergedModels.length) body.models = mergedModels;
  const result = await magpie.saveProvider(body);
  return {
    mode: hit ? "magpie-existing" : "magpie",
    engine: "magpie",
    provider: id,
    models: models.length,
    reason,
    result,
  };
}

export interface ProviderMeta {
  name: string;
  baseUrl: string;
  apiKeyUrl?: string;
  token: string;
  engine?: "auto" | BenefitEngine;
}

/**
 * 用注册表元数据接入（AIHOT 条目走这里）：有 base_url 就能接，不必先在
 * benefits 表里。默认进 Magpie key 池；显式指定 agent2api 时建自定义 provider。
 */
export async function connectProviderByMeta(
  agent2api: Agent2ApiAdapter,
  magpie: MagpieAdapter,
  meta: ProviderMeta,
): Promise<ConnectResult> {
  const engine: BenefitEngine =
    meta.engine && meta.engine !== "auto" ? meta.engine : meta.baseUrl ? "magpie" : "agent2api";
  const reason =
    engine === "magpie" ? "有 base_url，进 Magpie key 池（多 key 轮换 + 协议/媒体）" : "手动指定 Agent2API";
  if (engine === "magpie") {
    return connectMagpieProvider(
      magpie,
      { name: meta.name, slug: slugify(meta.name), baseUrl: meta.baseUrl, token: meta.token },
      reason,
    );
  }
  if (!meta.baseUrl) throw new Error("缺少 base_url，无法接入 Agent2API");
  const host = safeHost(meta.baseUrl);
  const existing = await agent2api.customProviders();
  const found = existing.find((provider) => safeHost(String(provider.baseUrl ?? "")) === host);
  const models = await fetchUpstreamModels(meta.baseUrl, meta.token);
  if (found) {
    const providerId = String(found.id ?? "");
    const result = await agent2api.createAccount({
      provider: providerId,
      apiKey: meta.token,
      name: meta.name,
    });
    return { mode: "custom-existing", engine: "agent2api", provider: providerId, models: models.length, reason, result };
  }
  const created = await agent2api.createCustomProvider({
    name: meta.name,
    baseUrl: meta.baseUrl,
    apiKey: meta.token,
  });
  const createdProvider = (created as { provider?: Record<string, unknown> }).provider ?? {};
  const providerId = String(createdProvider.id ?? "");
  if (!providerId) throw new Error("自定义提供商创建失败：未返回 provider id");
  if (models.length) {
    await agent2api.setCustomModels(providerId, models.map((id) => ({ id, enabled: true }))).catch(() => undefined);
  }
  return { mode: "custom", engine: "agent2api", provider: providerId, models: models.length, reason, result: created };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 一键接入：把一家福利 provider 用你提供的密钥接进账号池。
 *
 * 原生 provider（如 ModelScope）直接建账号；其余走自定义 provider
 * （base_url + apiKey），并顺带拉取上游模型清单。注册新账号不在这里发生 ——
 * 密钥需要你本人在平台获取。
 */
export async function connectBenefit(
  store: Store,
  agent2api: Agent2ApiAdapter,
  magpie: MagpieAdapter,
  input: { slug: string; token: string; name?: string; engine?: "auto" | BenefitEngine; mode?: "update" | "add" },
): Promise<ConnectResult> {
  const benefit = store.listBenefits().find((item) => item.slug === input.slug);
  if (!benefit) throw new Error(`未知福利条目：${input.slug}`);

  const decided = await resolveBenefitEngine(agent2api, magpie, benefit, input.engine ?? "auto");
  if (decided.engine === "magpie") {
    return connectMagpieProvider(
      magpie,
      { name: input.name || benefit.provider, slug: benefit.slug, baseUrl: benefit.baseUrl, token: input.token },
      decided.reason,
    );
  }

  // 引擎原生支持 → 直接入账号池
  const options = await agent2api.providerOptions();
  const native = options.find(
    (option) => normalize(option.id) === normalize(benefit.slug) || normalize(option.label) === normalize(benefit.provider),
  );
  if (native) {
    const result = await agent2api.createAccount({
      provider: native.id,
      token: input.token,
      name: input.name ?? benefit.provider,
    });
    return { mode: "native", engine: "agent2api", provider: native.id, reason: decided.reason, result };
  }

  // 否则走自定义 provider：base_url 的 host 相同则复用，否则新建
  const host = safeHost(benefit.baseUrl);
  const existing = await agent2api.customProviders();
  const found = existing.find((provider) => safeHost(String(provider.baseUrl ?? "")) === host);

  if (found) {
    const providerId = String(found.id ?? "");
    // 该 provider 已有账号 → 更新密钥（避免同一 provider 堆叠重复账号）或追加轮换账号；没有则新建
    const accounts = store.listAccounts().filter((item) => item.engine === "agent2api");
    const providerAccounts = accounts.filter((item) => item.provider === providerId);
    const existingAccount = providerAccounts.find((item) => item.enabled);
    if (existingAccount && input.mode !== "add") {
      const result = await agent2api.updateAccount(existingAccount.engineId, { apiKey: input.token });
      return { mode: "custom-existing", engine: "agent2api", provider: providerId, updated: true, reason: decided.reason, result };
    }
    if (existingAccount) {
      // 追加轮换：同一 provider 下再入一个账号，引擎按优先级自动轮换，旧密钥原样保留
      const suffix = providerAccounts.length + 1;
      const result = await agent2api.createAccount({
        provider: providerId,
        apiKey: input.token,
        name: `${input.name ?? benefit.provider} ${suffix}`,
      });
      return {
        mode: "custom-existing",
        engine: "agent2api",
        provider: providerId,
        updated: false,
        added: true,
        reason: decided.reason,
        result,
      };
    }
    const result = await agent2api.createAccount({
      provider: providerId,
      apiKey: input.token,
      name: input.name ?? benefit.provider,
    });
    return { mode: "custom-existing", engine: "agent2api", provider: providerId, updated: false, reason: decided.reason, result };
  }

  const created = await agent2api.createCustomProvider({
    name: benefit.provider,
    baseUrl: benefit.baseUrl,
    apiKey: input.token,
  });
  const createdProvider = (created as { provider?: Record<string, unknown> }).provider ?? {};
  const providerId = String(createdProvider.id ?? "");
  if (!providerId) throw new Error("自定义提供商创建失败：未返回 provider id");

  // 模型清单是锦上添花：拉取失败不阻塞接入
  let modelCount = 0;
  try {
    const fetched = await agent2api.fetchCustomModels(providerId);
    const models = Array.isArray(fetched.models) ? fetched.models : [];
    if (models.length) {
      await agent2api.setCustomModels(providerId, models.map((id) => ({ id, enabled: true })));
      modelCount = models.length;
    }
  } catch {
    modelCount = 0;
  }

  return { mode: "custom", engine: "agent2api", provider: providerId, models: modelCount, reason: decided.reason, result: created };
}
