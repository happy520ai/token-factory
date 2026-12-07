import type { AihotDealRecord, DealFeedRow, Store } from "@coding-hub/core";
import { type ProviderRegistryEntry } from "./provider-registry.js";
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
    checkin: {
        done: number;
        total: number;
    } | null;
}
/** 动态识别用的 provider 事实来源：引擎真实清单（label/name 才有意义）。 */
export interface ProviderAliasSource {
    id: string;
    label?: string;
    engine: "agent2api" | "magpie";
}
/**
 * 把 AIHOT 的平台名对到引擎真实 provider。
 *
 * 硬编码别名只覆盖 27 家，剩下 43 条只能「看」不能「接」。这里改用引擎返回的
 * 真实 label/name 做词根匹配（"腾讯 WorkBuddy" ↔ "WorkBuddy"），新插件上线
 * 无需改代码。
 */
export declare function matchProviderId(name: string, sources: ProviderAliasSource[]): {
    id: string;
    engine: "agent2api" | "magpie";
} | null;
/** 拉取并整体替换本地快照。 */
export declare function syncAihotDeals(store: Store, log: Log): Promise<number>;
/** 列表 + 与账号池的对照（哪家已经在池子里、哪家引擎真能接）。 */
export declare function listAihotDealsWithStatus(store: Store, engineProviderIds?: string[], magpieProviderIds?: string[], providerSources?: ProviderAliasSource[], checkinByProvider?: Map<string, {
    done: number;
    total: number;
}>): {
    items: AihotStatusItem[];
    syncedAt: number | null;
    syncError: string | null;
};
/** 聚合条目 + 引擎事实（能否接、接在哪、今日领取）。 */
export interface DealItem {
    id: string;
    obtain: import("./deal-enrichment.js").DealObtainMode;
    category: string;
    contentKind: "freebie" | "news" | "info";
    isFreebie: boolean;
    isFresh: boolean;
    isExpired: boolean;
    isStale: boolean;
    ageDays: number | null;
    score: number;
    quality: number;
    review: "rules";
    reason: string;
    codes: string[];
    firstSeenAt: number;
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
    fetchedAt: number;
    firstSeenAt: number;
    obtain: import("./deal-enrichment.js").DealObtainMode;
    category: string;
    contentKind: "freebie" | "news" | "info";
    isFreebie: boolean;
    isFresh: boolean;
    isExpired: boolean;
    isStale: boolean;
    ageDays: number | null;
    score: number;
    quality: number;
    review: "rules";
    reason: string;
    codes: string[];
    validity: string;
    face: string;
    models: string[];
    tags: string[];
    clientOnly: boolean;
    desktopOnly: boolean;
    realName: boolean;
    studentOnly: boolean;
    providerId: string;
    inPool: boolean;
    accountCount: number;
    expired: boolean;
    onboardable: boolean;
    connectable: boolean;
    engine: "agent2api" | "magpie" | null;
    registry: ProviderRegistryEntry | null;
    checkin: {
        done: number;
        total: number;
    } | null;
}
/** 把 deal_feed 的行装饰成 UI 需要的样子（匹配引擎、注册表、签到）。 */
export declare function decorateDealFeed(input: {
    store: Store;
    rows: DealFeedRow[];
    engineProviderIds: string[];
    magpieProviderIds: string[];
    providerSources: ProviderAliasSource[];
    checkinByProvider: Map<string, {
        done: number;
        total: number;
    }>;
}): DealItem[];
export {};
