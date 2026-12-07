import { fetchText } from "./net.js";
import { fetchWithRetry } from "./net.js";

/**
 * 通用 RSS / Atom 解析器（不引第三方 XML 库）。
 *
 * 只处理福利聚合需要的字段：标题、链接、发布时间、摘要、分类。
 * 上游 freebie-radar 用 fast-xml-parser，这里保持仓库「不新增依赖」的现状，
 * 自己实现同等能力的最小子集。
 */
function decodeEntities(text) {
    return text
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
        .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCodePoint(Number.parseInt(code, 16)))
        .replace(/&amp;/g, "&");
}
function stripTags(text) {
    return decodeEntities(text.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}
function tagValue(block, tag) {
    const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i").exec(block);
    return match ? decodeEntities(match[1]).trim() : "";
}
function attrValue(block, tag, attribute) {
    const match = new RegExp(`<${tag}[^>]*\\b${attribute}\\s*=\\s*["']([^"']+)["']`, "i").exec(block);
    return match ? decodeEntities(match[1]).trim() : "";
}
function linkOf(block) {
    const plain = tagValue(block, "link");
    if (plain && !plain.startsWith("<")) return plain.trim();
    const href = attrValue(block, "link", "href");
    if (href) return href;
    const guid = tagValue(block, "guid");
    return guid.startsWith("http") ? guid : "";
}
function parseDate(text) {
    if (!text) return null;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
function parseCategories(block) {
    const out = [];
    const re = /<category(?:\s[^>]*)?>([\s\S]*?)<\/category>/gi;
    for (const match of block.matchAll(re)) {
        const value = decodeEntities(match[1] ?? "").trim();
        if (value) out.push(value);
    }
    return out;
}
function blocksOf(xml, tag) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "gi");
    return [...xml.matchAll(re)].map((match) => match[1] ?? "");
}
/** 解析 RSS 2.0 与 Atom 两种格式，统一成同一条目形状。 */
export function parseFeed(xml) {
    const items = blocksOf(xml, "item");
    if (items.length) {
        return items.map((block) => {
            const title = stripTags(tagValue(block, "title"));
            const summaryRaw = tagValue(block, "description") || tagValue(block, "content:encoded");
            return {
                title,
                link: linkOf(block),
                publishedAt: parseDate(tagValue(block, "pubDate") || tagValue(block, "dc:date")),
                summary: stripTags(summaryRaw),
                categories: parseCategories(block),
                rawSummary: summaryRaw,
            };
        }).filter((item) => item.title && item.link);
    }
    const entries = blocksOf(xml, "entry");
    return entries.map((block) => {
        const summaryRaw = tagValue(block, "summary") || tagValue(block, "content");
        return {
            title: stripTags(tagValue(block, "title")),
            link: linkOf(block),
            publishedAt: parseDate(tagValue(block, "published") || tagValue(block, "updated")),
            summary: stripTags(summaryRaw),
            categories: parseCategories(block),
            rawSummary: summaryRaw,
        };
    }).filter((item) => item.title && item.link);
}
/** 从摘要里抠出「原价/价值」，例如 "$19.99" / "价值 12 元"。 */
function parseWorth(text) {
    const dollar = /\$\s?(\d+(?:\.\d{1,2})?)/.exec(text);
    if (dollar) return Number(dollar[1]);
    const yuan = /(?:价值|原价|售价|worth)\s*[:：]?\s*(\d+(?:\.\d{1,2})?)\s*(?:元|块|rmb)/i.exec(text);
    if (yuan) return Number(yuan[1]);
    return null;
}
/** 「免费领」标题里的兑换码。 */
function pickCode(text) {
    const match = /(?:code|兑换码|优惠码)\s*[:：=]?\s*([A-Z0-9][A-Z0-9-]{4,23})/i.exec(text);
    return match ? match[1] : "";
}
/**
 * RSS 福利源。
 *
 * 标题必须命中「免费/限免/0元/白嫖/赠送/ giveaway/free」才入库 —— RSS 里
 * 新闻、攻略、求助占绝大多数，全量灌进福利流只会拉低信噪比。
 */
