import { catalogName, modelKey } from "./engine-catalog.js";
/** True when a name carries no uppercase at all — an engine-lowercased id. */
function isLowercase(name) {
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
export function mergeModelUsage(inputs) {
    const merged = new Map();
    for (const input of inputs) {
        for (const item of input.models) {
            const name = catalogName(input.engine, item.model);
            const key = modelKey(name);
            const row = merged.get(key) ??
                {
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
                };
            if (!row.engines.includes(input.engine))
                row.engines.push(input.engine);
            if (!row.provider && item.provider)
                row.provider = item.provider;
            // Engines often lowercase their ids (`glm-5.3`) while the other side keeps
            // the brand casing (`GLM-5.3`). Keep the cased spelling for display; the
            // merged key already treats them as the same model.
            if (isLowercase(row.name) && !isLowercase(name))
                row.name = name;
            row.calls += item.calls;
            row.errors += item.errors;
            row.inputTokens += item.inputTokens;
            row.cacheReadTokens += item.cacheReadTokens;
            row.outputTokens += item.outputTokens;
            row.totalTokens += item.totalTokens;
            if (item.cost !== undefined)
                row.cost = (row.cost ?? 0) + item.cost;
            row.unpricedCalls += item.unpricedCalls ?? 0;
            merged.set(key, row);
        }
    }
    const rows = [...merged.values()].sort((left, right) => right.totalTokens - left.totalTokens);
    const totalTokens = rows.reduce((sum, row) => sum + row.totalTokens, 0);
    const totals = rows.reduce((acc, row) => ({
        calls: acc.calls + row.calls,
        errors: acc.errors + row.errors,
        inputTokens: acc.inputTokens + row.inputTokens,
        cacheReadTokens: acc.cacheReadTokens + row.cacheReadTokens,
        outputTokens: acc.outputTokens + row.outputTokens,
        totalTokens: acc.totalTokens + row.totalTokens,
        cost: acc.cost + (row.cost ?? 0),
        unpricedCalls: acc.unpricedCalls + row.unpricedCalls,
        models: acc.models,
    }), { calls: 0, errors: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, unpricedCalls: 0, models: rows.length });
    const byDate = new Map();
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
            cacheRate: row.inputTokens + row.cacheReadTokens > 0
                ? row.cacheReadTokens / (row.inputTokens + row.cacheReadTokens)
                : 0,
        })),
        totals,
        daily: [...byDate.values()].sort((left, right) => right.date.localeCompare(left.date)),
    };
}
//# sourceMappingURL=usage-board.js.map