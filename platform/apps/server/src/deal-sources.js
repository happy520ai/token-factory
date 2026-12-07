import { fetchAihotFreeTokens, parseAihotAll } from "./aihot.js";
import { matchRegistryEntry } from "./provider-registry.js";
import { fetchWithRetry } from "./net.js";
import { MARKDOWN_SOURCES } from "./markdown-sources.js";
import { RADAR_SOURCES } from "./radar-sources.js";
import { enrichDeal } from "./deal-enrichment.js";
/**
 * 多源羊毛聚合。
 *
 * 每个源独立抓取、独立全量替换（源内下架条目会被清掉），一个源失败不影响
 * 其它源。归一化到 `deal_feed`，UI 看到的是合并去重后的列表。
 *
 * 已接入：
 * - `aihot` —— aihot.news/free-tokens，活动级（每日/每月/限时、额度、到期）。
 * - `freellm` —— awesome-freellm-apis 的 status.json，provider 级（base_url、
 *   注册入口、免费模型数），补上 AIHOT 缺的「怎么接」。
 */
const FREELLM_STATUS_URL = process.env.FREELLM_STATUS_URL ||
    "https://raw.githubusercontent.com/open-free-llm-api/awesome-freellm-apis/main/status.json";
function fromAihot(deal) {
    return {
        id: `aihot:${deal.id}`,
        source: "aihot",
        sourceName: "AIHOT Token 羊毛",
        provider: deal.provider,
        title: deal.title,
        detail: deal.detail,
        url: deal.url,
        yuan: deal.yuan,
        endsAt: deal.endsAt,
        kind: deal.kind,
        baseUrl: "",
        apiKeyUrl: "",
        worth: null,
        code: "",
    };
}
/** AIHOT 活动源：复用现有解析，保证与「Token 羊毛」页一致。 */
const aihotSource = {
    id: "aihot",
    name: "AIHOT Token 羊毛",
    homepage: "https://aihot.news/free-tokens",
    async fetch() {
        const snapshot = await fetchAihotFreeTokens();
        return snapshot.deals.map(fromAihot);
    },
};
/** freellm provider 源：provider 级，自带 base_url / 注册入口。 */
const freellmSource = {
    id: "freellm",
    name: "awesome-freellm-apis",
    homepage: "https://github.com/open-free-llm-api/awesome-freellm-apis",
    async fetch() {
        const response = await fetchWithRetry(FREELLM_STATUS_URL, {
            headers: { "user-agent": "coding-hub-benefits/1.0", accept: "application/json" },
            signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok)
            throw new Error(`freellm 返回 HTTP ${response.status}`);
        const payload = (await response.json());
        const providers = Array.isArray(payload.providers) ? payload.providers : [];
        return providers
            .map((item) => {
            const provider = String(item.provider ?? item.slug ?? "");
            const slug = String(item.slug ?? provider);
            const tagline = String(item.tagline ?? "");
            const count = Number(item.free_models_count ?? 0);
            return {
                id: `freellm:${slug}`,
                source: "freellm",
                sourceName: "awesome-freellm-apis",
                provider,
                title: count ? `${provider} · ${count} 个免费模型` : `${provider} · 免费 API`,
                detail: tagline,
                url: String(item.api_key_url ?? item.base_url ?? ""),
                yuan: null,
                endsAt: null,
                kind: "free",
                baseUrl: String(item.base_url ?? ""),
                apiKeyUrl: String(item.api_key_url ?? ""),
                worth: null,
                code: "",
            };
        })
            .filter((row) => row.provider);
    },
};
/** 命中任一关键词才算「可能是活动」；宁缺毋滥，避免把行业新闻全灌进来。 */
const NEWS_KEYWORDS = [
    "免费", "限免", "限时", "赠送", "领取", "额度", "积分", "体验", "试用", "开放", "福利", "新用户", "薅",
];
/**
 * AIHOT 新闻流挖掘：/all 每天 40 条，只有少数提及免费额度/限免。
 * 用它发现「还没登上 Token 羊毛页」的新活动。
 */
const aihotNewsSource = {
    id: "aihot-news",
    name: "AIHOT 新闻挖掘",
    homepage: "https://aihot.news/all",
    async fetch() {
        const response = await fetchWithRetry("https://aihot.news/all", {
            headers: { "user-agent": "coding-hub-benefits/1.0", accept: "text/html,application/xhtml+xml" },
            signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok)
            throw new Error(`AIHOT /all 返回 HTTP ${response.status}`);
        const html = await response.text();
        const items = parseAihotAll(html);
        return items
            // 只看标题：summary 太宽，会把「某公司用 AI 做了什么」这类新闻误当活动。
            .filter((item) => NEWS_KEYWORDS.some((keyword) => item.title.includes(keyword)))
            .map((item) => {
            const registry = matchRegistryEntry(item.title);
            return {
                id: `aihot-news:${item.id}`,
                source: "aihot-news",
                sourceName: "AIHOT 新闻挖掘",
                // provider 用平台名而不是媒体名（"卡兹克"是媒体，不是平台）。
                provider: registry?.name ?? "综合",
                title: item.title,
                detail: item.summary,
                url: item.url,
                yuan: null,
                endsAt: null,
                kind: "news",
                baseUrl: registry?.baseUrl ?? "",
                apiKeyUrl: registry?.apiKeyUrl ?? "",
                worth: null,
                code: "",
            };
        });
    },
};
export const DEAL_SOURCES = [aihotSource, aihotNewsSource, freellmSource, ...MARKDOWN_SOURCES, ...RADAR_SOURCES];
/** 抓取并落库所有源；每源独立成败，返回可供页面展示的状态。 */
export async function syncDealFeed(store, log) {
    const results = await Promise.all(DEAL_SOURCES.map(async (source) => {
        try {
            const rows = await source.fetch();
            const now = Date.now();
            const existing = new Map(store.listDealFeed(source.id).map((row) => [row.id, row.firstSeenAt || row.fetchedAt]));
            const enriched = rows.map((row) => ({
                ...row,
                firstSeenAt: existing.get(row.id) || now,
            }));
            store.replaceDealFeed(source.id, enriched);
            store.kvSet(`deal_source:${source.id}:error`, "");
            store.kvSet(`deal_source:${source.id}:at`, String(Date.now()));
            store.kvSet(`deal_source:${source.id}:count`, String(rows.length));
            return { id: source.id, name: source.name, homepage: source.homepage, ok: true, count: rows.length, error: null, at: Date.now() };
        }
        catch (error) {
            const message = error.message;
            store.kvSet(`deal_source:${source.id}:error`, message);
            log("warn", `deal source ${source.id} 同步失败：${message}`);
            return { id: source.id, name: source.name, homepage: source.homepage, ok: false, count: 0, error: message, at: Date.now() };
        }
    }));
    const ok = results.filter((item) => item.ok).reduce((sum, item) => sum + item.count, 0);
    log("info", `deal feed 同步完成：${results.filter((item) => item.ok).length}/${results.length} 个源，共 ${ok} 条`);
    return results;
}
//# sourceMappingURL=deal-sources.js.map