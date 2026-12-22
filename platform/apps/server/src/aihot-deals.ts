import type { AihotDealRecord, DealFeedRow, Store } from "@coding-hub/core";
import { fetchAihotFreeTokens, resolveProviderId, type AihotDeal } from "./aihot.js";
import { matchRegistryEntry, type ProviderRegistryEntry } from "./provider-registry.js";

/**
 * AIHOT 福利（Token 羊毛）的同步与展示。
 *
 * 与 awesome-free-llm-apis 的 provider 清单互补：
 *   - 那边给的是「这家有免费 API，去创建 key」；
 *   - 这边给的是「具体哪个活动、领多少、怎么领、官方链接在哪、要不要实名」。
 * 两条数据源合并后，工厂既能回答「还有哪些免费 API 没接」，也能回答「现在有什么活动能薅」。
 */

type Log = (level: "info" | "warn", message: string) => void;

export interface AihotStatusItem extends AihotDealRecord {
  /** 工厂里是否已有这个 provider 的账号（两个引擎都算） */
  inPool: boolean;
  /** 账号数（Agent2API）；Magpie 侧按 provider 计 1 */
  accountCount: number;
  /** 这个活动是否已过期 */
  expired: boolean;
  /** 引擎是否真的支持这个 provider（决定「接入」按钮是否可用） */
  onboardable: boolean;
  /** 已经落在哪个引擎（两边都没有时为 null）。 */
  engine: "agent2api" | "magpie" | null;
  /** 注册表补出的元数据（base_url / 注册入口 / 协议），让「看到」可接。 */
  registry: ProviderRegistryEntry | null;
  /** 有 base_url 就能在拿到 key 后一键接入（自定义 provider / Magpie）。 */
  connectable: boolean;
  /** 今日签到状态（引擎按 provider 聚合）；未接入/不支持时为 null。 */
  checkin: { done: number; total: number } | null;
}

/** 动态识别用的 provider 事实来源：引擎真实清单（label/name 才有意义）。 */
export interface ProviderAliasSource {
  id: string;
  label?: string;
  engine: "agent2api" | "magpie";
}

/** 通用词不做匹配依据，否则 "Kilo Code" 会撞上 "minimax-code"。 */
const STOP_TOKENS = new Set([
  "ai", "api", "app", "cloud", "code", "com", "dev", "free", "gpt", "hub", "inc", "lab", "labs",
  "llm", "max", "model", "models", "new", "open", "platform", "portal", "pro", "studio", "the",
  "and", "for", "with", "chat", "智能", "科技", "网络", "信息", "技术", "数据", "计算", "中国",
]);

function tokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5]+/)
    .filter((token) => token.length >= 2 && !STOP_TOKENS.has(token));
}

/**
 * 把 AIHOT 的平台名对到引擎真实 provider。
 *
 * 硬编码别名只覆盖 27 家，剩下 43 条只能「看」不能「接」。这里改用引擎返回的
 * 真实 label/name 做词根匹配（"腾讯 WorkBuddy" ↔ "WorkBuddy"），新插件上线
 * 无需改代码。
 */
export function matchProviderId(
  name: string,
  sources: ProviderAliasSource[],
): { id: string; engine: "agent2api" | "magpie" } | null {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  for (const source of sources) {
    const label = (source.label ?? "").trim().toLowerCase();
    if (label === key || source.id.toLowerCase() === key) {
      return { id: source.id, engine: source.engine };
    }
  }
  const nameTokens = tokens(name);
  if (!nameTokens.length) return null;
  const overlaps = (left: string[], right: string[]): boolean =>
    left.some((token) => right.some((other) => token.includes(other) || other.includes(token)));
  for (const source of sources) {
    const labelTokens = tokens(source.label || source.id);
    // token 相等或互相包含（"商汤小浣熊" ⊃ "小浣熊"、"豆包" ⊂ "豆包工作"）。
    // 通用词已在 tokens() 里剔除，所以不会退化成 "code" 撞 "minimax-code"。
    if (labelTokens.length && (nameTokens.some((token) => labelTokens.includes(token)) || overlaps(nameTokens, labelTokens))) {
      return { id: source.id, engine: source.engine };
    }
  }
  return null;
}