function rssSource(options) {
    const keywords = options.keywords.map((keyword) => keyword.toLowerCase());
    return {
        id: options.id,
        name: options.name,
        homepage: options.homepage,
        async fetch() {
            const xml = await fetchText(options.url, { accept: "application/rss+xml, application/xml, text/xml" });
            const entries = parseFeed(xml);
            return entries
                .filter((entry) => {
                    const haystack = `${entry.title} ${entry.summary}`.toLowerCase();
                    return keywords.some((keyword) => haystack.includes(keyword));
                })
                .slice(0, options.limit ?? 30)
                .map((entry) => {
                const worth = parseWorth(entry.summary);
                const code = pickCode(`${entry.title} ${entry.summary}`);
                return {
                    id: `${options.id}:${entry.link}`,
                    source: options.id,
                    sourceName: options.name,
                    provider: options.provider ?? "综合",
                    title: entry.title,
                    detail: entry.summary.slice(0, 400),
                    url: entry.link,
                    yuan: null,
                    endsAt: null,
                    kind: options.kind ?? "free",
                    baseUrl: "",
                    apiKeyUrl: "",
                    worth: worth ?? null,
                    code,
                };
            });
        },
    };
}
/** GamerPower JSON 接口：全球免费游戏聚合，带截止时间与价值。 */
const gamerpowerSource = {
    id: "gamerpower",
    name: "GamerPower 免费游戏",
    homepage: "https://www.gamerpower.com/",
    async fetch() {
        const response = await fetchWithRetry("https://www.gamerpower.com/api/giveaways?type=game", {
            headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", accept: "application/json" },
            signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error(`GamerPower 返回 HTTP ${response.status}`);
        const payload = await response.json();
        if (!Array.isArray(payload)) throw new Error("GamerPower 返回结构异常");
        return payload
            .filter((item) => item && item.status === "Active" && item.title)
            .slice(0, 40)
            .map((item) => {
            const worth = parseWorth(String(item.worth ?? ""));
            const endsAt = item.end_date && item.end_date !== "N/A" ? String(item.end_date) : null;
            return {
                id: `gamerpower:${item.id}`,
                source: "gamerpower",
                sourceName: "GamerPower 免费游戏",
                provider: String(item.platforms ?? "PC").split(",")[0]?.trim() || "PC",
                title: String(item.title),
                detail: [String(item.description ?? "").slice(0, 300), item.instructions ? String(item.instructions).slice(0, 200) : ""]
                    .filter(Boolean)
                    .join(" · "),
                url: String(item.open_giveaway_url ?? item.gamerpower_url ?? "https://www.gamerpower.com/"),
                yuan: null,
                endsAt,
                kind: "free",
                baseUrl: "",
                apiKeyUrl: "",
                worth: worth ?? null,
                code: "",
            };
        });
    },
};
/** free-for-dev：开发者免费额度清单（Markdown 嵌套列表）。 */
const freeForDevSource = {
    id: "free-for-dev",
    name: "free-for-dev 开发者免费额度",
    homepage: "https://github.com/ripienaar/free-for-dev",
    async fetch() {
        const response = await fetchWithRetry("https://api.github.com/repos/ripienaar/free-for-dev/contents/README.md", {
            headers: { accept: "application/vnd.github.raw", "user-agent": "coding-hub-benefits/1.0" },
            signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error(`free-for-dev 返回 HTTP ${response.status}`);
        const readme = await response.text();
        const section = readme.split(/^## /m).slice(1);
        const rows = [];
        for (const block of section) {
            const title = block.split("\n")[0]?.trim() ?? "";
            const entries = [...block.matchAll(/^\s*\*\s+\[([^\]]+)\]\(([^)\s]+)\)(?:\s*[-—]\s*(.*))?$/gm)];
            for (const entry of entries) {
                const name = entry[1]?.trim();
                const url = entry[2]?.trim();
                if (!name || !url) continue;
                // 顶层是厂商，缩进两层是具体额度项：只收具体额度，避免厂商条目重复。
                const detail = entry[3]?.trim() ?? "";
                if (!detail) continue;
                rows.push({ section: title, name, url, detail });
            }
        }
        return rows.slice(0, 120).map((row) => ({
            id: `free-for-dev:${row.url}`,
            source: "free-for-dev",
            sourceName: "free-for-dev 开发者免费额度",
            provider: row.name,
            title: `${row.name} · 免费额度`,
            detail: `${row.section} · ${row.detail}`.slice(0, 400),
            url: row.url,
            yuan: null,
            endsAt: null,
            kind: "free",
            baseUrl: "",
            apiKeyUrl: row.url,
            worth: null,
            code: "",
        }));
    },
};
export const RADAR_SOURCES = [
    gamerpowerSource,
    freeForDevSource,
    rssSource({
        id: "itad-giveaways",
        name: "IsThereAnyDeal 喜加一",
        homepage: "https://isthereanydeal.com/giveaways",
        url: "https://isthereanydeal.com/feeds/US/giveaways.rss",
        keywords: ["free", "giveaway", "100% off"],
        limit: 30,
    }),
    rssSource({
        id: "llm-intel",
        name: "LLM 免费额度情报",
        homepage: "https://github.com/rockbenben/free-llm-intel",
        url: "https://free-llm-intel.aishort.top/feeds/llm-intel-changes.xml",
        keywords: ["免费", "额度", "限免", "赠送", "免费额度"],
        limit: 30,
        provider: "AI 额度",
        // 这是「额度变更播报」，不是「有个东西现在能领」：形态锁为 info，
        // 不参与真福利判定，只作为额度变动的资讯流。
        kind: "info",
    }),
    rssSource({
        id: "nodeloc",
        name: "NodeLoc 中文羊毛",
        homepage: "https://www.nodeloc.com/",
        url: "https://www.nodeloc.com/latest.rss",
        keywords: ["免费", "白嫖", "限免", "送", "0元", "0 元"],
        limit: 40,
    }),
    rssSource({
        id: "sharewareonsale",
        name: "SharewareOnSale 限免软件",
        homepage: "https://sharewareonsale.com/",
        url: "https://www.sharewareonsale.com/feed",
        keywords: ["100% off", "free", "免费"],
        limit: 25,
    }),
];
