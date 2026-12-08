import { setDefaultResultOrder } from "node:dns";
import { fetch as undiciFetch, ProxyAgent } from "undici";

/**
 * 外网抓取通道：部分网络直连 GitHub 会先试 IPv6 然后超时，所以强制
 * IPv4 优先；配置了 DEAL_PROXY（如 http://127.0.0.1:PORT）则走代理。失败
 * 重试三次——一次抖动不应该让整轮同步作废。
 */
setDefaultResultOrder("ipv4first");
const DEAL_PROXY = process.env.DEAL_PROXY?.trim() || "";
const proxyDispatcher = DEAL_PROXY ? new ProxyAgent(DEAL_PROXY) : undefined;

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  attempts = 3,
  delayMs = 1_500,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return (await undiciFetch(url, { ...init, dispatcher: proxyDispatcher } as never)) as unknown as Response;
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("fetch failed");
}

export async function fetchText(url: string, headers: Record<string, string> = {}): Promise<string> {
  const response = await fetchWithRetry(url, {
    headers: { "user-agent": "coding-hub-benefits/1.0", accept: "*/*", ...headers },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}