/** 拉取并整体替换本地快照。 */
export async function syncAihotDeals(store: Store, log: Log): Promise<number> {
  const snapshot = await fetchAihotFreeTokens();
  const rows = snapshot.deals.map((deal) => toRecord(deal));
  store.replaceAihotDeals(rows);
  store.kvSet("aihot_sync_error", "");
  log("info", `AIHOT 羊毛同步完成：${rows.length} 条（来源 ${snapshot.sourceUrl}）`);
  return rows.length;
}

function toRecord(deal: AihotDeal): Omit<AihotDealRecord, "fetchedAt"> {
  return {
    id: deal.id,
    kind: deal.kind,
    title: deal.title,
    provider: deal.provider,
    detail: deal.detail,
    url: deal.url,
    evidence: deal.evidence,
    validity: deal.validity,
    label: deal.label,
    face: deal.face,
    yuan: deal.yuan,
    models: deal.models,
    endsAt: deal.endsAt,
    clientOnly: deal.clientOnly,
    desktopOnly: deal.desktopOnly,
    realName: deal.realName,
    studentOnly: deal.studentOnly,
    autoRenews: deal.autoRenews,
    verifiedAt: deal.verifiedAt,
    tags: deal.tags,
    providerId: resolveProviderId(deal.provider),
  };
}

/** 列表 + 与账号池的对照（哪家已经在池子里、哪家引擎真能接）。 */
export function listAihotDealsWithStatus(
  store: Store,
  engineProviderIds: string[] = [],
  magpieProviderIds: string[] = [],
  providerSources: ProviderAliasSource[] = [],
  checkinByProvider: Map<string, { done: number; total: number }> = new Map(),
): {
  items: AihotStatusItem[];
  syncedAt: number | null;
  syncError: string | null;
} {
  const accounts = store.listAccounts().filter((item) => item.engine === "agent2api");
  const counts = new Map<string, number>();
  for (const account of accounts) {
    counts.set(account.provider, (counts.get(account.provider) || 0) + 1);
  }
  const engineSet = new Set(engineProviderIds);
  const magpieSet = new Set(magpieProviderIds.map((id) => id.toLowerCase()));
  const now = Date.now();
  const items = store.listAihotDeals().map((deal) => {
    const storedCount = deal.providerId ? counts.get(deal.providerId) || 0 : 0;
    // 硬编码别名认不出的，用引擎真实 label/name 动态匹配。
    const dynamic = deal.providerId ? null : matchProviderId(deal.provider, providerSources);
    const effectiveId = deal.providerId || dynamic?.id || "";
    const dynamicCount = effectiveId ? counts.get(effectiveId) || 0 : 0;
    const accountCount = storedCount || dynamicCount;
    const expired = deal.endsAt ? Date.parse(deal.endsAt) < now : false;
    const magpieHit =
      magpieSet.has(deal.provider.toLowerCase()) ||
      (deal.providerId ? magpieSet.has(deal.providerId.toLowerCase()) : false) ||
      dynamic?.engine === "magpie";
    const engine: AihotStatusItem["engine"] =
      accountCount > 0 ? "agent2api" : magpieHit ? "magpie" : dynamic?.engine ?? null;
    const registry = matchRegistryEntry(deal.provider);
    // 签到状态按 providerId 对；动态识别出的 provider 也能对上。
    const checkin = effectiveId ? checkinByProvider.get(effectiveId) ?? null : null;
    return {
      ...deal,
      providerId: effectiveId,
      inPool: Boolean(engine),
      accountCount: accountCount > 0 ? accountCount : magpieHit ? 1 : 0,
      expired,
      onboardable: Boolean(effectiveId) && (engineSet.has(effectiveId) || magpieHit),
      engine,
      registry,
      connectable: Boolean(registry?.baseUrl),
      checkin,
    };
  });
  return { items, syncedAt: store.aihotSyncedAt(), syncError: store.kvGet("aihot_sync_error") || null };
}

