import { createHash } from "node:crypto";
import { detectLeakCheckQuery, LeakCheckError } from "./leak-check.js";

export type FreeLeakProvider = "xposedornot" | "leakcheck";
export interface FreeLeakSource {
  provider: FreeLeakProvider;
  name: string;
  state: "matched" | "not-found" | "error";
  breaches: { name: string; date?: string }[];
  message: string;
}

const PROVIDERS = [
  {
    id: "xposedornot" as const, name: "XposedOrNot", enabled: true, free: true as const, requiresKey: false as const,
    disclosure: "仅限个人低频使用；商业用途需另获许可。默认启用，管理员可设置 CODING_HUB_XON_PERSONAL_USE=0 停用。勾选并逐次授权查询后将完整邮箱发送至 api.xposedornot.com；服务方可见邮箱及服务器 IP。限 25 次/小时、100 次/天/IP。",
    documentation: "https://xposedornot.com/api",
  },
  {
    id: "leakcheck" as const, name: "LeakCheck Public", enabled: true, free: true as const, requiresKey: false as const,
    disclosure: "将邮箱转小写后的 SHA-256 前 24 位发送至 leakcheck.io；这是可关联的确定性哈希，不是匿名化。服务方可见服务器 IP。",
    documentation: "https://docs.leakcheck.io/public-api/lookup",
  },
];
const DISCLAIMER = "仅查询所选服务已收录的记录；未命中不代表没有泄漏。查询时间不是数据更新时间，数据源不保证实时或完整覆盖。";
const MAX_BYTES = 1024 * 1024;

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function breachName(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim() || value.length > 120 || /[@\x00-\x1f\x7f<>]/.test(value)) return null;
  return value.trim();
}

/** Only documented, fixed HTTPS providers. Inputs and results never enter the platform store or model gateway. */
export class FreeLeakCheck {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly active = new Set<AbortController>();
  private readonly lastStarted = new Map<string, number>();
  private readonly xonRequests: number[] = [];
  private readonly providers: typeof PROVIDERS;
  private closed = false;

  constructor(options: { fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number; xonPersonalUse?: boolean } = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.providers = PROVIDERS.map((provider) => ({ ...provider, enabled: provider.id === "xposedornot" ? options.xonPersonalUse !== false : provider.enabled }));
  }

  status() {
    return {
      providers: this.providers.map((provider) => ({ ...provider })),
      password: {
        id: "hibp-passwords", name: "HIBP Pwned Passwords", enabled: true, free: true, requiresKey: false,
        disclosure: "密码仅在浏览器内计算 SHA-1，仅向本机代理和 api.pwnedpasswords.com 发送前 5 位哈希；完整密码、哈希与后缀不离开浏览器。启用响应填充。",
        documentation: "https://haveibeenpwned.com/API/v3#PwnedPasswords",
      },
      queriesPerMinute: 10,
      message: "免费官方接口，无需 API Key。在线查询逐次授权，不自动查询、不保证实时；源站可能限流或暂时不可用。",
    };
  }

  async query(value: unknown, inputProviders: unknown) {
    const query = detectLeakCheckQuery(value);
    if (query.type !== "email") throw new LeakCheckError("免费在线源仅支持邮箱；手机号、证件号和 QQ 不会发送到第三方");
    if (!Array.isArray(inputProviders) || inputProviders.length < 1 || inputProviders.length > this.providers.length
      || inputProviders.some((id) => !this.providers.some((provider) => provider.id === id && provider.enabled))
      || new Set(inputProviders).size !== inputProviders.length) {
      throw new LeakCheckError("请选择一个或多个不重复的可用免费邮箱源");
    }
    const providers = inputProviders as FreeLeakProvider[];
    const sources = await Promise.all(providers.map(async (id): Promise<FreeLeakSource> => {
      const provider = this.providers.find((entry) => entry.id === id)!;
      try {
        const breaches = id === "xposedornot" ? await this.xposedOrNot(query.q) : await this.leakCheck(query.q);
        return { provider: id, name: provider.name, state: breaches.length ? "matched" : "not-found", breaches,
          message: breaches.length ? "已收录的泄漏事件；不包含原始个人数据或密码" : "当前服务未发现记录；不代表安全" };
      } catch (error) {
        return { provider: id, name: provider.name, state: "error", breaches: [],
          message: error instanceof LeakCheckError ? error.message : "数据源查询失败，未完成查询，不能视为未命中" };
      }
    }));
    const complete = sources.every((source) => source.state !== "error");
    const at = query.q.indexOf("@");
    return {
      queryMasked: `${query.q.slice(0, Math.min(at, 2))}***${query.q.slice(at)}`,
      checkedAt: new Date(this.now()).toISOString(), complete,
      matched: sources.some((source) => source.state === "matched") ? true : complete ? false : null,
      sources, disclaimer: DISCLAIMER,
    };
  }

  async password(value: unknown) {
    if (typeof value !== "string" || !/^[A-F0-9]{5}$/.test(value)) {
      throw new LeakCheckError("密码检查仅接受浏览器生成的 5 位大写 SHA-1 前缀；不要提交密码或完整哈希");
    }
    const response = await this.request("hibp-passwords", `https://api.pwnedpasswords.com/range/${value}`, false, { "Add-Padding": "true" });
    if (response.status !== 200) throw new LeakCheckError("密码数据源暂不可用，不能据此判断密码安全", 502);
    const lines = response.text.trim().split(/\r?\n/);
    if (!lines.length || lines.some((line) => !/^[A-Fa-f0-9]{35}:\d{1,12}$/.test(line))) {
      throw new LeakCheckError("密码数据源响应格式异常，不能据此判断密码安全", 502);
    }
    return { provider: "hibp-passwords", checkedAt: new Date(this.now()).toISOString(), range: lines.join("\n").toUpperCase() };
  }

