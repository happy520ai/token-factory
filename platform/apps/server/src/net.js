import { setDefaultResultOrder } from "node:dns";
import { fetch as undiciFetch, ProxyAgent } from "undici";
/**
 * 外网抓取通道：本机直连 GitHub 会先试 IPv6（2606:…）然后超时，所以强制
 * IPv4 优先；配置了 DEAL_PROXY（如 http://127.0.0.1:10808）则走代理。
 *
 * 代理优先、直连兜底：v2rayN 没开时不该让整轮外网抓取全废，所以代理连不上
 * 就退回直连重试。失败重试若干次——一次抖动不应该让整轮同步作废。
 */
setDefaultResultOrder("ipv4first");
const DEAL_PROXY = process.env.DEAL_PROXY?.trim() || "";
const proxyDispatcher = DEAL_PROXY ? new ProxyAgent(DEAL_PROXY) : undefined;
/**
 * undici 把真实原因（ECONNRESET / Connect Timeout Error）藏在 cause 链里，
 * message 只有 "fetch failed"。沿链取到最有信息量的一条，页面才能显示
 * 「为什么没更新」而不是千篇一律的 fetch failed。
 */
function describeFetchError(error) {
    const parts = [];
    let current = error;
    for (let depth = 0; current && depth < 5; depth += 1) {
        const code = current?.code;
        const message = current instanceof Error ? current.message : "";
        const text = typeof code === "string" && code ? code : message;
        if (text && !parts.includes(text))
            parts.push(text);
        current = current?.cause;
    }
    return parts.length ? parts.join(" <- ") : "fetch failed";
}
export async function fetchWithRetry(url, init, attempts = 3, delayMs = 1_500) {
    const modes = proxyDispatcher ? [proxyDispatcher, undefined] : [undefined];
    let lastError;
    for (const dispatcher of modes) {
        // 代理只试一次：连不上就快点退回直连，别把 attempts×超时耗在死代理上。
        const tries = dispatcher ? Math.min(attempts, 1) : attempts;
        for (let attempt = 0; attempt < tries; attempt += 1) {
            try {
                return (await undiciFetch(url, { ...init, dispatcher }));
            }
            catch (error) {
                lastError = error;
                if (attempt + 1 < tries)
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
        }
    }
    throw new Error(describeFetchError(lastError));
}
export async function fetchText(url, headers = {}) {
    const response = await fetchWithRetry(url, {
        headers: { "user-agent": "coding-hub-benefits/1.0", accept: "*/*", ...headers },
        signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
        throw new Error(`HTTP ${response.status}`);
    return response.text();
}
//# sourceMappingURL=net.js.map