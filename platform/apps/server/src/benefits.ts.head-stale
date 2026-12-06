import type { BenefitRecord, Store } from "@coding-hub/core";
import type { Agent2ApiAdapter } from "@coding-hub/engines";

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

  const items = benefits.map((benefit) => {
    const matched: string[] = [];
    const slug = normalize(benefit.slug);
    const providerName = normalize(benefit.provider);
    const nativeHit = accountProviders.has(slug) || accountProviders.has(providerName);
    if (nativeHit) matched.push("native");

    // 自定义 provider 用 base_url 的 host 匹配，但要求名称也对得上 ——
    // 否则上游数据里一个填错的 baseUrl 会把别家误判成已接入。
    const host = safeHost(benefit.baseUrl);
    if (host) {
      for (const [name, provider] of customByName) {
        if (safeHost(String(provider.baseUrl ?? "")) === host && namesCompatible(benefit.provider, name)) {
          matched.push(name);
        }
      }
    }

    let modelCount = -1;
    if (!nativeHit && matched.length > 0) {
      const provider = customByName.get(matched[matched.length - 1] ?? "");
      const models = provider?.models;
      modelCount = Array.isArray(models) ? models.length : 0;
    }

    const poolStatus: BenefitStatusItem["poolStatus"] =
      matched.length === 0 ? "missing" : nativeHit || modelCount > 0 ? "connected" : "partial";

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

  return { items, syncedAt: store.benefitsSyncedAt() };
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
  /** native = 引擎原生 provider；custom = 新建自定义 provider；custom-existing = 复用已有自定义 provider */
  mode: "native" | "custom" | "custom-existing";
  provider: string;
  /** 拉取到的模型数量（仅自定义路径） */
  models?: number;
  /** custom-existing 时：true = 更新了既有账号的密钥，false = 新建了账号 */
  updated?: boolean;
  result: Record<string, unknown>;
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
  input: { slug: string; token: string; name?: string },
): Promise<ConnectResult> {
  const benefit = store.listBenefits().find((item) => item.slug === input.slug);
  if (!benefit) throw new Error(`未知福利条目：${input.slug}`);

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
    return { mode: "native", provider: native.id, result };
  }

  // 否则走自定义 provider：base_url 的 host 相同则复用，否则新建
  const host = safeHost(benefit.baseUrl);
  const existing = await agent2api.customProviders();
  const found = existing.find((provider) => safeHost(String(provider.baseUrl ?? "")) === host);

  if (found) {
    const providerId = String(found.id ?? "");
    // 该 provider 已有账号 → 更新密钥（避免同一 provider 堆叠重复账号）；没有则新建
    const accounts = store.listAccounts().filter((item) => item.engine === "agent2api");
    const existingAccount = accounts.find((item) => item.provider === providerId && item.enabled);
    if (existingAccount) {
      const result = await agent2api.updateAccount(existingAccount.engineId, { apiKey: input.token });
      return { mode: "custom-existing", provider: providerId, updated: true, result };
    }
    const result = await agent2api.createAccount({
      provider: providerId,
      apiKey: input.token,
      name: input.name ?? benefit.provider,
    });
    return { mode: "custom-existing", provider: providerId, updated: false, result };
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

  return { mode: "custom", provider: providerId, models: modelCount, result: created };
}
