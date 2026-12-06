/**
 * AIHOT「Token 羊毛」数据源。
 *
 * 页面 https://aihot.news/free-tokens 是 React Router 流式渲染，服务端把 loader 数据
 * 以 turbo-stream 的扁平数组内联在 HTML 里（window.__reactRouterContext.streamController
 * .enqueue("...")）。这里解析出结构化的条目。
 *
 * 相比 awesome-free-llm-apis 的静态 provider 清单，它的价值在于：
 *   - 指向**具体活动**（官方活动页链接），不是「去创建 API Key」的通用页面；
 *   - 标注每日/每月/一次性/限时、有效期、是否需实名/仅客户端、折算人民币额度；
 *   - 覆盖国内平台（豆包、TRAE、WorkBuddy、魔搭、小浣熊、智谱…）——这些正好是
 *     工厂里已支持、但静态清单没有的 provider。
 */
import { fetchWithRetry } from "./net.js";
const SOURCE_URL = process.env.AIHOT_FREE_TOKENS_URL || "https://aihot.news/free-tokens";
/** 解析 turbo-stream 扁平数组：{_1:2} 里的数字是「指向值表的下标」。 */
function revive(flat, index, depth = 0) {
    if (index === null || index === undefined || index < 0 || depth > 12)
        return undefined;
    const value = flat[index];
    if (value === null || typeof value !== "object")
        return value;
    if (Array.isArray(value))
        return value.map((target) => revive(flat, target, depth + 1));
    const out = {};
    for (const [key, target] of Object.entries(value)) {
        const keyName = flat[Number(key.slice(1))] ?? key.slice(1);
        out[String(keyName)] = revive(flat, target, depth + 1);
    }
    return out;
}
/** 从 HTML 里抽出 React Router 的流式 payload 并还原 loader 数据。 */
export function parseAihotFreeTokens(html) {
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? "");
    const body = scripts.find((s) => s.includes("__reactRouterContext.streamController.enqueue"));
    if (!body)
        throw new Error("AIHOT 页面结构已变化：找不到流式 payload");
    const chunks = [];
    const re = /streamController\.enqueue\(("[\s\S]*?")\)/g;
    let match;
    while ((match = re.exec(body)))
        chunks.push(JSON.parse(match[1] ?? "null"));
    if (!chunks.length)
        throw new Error("AIHOT 页面结构已变化：payload 为空");
    const flat = JSON.parse(chunks.join(""));
    const root = revive(flat, 0);
    const deals = root?.loaderData?.["free-tokens"]?.deals;
    if (!Array.isArray(deals))
        throw new Error("AIHOT 页面结构已变化：找不到 deals 列表");
    return deals.map((deal) => ({
        id: String(deal.id ?? ""),
        kind: String(deal.kind ?? ""),
        title: String(deal.title ?? ""),
        provider: String(deal.provider ?? ""),
        detail: String(deal.detail ?? ""),
        url: String(deal.url ?? ""),
        evidence: String(deal.evidence ?? ""),
        validity: String(deal.validity ?? ""),
        label: String(deal.label ?? ""),
        face: String(deal.face ?? ""),
        yuan: typeof deal.yuan === "number" ? deal.yuan : null,
        models: Array.isArray(deal.models)
            ? deal.models
                .map((m) => String(m.name ?? m.slug ?? ""))
                .filter(Boolean)
            : [],
        endsAt: deal.endsAt ? String(deal.endsAt) : null,
        clientOnly: deal.clientOnly === true,
        desktopOnly: deal.desktopOnly === true,
        realName: deal.realName === true,
        studentOnly: deal.studentOnly === true,
        autoRenews: deal.autoRenews === true,
        verifiedAt: deal.verifiedAt ? String(deal.verifiedAt) : null,
        tags: Array.isArray(deal.tags) ? deal.tags.map(String) : [],
    }));
}
/** 解析 /all 的新闻列表（与 free-tokens 同构的 turbo-stream，loader key 不同）。 */
export function parseAihotAll(html) {
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? "");
    const body = scripts.find((s) => s.includes("__reactRouterContext.streamController.enqueue"));
    if (!body)
        throw new Error("AIHOT 页面结构已变化：找不到流式 payload");
    const chunks = [];
    const re = /streamController\.enqueue\(("[\s\S]*?")\)/g;
    let match;
    while ((match = re.exec(body)))
        chunks.push(JSON.parse(match[1] ?? "null"));
    if (!chunks.length)
        throw new Error("AIHOT 页面结构已变化：payload 为空");
    const flat = JSON.parse(chunks.join(""));
    const root = revive(flat, 0);
    const items = root?.loaderData?.["routes/all"]?.data?.items;
    if (!Array.isArray(items))
        throw new Error("AIHOT 页面结构已变化：找不到 /all 的 items");
    return items
        .map((item) => {
        const source = record(item.source);
        return {
            id: String(item.id ?? ""),
            title: String(item.title ?? ""),
            summary: String(item.summary ?? ""),
            sourceName: String(source?.name ?? ""),
            url: item.id ? `https://aihot.news/items/${item.id}` : "",
            publishedAt: String(item.publishedAt ?? ""),
            category: String(item.category ?? ""),
            tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
        };
    })
        .filter((item) => item.id && item.title);
}
function record(value) {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value
        : null;
}
/** 拉取并解析。统一走 net.ts：IPv4 优先 + 代理/直连兜底 + 重试。 */
export async function fetchAihotFreeTokens() {
    const response = await fetchWithRetry(SOURCE_URL, {
        headers: {
            "user-agent": "coding-hub-benefits/1.0",
            accept: "text/html,application/xhtml+xml",
        },
        signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
        throw new Error(`AIHOT 返回 HTTP ${response.status}`);
    const html = await response.text();
    return {
        deals: parseAihotFreeTokens(html),
        fetchedAt: Date.now(),
        sourceUrl: SOURCE_URL,
    };
}
/**
 * AIHOT 的 provider 名 → 工厂/引擎的 provider id。
 * 只映射引擎真正认识的那几家；其余留空（只能当「机会」看，不能一键接入）。
 *
 * id 取自引擎 /api/accounts 返回的 provider 清单（Agent2API 插件注册表），
 * 对不上的宁可留空 —— 填错会让「接入」按钮指向一个不存在的 provider。
 */
export const PROVIDER_ALIASES = {
    豆包: "doubaowork",
    豆包工作: "doubaowork",
    "字节 TRAE": "trae",
    TRAE: "trae",
    "腾讯 WorkBuddy": "workbuddy",
    WorkBuddy: "workbuddy",
    "阿里云 Qoder": "qoder",
    Qoder: "qoder",
    "魔搭社区": "modelscope",
    硅基流动: "siliconflow",
    "商汤小浣熊": "raccoon",
    "华为云 OfficeAce": "officeace",
    OfficeAce: "officeace",
    "智谱 ZCode": "zcode",
    ZCode: "zcode",
    "智谱 AutoClaw": "autoclaw",
    AutoClaw: "autoclaw",
    "科大讯飞 AStudio": "astudio",
    AStudio: "astudio",
    "千问办公": "qwenwork",
    DeepSeek: "deepseek",
    Cloudflare: "cloudflare-workers-ai",
    "阿里云百炼": "alibaba-cloud-model-studio",
    MiniMax: "minimax",
    "火山方舟": "volcengine-ark",
    "百度千帆": "baidu-qianfan",
    "百度文心": "baidu-wenxin",
    "腾讯 ima": "ima",
    // 腾讯云开发（CloudBase）的赠送额度只能在小程序/云开发内消耗，引擎没有对应 provider。
    // 不要映射到别家：曾误填成 qwenwork，面板就把千问办公的账号数显示成这条的「池内 N」。
};
/** 把 AIHOT 的 provider 名归一化到工厂的 provider id（认不出来返回 ""）。 */
export function resolveProviderId(providerName) {
    const key = providerName.trim();
    if (PROVIDER_ALIASES[key])
        return PROVIDER_ALIASES[key];
    const lower = key.toLowerCase();
    for (const [name, id] of Object.entries(PROVIDER_ALIASES)) {
        if (name.toLowerCase() === lower)
            return id;
    }
    return "";
}
//# sourceMappingURL=aihot.js.map