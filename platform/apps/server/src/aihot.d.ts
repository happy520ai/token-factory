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
export interface AihotDeal {
    id: string;
    kind: string;
    title: string;
    provider: string;
    detail: string;
    url: string;
    evidence: string;
    validity: string;
    label: string;
    face: string;
    yuan: number | null;
    models: string[];
    endsAt: string | null;
    clientOnly: boolean;
    desktopOnly: boolean;
    realName: boolean;
    studentOnly: boolean;
    autoRenews: boolean;
    verifiedAt: string | null;
    tags: string[];
}
export interface AihotSnapshot {
    deals: AihotDeal[];
    fetchedAt: number;
    sourceUrl: string;
}
/** 从 HTML 里抽出 React Router 的流式 payload 并还原 loader 数据。 */
export declare function parseAihotFreeTokens(html: string): AihotDeal[];
/** AIHOT 新闻流条目（/all），用于挖掘尚未登上 Token 羊毛页的活动。 */
export interface AihotNewsItem {
    id: string;
    title: string;
    summary: string;
    sourceName: string;
    url: string;
    publishedAt: string;
    category: string;
    tags: string[];
}
/** 解析 /all 的新闻列表（与 free-tokens 同构的 turbo-stream，loader key 不同）。 */
export declare function parseAihotAll(html: string): AihotNewsItem[];
/** 拉取并解析。统一走 net.ts：IPv4 优先 + 代理/直连兜底 + 重试。 */
export declare function fetchAihotFreeTokens(): Promise<AihotSnapshot>;
/**
 * AIHOT 的 provider 名 → 工厂/引擎的 provider id。
 * 只映射引擎真正认识的那几家；其余留空（只能当「机会」看，不能一键接入）。
 *
 * id 取自引擎 /api/accounts 返回的 provider 清单（Agent2API 插件注册表），
 * 对不上的宁可留空 —— 填错会让「接入」按钮指向一个不存在的 provider。
 */
export declare const PROVIDER_ALIASES: Record<string, string>;
/** 把 AIHOT 的 provider 名归一化到工厂的 provider id（认不出来返回 ""）。 */
export declare function resolveProviderId(providerName: string): string;