/** 聚合条目 + 引擎事实（能否接、接在哪、今日领取）。 */
export interface DealItem {
  id: string;
  source: string;
  sourceName: string;
  provider: string;
  title: string;
  detail: string;
  url: string;
  yuan: number | null;
  endsAt: string | null;
  kind: string;
  baseUrl: string;
  apiKeyUrl: string;
  worth: number | null;
  code: string;
  firstSeenAt: number;
  fetchedAt: number;
  // 以下来自 AIHOT 活动明细（provider 级源为空）
  validity: string;
  face: string;
  models: string[];
  tags: string[];
  clientOnly: boolean;
  desktopOnly: boolean;
  realName: boolean;
  studentOnly: boolean;
  // 引擎事实
  providerId: string;
  inPool: boolean;
  accountCount: number;
  expired: boolean;
  onboardable: boolean;
  connectable: boolean;
  engine: "agent2api" | "magpie" | null;
  registry: ProviderRegistryEntry | null;
  checkin: { done: number; total: number } | null;
}

/** 把 deal_feed 的行装饰成 UI 需要的样子（匹配引擎、注册表、签到）。 */
export function decorateDealFeed(input: {
  store: Store;
  rows: DealFeedRow[];
  engineProviderIds: string[];
  magpieProviderIds: string[];
  providerSources: ProviderAliasSource[];
  checkinByProvider: Map<string, { done: number; total: number }>;
}): DealItem[] {
  const aihotById = new Map<string, AihotDealRecord>(
    input.store.listAihotDeals().map((record) => [`aihot:${record.id}`, record]),
  );
  const engineSet = new Set(input.engineProviderIds);
  const magpieSet = new Set(input.magpieProviderIds.map((id) => id.toLowerCase()));
  const accounts = input.store.listAccounts().filter((item) => item.engine === "agent2api");
  const counts = new Map<string, number>();
  for (const account of accounts) counts.set(account.provider, (counts.get(account.provider) || 0) + 1);
  const now = Date.now();

  return input.rows.map((row): DealItem => {
    const aihot = row.source === "aihot" ? aihotById.get(row.id) : undefined;
    const dynamic = matchProviderId(row.provider, input.providerSources);
    const registry = matchRegistryEntry(row.provider);
    const effectiveId = aihot?.providerId || dynamic?.id || "";
    const accountCount = effectiveId ? counts.get(effectiveId) || 0 : 0;
    const magpieHit = magpieSet.has(row.provider.toLowerCase()) || dynamic?.engine === "magpie";
    const engine: DealItem["engine"] =
      accountCount > 0 ? "agent2api" : magpieHit ? "magpie" : dynamic?.engine ?? null;
    const baseUrl = row.baseUrl || registry?.baseUrl || "";
    const apiKeyUrl = row.apiKeyUrl || registry?.apiKeyUrl || aihot?.url || "";
    const checkin = effectiveId ? input.checkinByProvider.get(effectiveId) ?? null : null;
    return {
      id: row.id,
      source: row.source,
      sourceName: row.sourceName,
      provider: row.provider,
      title: row.title,
      detail: row.detail,
      url: row.url,
      yuan: row.yuan,
      endsAt: row.endsAt,
      kind: row.kind,
      baseUrl,
      apiKeyUrl,
      worth: row.worth,
      code: row.code,
      firstSeenAt: row.firstSeenAt ?? row.fetchedAt,
      fetchedAt: row.fetchedAt,
      validity: aihot?.validity ?? "",
      face: aihot?.face ?? "",
      models: aihot?.models ?? [],
      tags: aihot?.tags ?? [],
      clientOnly: aihot?.clientOnly ?? false,
      desktopOnly: aihot?.desktopOnly ?? false,
      realName: aihot?.realName ?? false,
      studentOnly: aihot?.studentOnly ?? false,
      providerId: effectiveId,
      inPool: Boolean(engine),
      accountCount: accountCount > 0 ? accountCount : magpieHit ? 1 : 0,
      expired: row.endsAt ? Date.parse(row.endsAt) < now : false,
      onboardable: Boolean(effectiveId) && (engineSet.has(effectiveId) || magpieHit),
      connectable: Boolean(baseUrl),
      engine,
      registry,
      checkin,
    };
  });
}