  close(): void {
    this.closed = true;
    for (const controller of this.active) controller.abort();
    this.lastStarted.clear();
    this.xonRequests.length = 0;
  }

  private async xposedOrNot(email: string): Promise<FreeLeakSource["breaches"]> {
    const response = await this.request("xposedornot", `https://api.xposedornot.com/v1/check-email/${encodeURIComponent(email)}`, true);
    const data = object(this.json(response.text));
    if (response.status === 404 && data?.Error === "Not found") return [];
    if (response.status !== 200 || !data || !Array.isArray(data.breaches) || !Array.isArray(data.breaches[0])) {
      throw new LeakCheckError("XposedOrNot 响应异常或服务不可用，未完成查询", 502);
    }
    const names = data.breaches[0] as unknown[];
    if (names.length > 256 || names.some((name) => !breachName(name))) throw new LeakCheckError("XposedOrNot 响应格式异常，未完成查询", 502);
    return [...new Set(names.map((name) => breachName(name)!))].map((name) => ({ name }));
  }

  private async leakCheck(email: string): Promise<FreeLeakSource["breaches"]> {
    const hash = createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 24);
    const response = await this.request("leakcheck", `https://leakcheck.io/api/public?check=${hash}`, true);
    const data = object(this.json(response.text));
    if (response.status !== 200 || !data || data.success !== true || typeof data.found !== "number" || data.found < 0 || !Number.isSafeInteger(data.found)
      || !Array.isArray(data.sources) || data.sources.length > 256) {
      throw new LeakCheckError("LeakCheck Public 响应异常或服务不可用，未完成查询", 502);
    }
    const sources = data.sources as unknown[];
    if ((data.found === 0) !== (sources.length === 0)) throw new LeakCheckError("LeakCheck Public 结果不完整，未完成查询", 502);
    return sources.map((entry) => {
      const source = object(entry);
      const name = breachName(source?.name);
      if (!source || !name) throw new LeakCheckError("LeakCheck Public 响应格式异常，未完成查询", 502);
      return { name, ...(typeof source.date === "string" && /^\d{4}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?$/.test(source.date) ? { date: source.date } : {}) };
    });
  }

  private json(text: string): unknown {
    try { return JSON.parse(text); } catch { throw new LeakCheckError("数据源返回无效 JSON，未完成查询", 502); }
  }

  private async request(provider: string, url: string, json: boolean, extraHeaders: Record<string, string> = {}) {
    if (this.closed) throw new LeakCheckError("在线查询已停止", 503);
    if (this.active.size >= 4) throw new LeakCheckError("在线查询繁忙，请稍后重试", 503);
    const now = this.now();
    const last = this.lastStarted.get(provider);
    if (last !== undefined && now - last < 1_100) throw new LeakCheckError("本机对该免费源每秒最多查询一次，请稍后重试", 429);
    if (provider === "xposedornot") {
      while (this.xonRequests.length && now - this.xonRequests[0]! >= 86_400_000) this.xonRequests.shift();
      if (this.xonRequests.length >= 100 || this.xonRequests.filter((time) => now - time < 3_600_000).length >= 25) {
        throw new LeakCheckError("XposedOrNot 免费额度已达本机上限（25 次/小时、100 次/天）；服务方按 IP 共享额度，不会自动重试或规避限额", 429);
      }
      this.xonRequests.push(now);
    }
    this.lastStarted.set(provider, now);
    const controller = new AbortController();
    this.active.add(controller);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: "GET", redirect: "error", credentials: "omit", cache: "no-store", signal: controller.signal,
        headers: { accept: json ? "application/json" : "text/plain", "user-agent": "Coding-Hub/0.1 (authorized self-check)", ...extraHeaders },
      });
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      if (reader) {
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            length += chunk.value.length;
            if (length > MAX_BYTES) throw new LeakCheckError("数据源响应超过大小上限，未完成查询", 502);
            chunks.push(chunk.value);
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      if (response.status === 429) throw new LeakCheckError("免费源限流，请稍后重试；未完成查询", 429);
      if (response.status !== 200 && response.status !== 404) throw new LeakCheckError(`数据源暂不可用（HTTP ${response.status}），未完成查询`, 502);
      const contentType = response.headers.get("content-type") ?? "";
      if (json ? !/^application\/json(?:\s*;|$)/i.test(contentType) : !/^text\/plain(?:\s*;|$)/i.test(contentType)) {
        throw new LeakCheckError("数据源响应类型异常，未完成查询", 502);
      }
      return { status: response.status, text: Buffer.concat(chunks).toString("utf8") };
    } catch (error) {
      // Never propagate provider bodies, URLs, email values or fetch exceptions into logs or API errors.
      if (error instanceof LeakCheckError) throw error;
      throw new LeakCheckError(controller.signal.aborted ? "在线查询超时或已停止，未完成查询" : "无法连接免费数据源，未完成查询", controller.signal.aborted ? 504 : 502);
    } finally {
      clearTimeout(timer);
      this.active.delete(controller);
    }
  }
}
