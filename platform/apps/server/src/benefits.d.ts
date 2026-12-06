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
export declare function collectProviderSources(agent2api: Agent2ApiAdapter, magpie: MagpieAdapter): Promise<ProviderAliasSource[]>;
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
export declare function syncBenefits(store: Store, log: Log): Promise<number>;
/** 福利列表 + 与账号池的匹配结果。 */
export declare function listBenefitsWithStatus(store: Store, agent2api: Agent2ApiAdapter, magpie?: MagpieAdapter): Promise<BenefitsSnapshot>;
/** 供 AIHOT/状态面板复用的 Magpie provider id+name 列表。 */
export declare function listMagpieProviderIds(magpie: MagpieAdapter): Promise<string[]>;
/**
 * 重新拉取某家自定义 provider 的上游模型清单（用于「接入了但模型为空」的补全）。
 * 密钥用接入时存进账号的那把，不需要再传。
 */
export declare function refreshBenefitModels(store: Store, agent2api: Agent2ApiAdapter, slug: string): Promise<{
    provider: string;
    models: number;
}>;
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
export declare function probeBenefit(store: Store, agent2api: Agent2ApiAdapter, slug: string): Promise<BenefitProbeResult>;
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
export declare function resolveBenefitEngine(agent2api: Agent2ApiAdapter, magpie: MagpieAdapter, benefit: BenefitRecord, requested?: "auto" | BenefitEngine): Promise<{
    engine: BenefitEngine;
    reason: string;
}>;
/** 把一家 provider 接进 Magpie：建 provider（或复用），灌 key，拉模型。 */
export declare function connectMagpieProvider(magpie: MagpieAdapter, input: {
    name: string;
    slug: string;
    baseUrl: string;
    token: string;
}, reason: string): Promise<ConnectResult>;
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
export declare function connectProviderByMeta(agent2api: Agent2ApiAdapter, magpie: MagpieAdapter, meta: ProviderMeta): Promise<ConnectResult>;
/**
 * 一键接入：把一家福利 provider 用你提供的密钥接进账号池。
 *
 * 原生 provider（如 ModelScope）直接建账号；其余走自定义 provider
 * （base_url + apiKey），并顺带拉取上游模型清单。注册新账号不在这里发生 ——
 * 密钥需要你本人在平台获取。
 */
export declare function connectBenefit(store: Store, agent2api: Agent2ApiAdapter, magpie: MagpieAdapter, input: {
    slug: string;
    token: string;
    name?: string;
    engine?: "auto" | BenefitEngine;
    mode?: "update" | "add";
}): Promise<ConnectResult>;
export {};
