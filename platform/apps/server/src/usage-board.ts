import type { UsageDailyRecord } from "@coding-hub/core";
import type { EngineId } from "./engine-catalog.js";
import { catalogName, modelKey } from "./engine-catalog.js";

/** One row of the per-model usage board (merged across engines by model name). */
export interface ModelUsageRow {
  /** Every engine that served this model in the window. */
  engines: EngineId[];
  /** Engine-side id as last seen; kept so the console can show provenance. */
  model: string;
  /** Provider prefix stripped, i.e. what people call the model. */
  name: string;
  provider?: string;
  calls: number;
  errors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** USD; null when the engine does not price this model at all. */
  cost: number | null;
  unpricedCalls: number;
  /** Filled in by `mergeModelUsage`: share of all tokens, and cache share of prompt. */
  share?: number;
  cacheRate?: number;
}

export interface ModelUsageTotals {
  calls: number;
  errors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number;
  unpricedCalls: number;
  models: number;
}

export interface ModelUsageDay {
  date: string;
  magpie: UsageDailyRecord | null;
  agent2api: UsageDailyRecord | null;
}

/** What each engine reports for one window, before merging. */
export interface EngineUsageInput {
  engine: EngineId;
  models: Array<{
    model: string;
    provider?: string;
    calls: number;
    errors: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    totalTokens: number;
    cost?: number;
    unpricedCalls?: number;
  }>;
  daily: UsageDailyRecord[];
}

/** True when a name carries no uppercase at all — an engine-lowercased id. */
function isLowercase(name: string): boolean {
  return name === name.toLowerCase();
}

/**
 * Fold both engines' per-model numbers into one ranked list.
 *
 * Rows are keyed by model *name*, not by engine: "how much did this model cost
 * me" must not depend on which side happened to serve the call. The engines
 * spell names differently (`Kimi-K3.1-Pro` vs `kimi-k3.1-pro`, and Magpie
 * prefixes its provider), so `modelKey` normalises case and punctuation.
 *
 * Costs only add up when at least one side priced the model; a model that is
 * free on both sides keeps `cost: null` rather than claiming $0.00.
 */
export function mergeModelUsage(inputs: EngineUsageInput[]): {
  rows: ModelUsageRow[];
  totals: ModelUsageTotals;
  daily: ModelUsageDay[];
} {
  const merged = new Map<string, ModelUsageRow>();

  for (const input of inputs) {
    for (const item of input.models) {
      const name = catalogName(input.engine, item.model);
      const key = modelKey(name);
      const row =
        merged.get(key) ??
        ({
          engines: [],
          model: item.model,
          name,
          provider: item.provider,
          calls: 0,
          errors: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cost: null,
          unpricedCalls: 0,
        } satisfies ModelUsageRow);
      if (!row.engines.includes(input.engine)) row.engines.push(input.engine);
      if (!row.provider && item.provider) row.provider = item.provider;
      // Engines often lowercase their ids (`glm-5.3`) while the other side keeps
      // the brand casing (`GLM-5.3`). Keep the cased spelling for display; the
      // merged key already treats them as the same model.
      if (isLowercase(row.name) && !isLowercase(name)) row.name = name;
      row.calls += item.calls;
      row.errors += item.errors;
      row.inputTokens += item.inputTokens;
      row.cacheReadTokens += item.cacheReadTokens;
      row.outputTokens += item.outputTokens;
      row.totalTokens += item.totalTokens;
      if (item.cost !== undefined) row.cost = (row.cost ?? 0) + item.cost;
      row.unpricedCalls += item.unpricedCalls ?? 0;
      merged.set(key, row);
    }
  }

  const rows = [...merged.values()].sort((left, right) => right.totalTokens - left.totalTokens);
  const totalTokens = rows.reduce((sum, row) => sum + row.totalTokens, 0);

  const totals = rows.reduce<ModelUsageTotals>(
    (acc, row) => ({
      calls: acc.calls + row.calls,
      errors: acc.errors + row.errors,
      inputTokens: acc.inputTokens + row.inputTokens,
      cacheReadTokens: acc.cacheReadTokens + row.cacheReadTokens,
      outputTokens: acc.outputTokens + row.outputTokens,
      totalTokens: acc.totalTokens + row.totalTokens,
      cost: acc.cost + (row.cost ?? 0),
      unpricedCalls: acc.unpricedCalls + row.unpricedCalls,
      models: acc.models,
    }),
    { calls: 0, errors: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, unpricedCalls: 0, models: rows.length },
  );

  const byDate = new Map<string, ModelUsageDay>();
  for (const input of inputs) {
    for (const record of input.daily) {
      const entry = byDate.get(record.date) ?? { date: record.date, magpie: null, agent2api: null };
      entry[input.engine] = record;
      byDate.set(record.date, entry);
    }
  }

  return {
    rows: rows.map((row) => ({
      ...row,
      share: totalTokens > 0 ? row.totalTokens / totalTokens : 0,
      cacheRate:
        row.inputTokens + row.cacheReadTokens > 0
          ? row.cacheReadTokens / (row.inputTokens + row.cacheReadTokens)
          : 0,
    })),
    totals,
    daily: [...byDate.values()].sort((left, right) => right.date.localeCompare(left.date)),
  };
}
