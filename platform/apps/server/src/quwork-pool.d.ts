import type { QuworkSession } from "./quwork-managed.js";
/** 复用已有身份隔离/映射合并逻辑；令牌只经本机引擎 HTTP，不放 argv 或环境变量。 */
export declare function createQuworkPoolSync(options: {
    baseUrl: string;
    apiKey: string;
    fetcher?: typeof fetch;
}): (session: QuworkSession, name: string) => Promise<{
    providerId: string;
    accountId: string;
    created: boolean;
    accountCreated: boolean;
    tokenSynced: boolean;
    alias: string;
}>;
