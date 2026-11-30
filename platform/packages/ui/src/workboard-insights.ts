import type { WorkBoardSupply } from "./api.js";

export type ConsumptionGroup = "model" | "account";
export type ConsumptionMetric = "requests" | "outputTokens";

export interface ConsumptionRow {
  id: string;
  name: string;
  engines: string[];
  requests: number;
  errors: number;
  outputTokens: number | null;
  missingTokenSupplies: number;
  supplies: number;
}

/** 来自完整供给快照，不从已分页的请求明细推算用量。 */
export function consumptionRows(supplies: WorkBoardSupply[], group: ConsumptionGroup): ConsumptionRow[] {
  const rows = new Map<string, ConsumptionRow>();
  for (const supply of supplies) {
    const id = group === "model" ? supply.model : `${supply.engine}:${supply.accountId}`;
    let row = rows.get(id);
    if (!row) {
      row = {
        id,
        name: group === "model" ? supply.model : supply.accountName,
        engines: [],
        requests: 0,
        errors: 0,
        outputTokens: null,
        missingTokenSupplies: 0,
        supplies: 0,
      };
      rows.set(id, row);
    }
    if (!row.engines.includes(supply.engine)) row.engines.push(supply.engine);
    row.requests += supply.requests;
    row.errors += supply.errors;
    row.supplies += 1;
    if (supply.outputTokens !== null && Number.isFinite(supply.outputTokens) && supply.outputTokens >= 0) {
      row.outputTokens = (row.outputTokens ?? 0) + supply.outputTokens;
    } else if (supply.requests > 0) {
      row.missingTokenSupplies += 1;
    }
  }
  return [...rows.values()];
}

export function rankConsumption(rows: ConsumptionRow[], metric: ConsumptionMetric): ConsumptionRow[] {
  return [...rows].sort((a, b) => {
    const av = a[metric];
    const bv = b[metric];
    if (av === null && bv !== null) return 1;
    if (bv === null && av !== null) return -1;
    return (bv ?? 0) - (av ?? 0) || b.requests - a.requests || a.id.localeCompare(b.id);
  });
}

export function recordedOutputTokens(supplies: WorkBoardSupply[]): number | null {
  const values = supplies.map((row) => row.outputTokens)
    .filter((value): value is number => value !== null && Number.isFinite(value) && value >= 0);
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
}

export function measuredSpeeds(supplies: WorkBoardSupply[]): WorkBoardSupply[] {
  return supplies.filter((row) => row.tokensPerSecond !== null && Number.isFinite(row.tokensPerSecond) && row.tokensPerSecond >= 0)
    .sort((a, b) => b.tokensPerSecond! - a.tokensPerSecond! || b.requests - a.requests || a.model.localeCompare(b.model));
}
