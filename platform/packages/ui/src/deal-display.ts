/**
 * 福利流展示口径：与服务端 deal-enrichment 的分类保持一致。
 *
 * 单独成文件是为了让「获取方式 / 领域 / 时效」这三套文案可被单测覆盖，
 * 避免它们散落在组件里各写一份。
 */

export type ObtainMode = "free" | "conditional" | "lottery" | "trial" | "promo" | "paid" | "unknown";

export const OBTAIN_LABEL: Record<ObtainMode, string> = {
  free: "直接白嫖",
  conditional: "有条件",
  lottery: "抽奖",
  trial: "试用",
  promo: "推广",
  paid: "需付费",
  unknown: "未判定",
};

/** 获取方式的确定度排序（越靠前越「拿到手」）。 */
export const OBTAIN_ORDER: ObtainMode[] = ["free", "conditional", "trial", "lottery", "promo", "paid", "unknown"];

export const CATEGORY_LABEL: Record<string, string> = {
  ai: "AI 额度",
  cloud: "云服务",
  game: "游戏",
  software: "软件",
  goods: "实物",
  other: "其它",
};

export function obtainLabel(obtain: string | null | undefined): string {
  const key = (obtain ?? "unknown") as ObtainMode;
  return OBTAIN_LABEL[key] ?? OBTAIN_LABEL.unknown;
}

export function categoryLabel(category: string | null | undefined): string {
  return CATEGORY_LABEL[category ?? ""] ?? "其它";
}

/** 时效标签：优先说清「能不能领」，而不是堆砌天数。 */
export function freshnessLabel(input: {
  isExpired?: boolean;
  isStale?: boolean;
  ageDays?: number | null;
  endsAt?: string | null;
}): string {
  if (input.isExpired) return "已过期";
  if (input.isStale) return `已过时（${input.ageDays ?? "?"} 天前）`;
  if (input.endsAt) return `至 ${input.endsAt.slice(0, 10)}`;
  if (input.ageDays === null || input.ageDays === undefined) return "—";
  if (input.ageDays <= 0) return "今天";
  if (input.ageDays === 1) return "昨天";
  return `${input.ageDays} 天前`;
}

/** 分数分档，用于给用户一个可扫的优先级。 */
export function scoreTier(score: number): "high" | "mid" | "low" {
  if (score >= 70) return "high";
  if (score >= 45) return "mid";
  return "low";
}
