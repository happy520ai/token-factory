/**
 * AIHOT「Token 羊毛」数据源。
 *
 * 页面 https://aihot.news/free-tokens 是 React Router 流式渲染，服务端把 loader 数据
 * 以 turbo-stream 的扁平数组内联在 HTML 里（window.__reactRouterContext.streamController
 * .enqueue("...")）。这里解析出结构化的条目。
 *
 * 相比 awesome-free-llm-apis 的静态 provider 清单，它的价值在于：
 *   - 指向**具体活动**（官方活动页链接），不是「去创建 API Key」的通用页面；
 *   - 标注每日/每月/一次性/限时、有效期、是否需实名/仅客户端、折算人民币额度；
 *   - 覆盖国内平台（豆包、TRAE、WorkBuddy、魔搭、小浣熊、智谱…）——这些正好是
 *     工厂里已支持、但静态清单没有的 provider。
 */

const SOURCE_URL = process.env.AIHOT_FREE_TOKENS_URL || "https://aihot.news/free-tokens";

export interface AihotDeal {
  id: string;
  kind: string;
  title: string;
  provider: string;
  detail: string;
  url: string;
  evidence: string;
  validity: string;
  label: string;
  face: string;
  yuan: number | null;
  models: string[];
  endsAt: string | null;
  clientOnly: boolean;
  desktopOnly: boolean;
  realName: boolean;
  studentOnly: boolean;
  autoRenews: boolean;
  verifiedAt: string | null;
  tags: string[];
}

export interface AihotSnapshot {
  deals: AihotDeal[];
  fetchedAt: number;
  sourceUrl: string;
}

/** 解析 turbo-stream 扁平数组：{_1:2} 里的数字是「指向值表的下标」。 */
function revive(flat: unknown[], index: number, depth = 0): unknown {
  if (index === null || index === undefined || index < 0 || depth > 12) return undefined;
  const value = flat[index];
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((target) => revive(flat, target as number, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, target] of Object.entries(value as Record<string, number>)) {
    const keyName = (flat[Number(key.slice(1))] as string) ?? key.slice(1);
    out[String(keyName)] = revive(flat, target, depth + 1);
  }
  return out;
}

/** 从 HTML 里抽出 React Router 的流式 payload 并还原 loader 数据。 */
export function parseAihotFreeTokens(html: string): AihotDeal[] {
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? "");
  const body = scripts.find((s) => s.includes("__reactRouterContext.streamController.enqueue"));
  if (!body) throw new Error("AIHOT 页面结构已变化：找不到流式 payload");
  const chunks: string[] = [];
  const re = /streamController\.enqueue\(("[\s\S]*?")\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body))) chunks.push(JSON.parse(match[1] ?? "null") as string);
  if (!chunks.length) throw new Error("AIHOT 页面结构已变化：payload 为空");

  const flat = JSON.parse(chunks.join("")) as unknown[];
  const root = revive(flat, 0) as {
    loaderData?: Record<string, { deals?: unknown[] }>;
  };
  const deals = root?.loaderData?.["free-tokens"]?.deals;
  if (!Array.isArray(deals)) throw new Error("AIHOT 页面结构已变化：找不到 deals 列表");

  return (deals as Array<Record<string, unknown>>).map((deal) => ({
    id: String(deal.id ?? ""),
    kind: String(deal.kind ?? ""),
    title: String(deal.title ?? ""),
    provider: String(deal.provider ?? ""),
    detail: String(deal.detail ?? ""),
    url: String(deal.url ?? ""),
    evidence: String(deal.evidence ?? ""),
    validity: String(deal.validity ?? ""),
    label: String(deal.label ?? ""),
    face: String(deal.face ?? ""),
    yuan: typeof deal.yuan === "number" ? deal.yuan : null,
    models: Array.isArray(deal.models)
      ? (deal.models as Array<{ name?: string; slug?: string }>)
          .map((m) => String(m.name ?? m.slug ?? ""))
          .filter(Boolean)
      : [],
    endsAt: deal.endsAt ? String(deal.endsAt) : null,
    clientOnly: deal.clientOnly === true,
    desktopOnly: deal.desktopOnly === true,
    realName: deal.realName === true,
    studentOnly: deal.studentOnly === true,
    autoRenews: deal.autoRenews === true,
    verifiedAt: deal.verifiedAt ? String(deal.verifiedAt) : null,
    tags: Array.isArray(deal.tags) ? (deal.tags as unknown[]).map(String) : [],
  }));
}

/** AIHOT 新闻流条目（/all），用于挖掘尚未登上 Token 羊毛页的活动。 */
export interface AihotNewsItem {
  id: string;
  title: string;
  summary: string;
  sourceName: string;
  url: string;
  publishedAt: string;
  category: string;
  tags: string[];
}

