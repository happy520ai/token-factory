/**
 * Provider 元数据注册表。
 *
 * AIHOT 的活动条目只有「平台名 + 活动页链接」，没有 base_url —— 这正是 43 条
 * 「不可接入」的根因：认得出品台，却不知道怎么把 key 接进来。这里为常见免费 /
 * 付费平台补上 base_url、注册入口、协议与建议引擎，让「看到」直接变成「可接」。
 *
 * 只填有把握的 base_url；填错比不填更糟（会造出一个永远调不通的 provider）。
 * 没有 base_url 的条目只给注册入口，标注「需手动接入」。
 */
export interface ProviderRegistryEntry {
    slug: string;
    name: string;
    /** 别名（中文/英文/简称），用于把活动里的平台名对上来。 */
    aliases: string[];
    baseUrl: string;
    apiKeyUrl: string;
    protocols: string[];
    /** 建议引擎：账号型走 Agent2API，纯 key 走 Magpie。 */
    engineHint: "agent2api" | "magpie" | "";
}
export declare const PROVIDER_REGISTRY: ProviderRegistryEntry[];
/** 把活动里的平台名对到注册表条目（精确 → 别名包含）。 */
export declare function matchRegistryEntry(providerName: string, entries?: ProviderRegistryEntry[]): ProviderRegistryEntry | null;
