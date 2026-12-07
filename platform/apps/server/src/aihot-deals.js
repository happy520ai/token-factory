import { fetchAihotFreeTokens, resolveProviderId } from "./aihot.js";
import { matchRegistryEntry } from "./provider-registry.js";
import { enrichDeal } from "./deal-enrichment.js";
/** 通用词不做匹配依据，否则 "Kilo Code" 会撞上 "minimax-code"。 */
const STOP_TOKENS = new Set([
    "ai", "api", "app", "cloud", "code", "com", "dev", "free", "gpt", "hub", "inc", "lab", "labs",
    "llm", "max", "model", "models", "new", "open", "platform", "portal", "pro", "studio", "the",
    "and", "for", "with", "chat", "智能", "科技", "网络", "信息", "技术", "数据", "计算", "中国",
]);
function tokens(value) {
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
export function matchProviderId(name, sources) {
    const key = name.trim().toLowerCase();
    if (!key)
        return null;
    for (const source of sources) {
        const label = (source.label ?? "").trim().toLowerCase();
        if (label === key || source.id.toLowerCase() === key) {
            return { id: source.id, engine: source.engine };
        }
    }
    const nameTokens = tokens(name);
    if (!nameTokens.length)
        return null;
    const overlaps = (left, right) => left.some((token) => right.some((other) => token.includes(other) || other.includes(token)));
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
export async function syncAihotDeals(store, log) {
    const snapshot = await fetchAihotFreeTokens();
    const rows = snapshot.deals.map((deal) => toRecord(deal));
    store.replaceAihotDeals(rows);
    store.kvSet("aihot_sync_error", "");
    log("info", `AIHOT 羊毛同步完成：${rows.length} 条（来源 ${snapshot.sourceUrl}）`);
    return rows.length;
}
function toRecord(deal) {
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
export function listAihotDealsWithStatus(store, engineProviderIds = [], magpieProviderIds = [], providerSources = [], checkinByProvider = new Map()) {
    const accounts = store.listAccounts().filter((item) => item.engine === "agent2api");
    const counts = new Map();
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
        const magpieHit = magpieSet.has(deal.provider.toLowerCase()) ||
            (deal.providerId ? magpieSet.has(deal.providerId.toLowerCase()) : false) ||
            dynamic?.engine === "magpie";
        const engine = accountCount > 0 ? "agent2api" : magpieHit ? "magpie" : dynamic?.engine ?? null;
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
/** 把 deal_feed 的行装饰成 UI 需要的样子（匹配引擎、注册表、签到）。 */
export function decorateDealFeed(input) {
    const aihotById = new Map(input.store.listAihotDeals().map((record) => [`aihot:${record.id}`, record]));
    const engineSet = new Set(input.engineProviderIds);
    const magpieSet = new Set(input.magpieProviderIds.map((id) => id.toLowerCase()));
    const accounts = input.store.listAccounts().filter((item) => item.engine === "agent2api");
    const counts = new Map();
    for (const account of accounts)
        counts.set(account.provider, (counts.get(account.provider) || 0) + 1);
    const now = Date.now();
    return input.rows.map((row) => {
        const aihot = row.source === "aihot" ? aihotById.get(row.id) : undefined;
        const dynamic = matchProviderId(row.provider, input.providerSources);
        const registry = matchRegistryEntry(row.provider);
        const effectiveId = aihot?.providerId || dynamic?.id || "";
        const accountCount = effectiveId ? counts.get(effectiveId) || 0 : 0;
        const magpieHit = magpieSet.has(row.provider.toLowerCase()) || dynamic?.engine === "magpie";
        const engine = accountCount > 0 ? "agent2api" : magpieHit ? "magpie" : dynamic?.engine ?? null;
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
            worth: row.worth ?? null,
            code: row.code ?? "",
            fetchedAt: row.fetchedAt,
            firstSeenAt: row.firstSeenAt || row.fetchedAt,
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
            ...enrichDeal({ ...row, firstSeenAt: row.firstSeenAt || row.fetchedAt }),
        };
    });
}
//# sourceMappingURL=aihot-deals.js.map