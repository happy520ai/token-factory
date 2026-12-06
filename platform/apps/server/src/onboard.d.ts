import type { Store } from "@coding-hub/core";
import type { Agent2ApiAdapter } from "@coding-hub/engines";
export type OnboardMode = "oauth" | "token" | "sms" | "browser";
export interface OnboardCapability {
    providerId: string;
    label: string;
    mode: OnboardMode;
    /** 已经有多少账号 */
    count: number;
}
export interface OnboardStart {
    mode: OnboardMode;
    providerId: string;
    label: string;
    /** oauth 模式：授权链接 */
    authUrl?: string;
    /** oauth 模式：任务 id，用于轮询 */
    state?: string;
    instructions?: string;
    manualCallback?: boolean;
}
export interface OnboardStatus {
    pending: boolean;
    /** 落库后的账号 id */
    accountId?: string;
    error?: string;
}
export declare function onboardModeFor(providerId: string): OnboardMode;
/** 列出引擎支持的 provider 以及各自的接入方式。 */
export declare function listOnboardCapabilities(agent2api: Agent2ApiAdapter): Promise<OnboardCapability[]>;
/** 发起接入。oauth 模式返回授权链接；token 模式返回缺失的字段提示。 */
export declare function startOnboard(agent2api: Agent2ApiAdapter, providerId: string): Promise<OnboardStart>;
/** 轮询授权任务；完成时账号已由引擎落库。 */
export declare function pollOnboard(agent2api: Agent2ApiAdapter, state: string): Promise<OnboardStatus>;
/** 用令牌把账号接入（或更新已有账号的密钥）。 */
export declare function onboardWithToken(store: Store, agent2api: Agent2ApiAdapter, input: {
    providerId: string;
    token: string;
    name?: string;
}): Promise<{
    accountId: string;
    updated: boolean;
}>;
