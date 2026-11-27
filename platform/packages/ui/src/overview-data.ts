import type { ModelUsageSnapshot } from "./api.js";

const dayMs = 86_400_000;
const validCount = (value: number): boolean => Number.isFinite(value) && value >= 0;

export function dailyUsage(snapshot: ModelUsageSnapshot) {
  const anchor = new Date(snapshot.generatedAt);
  if (!Number.isFinite(anchor.getTime())) return [];
  const end = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate());
  const byDate = new Map(snapshot.daily.map((day) => [day.date, day]));
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(end - (6 - index) * dayMs).toISOString().slice(0, 10);
    const day = byDate.get(date);
    const requests = (engine: "magpie" | "agent2api") => {
      const value = day?.[engine]?.requests;
      return value !== undefined && validCount(value) ? value : null;
    };
    return { date, magpie: requests("magpie"), agent2api: requests("agent2api") };
  });
}

export function topModels(snapshot: ModelUsageSnapshot) {
  const rows = snapshot.rows.filter((row) => validCount(row.totalTokens) && row.totalTokens > 0);
  const total = rows.reduce((sum, row) => sum + row.totalTokens, 0);
  return [...rows]
    .sort((left, right) => right.totalTokens - left.totalTokens || left.model.localeCompare(right.model))
    .slice(0, 5)
    .map((row) => ({ ...row, tokenShare: total > 0 ? row.totalTokens / total : 0 }));
}
