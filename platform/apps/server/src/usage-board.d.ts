import type { UsageDailyRecord } from "@coding-hub/core";
import type { EngineId } from "./engine-catalog.js";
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
export declare function mergeModelUsage(inputs: EngineUsageInput[]): {
    rows: ModelUsageRow[];
    totals: ModelUsageTotals;
    daily: ModelUsageDay[];
};