/** 解析 /all 的新闻列表（与 free-tokens 同构的 turbo-stream，loader key 不同）。 */
export function parseAihotAll(html: string): AihotNewsItem[] {
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? "");
  const body = scripts.find((s) => s.includes("__reactRouterContext.streamController.enqueue"));
  if (!body) throw new Error("AIHOT 页面结构已变化：找不到流式 payload");
  const chunks: string[] = [];
  const re = /streamController\.enqueue\(("[\s\S]*?")\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body))) chunks.push(JSON.parse(match[1] ?? "null") as string);
  if (!chunks.length) throw new Error("AIHOT 页面结构已变化：payload 为空");
  const flat = JSON.parse(chunks.join("")) as unknown[];
  const root = revive(flat, 0) as {
    loaderData?: Record<string, { data?: { items?: Array<Record<string, unknown>> } }>;
  };
  const items = root?.loaderData?.["routes/all"]?.data?.items;
  if (!Array.isArray(items)) throw new Error("AIHOT 页面结构已变化：找不到 /all 的 items");
  return items
    .map((item): AihotNewsItem => {
      const source = record(item.source);
      return {
        id: String(item.id ?? ""),
        title: String(item.title ?? ""),
        summary: String(item.summary ?? ""),
        sourceName: String(source?.name ?? ""),
        url: item.id ? `https://aihot.news/items/${item.id}` : "",
        publishedAt: String(item.publishedAt ?? ""),
        category: String(item.category ?? ""),
        tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
      };
    })
    .filter((item) => item.id && item.title);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 拉取并解析。外网抖动时重试两次，避免一次失败就整轮同步作废。 */
export async function fetchAihotFreeTokens(): Promise<AihotSnapshot> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(SOURCE_URL, {
        headers: {
          "user-agent": "coding-hub-benefits/1.0",
          accept: "text/html,application/xhtml+xml",
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`AIHOT 返回 HTTP ${response.status}`);
      const html = await response.text();
      return {
        deals: parseAihotFreeTokens(html),
        fetchedAt: Date.now(),
        sourceUrl: SOURCE_URL,
      };
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("AIHOT 拉取失败");
}

/**
 * AIHOT 的 provider 名 → 工厂/引擎的 provider id。
 * 只映射引擎真正认识的那几家；其余留空（只能当「机会」看，不能一键接入）。
 *
 * id 取自引擎 /api/accounts 返回的 provider 清单（Agent2API 插件注册表），
 * 对不上的宁可留空 —— 填错会让「接入」按钮指向一个不存在的 provider。
 */
export const PROVIDER_ALIASES: Record<string, string> = {
  豆包: "doubaowork",
  豆包工作: "doubaowork",
  "字节 TRAE": "trae",
  TRAE: "trae",
  "腾讯 WorkBuddy": "workbuddy",
  WorkBuddy: "workbuddy",
  "阿里云 Qoder": "qoder",
  Qoder: "qoder",
  "魔搭社区": "modelscope",
  硅基流动: "siliconflow",
  "商汤小浣熊": "raccoon",
  "华为云 OfficeAce": "officeace",
  OfficeAce: "officeace",
  "智谱 ZCode": "zcode",
  ZCode: "zcode",
  "智谱 AutoClaw": "autoclaw",
  AutoClaw: "autoclaw",
  "科大讯飞 AStudio": "astudio",
  AStudio: "astudio",
  "千问办公": "qwenwork",
  DeepSeek: "deepseek",
  Cloudflare: "cloudflare-workers-ai",
  "阿里云百炼": "alibaba-cloud-model-studio",
  MiniMax: "minimax",
  "火山方舟": "volcengine-ark",
  "百度千帆": "baidu-qianfan",
  "百度文心": "baidu-wenxin",
  "腾讯 ima": "ima",
  // 腾讯云开发（CloudBase）的赠送额度只能在小程序/云开发内消耗，引擎没有对应 provider。
  // 不要映射到别家：映射错会让面板把别家 provider 的账号数显示成这条的「池内 N」。
};

/** 把 AIHOT 的 provider 名归一化到工厂的 provider id（认不出来返回 ""）。 */
export function resolveProviderId(providerName: string): string {
  const key = providerName.trim();
  if (PROVIDER_ALIASES[key]) return PROVIDER_ALIASES[key];
  const lower = key.toLowerCase();
  for (const [name, id] of Object.entries(PROVIDER_ALIASES)) {
    if (name.toLowerCase() === lower) return id;
  }
  return "";
}
