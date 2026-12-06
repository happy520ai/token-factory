import type { QuworkDailyCheckinResult, QuworkSession } from "./quwork-managed.js";
export declare class QuworkApiError extends Error {
    readonly statusCode: number;
    readonly needsLogin: boolean;
    readonly wechatRequired: boolean;
    constructor(message: string, statusCode?: number, needsLogin?: boolean, wechatRequired?: boolean);
}
export interface QuworkDeviceInfo {
    identifier: string;
    uuid: string;
    channelId?: string;
}
export declare function quworkPhone(value: unknown): string;
export declare function quworkCode(value: unknown): string;
/** 官方桌面客户端 auth-api-client 的正常协议；不解滑块、不代收短信、不修改客户端库。 */
export declare class QuworkApi {
    private readonly options;
    private readonly fetcher;
    private readonly now;
    constructor(options: {
        device: () => Promise<QuworkDeviceInfo>;
        version?: () => Promise<string>;
        fetcher?: typeof fetch;
        now?: () => number;
    });
    private request;
    sendCode(phoneInput: unknown, proof: unknown): Promise<void>;
    login(phoneInput: unknown, codeInput: unknown): Promise<QuworkSession>;
    /** 先查官方状态，仅 can_claim 时领取；响应不确定则交给下次 GET 核实，绝不盲重试 POST。 */
    dailyCheckin(session: QuworkSession, signal?: AbortSignal): Promise<QuworkDailyCheckinResult>;
    refresh(session: QuworkSession, signal?: AbortSignal): Promise<QuworkSession>;
}
