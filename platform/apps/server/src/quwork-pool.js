import { identityHashFor, syncModels, syncQuWorkAccount } from "../../../scripts/quwork-sync.mjs";
/** 复用已有身份隔离/映射合并逻辑；令牌只经本机引擎 HTTP，不放 argv 或环境变量。 */
export function createQuworkPoolSync(options) {
    const fetcher = options.fetcher ?? fetch;
    return async (session, name) => {
        const engine = async (path, init = {}) => {
            const response = await fetcher(`${options.baseUrl}${path}`, {
                ...init,
                headers: {
                    authorization: `Bearer ${options.apiKey}`,
                    "x-api-key": options.apiKey,
                    "content-type": "application/json",
                },
                redirect: "error",
                signal: AbortSignal.timeout(15_000),
            });
            let body = null;
            try {
                body = await response.json();
            }
            catch {
                // 列表解析失败由现有同步器 fail closed；绝不把原始响应写进错误消息。
            }
            return { status: response.status, body };
        };
        const result = await syncQuWorkAccount(engine, {
            llmToken: session.llmToken,
            identityHash: identityHashFor(session.user.id),
            friendlyName: name,
        });
        await syncModels(engine, result.provider);
        return {
            providerId: result.providerId,
            accountId: result.accountId,
            created: result.created,
            accountCreated: result.accountCreated,
            tokenSynced: result.tokenSynced,
            alias: "pool/quwork-deepseek-flash",
        };
    };
}
//# sourceMappingURL=quwork-pool.js.map