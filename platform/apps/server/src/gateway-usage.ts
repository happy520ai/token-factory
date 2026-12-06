export interface GatewayTokenUsage {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

const EMPTY_USAGE: GatewayTokenUsage = {
  inputTokens: null,
  cacheReadTokens: null,
  outputTokens: null,
  totalTokens: null,
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function token(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function firstToken(source: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const parsed = token(source[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** Normalize documented usage fields without estimating missing measurements. */
export function usageFromPayload(value: unknown): GatewayTokenUsage | null {
  const root = record(value);
  if (!root) return null;
  const response = record(root.response);
  const message = record(root.message);
  const usage = record(root.usage)
    ?? record(response?.usage)
    ?? record(message?.usage)
    ?? record(root.usageMetadata);
  if (!usage) return null;

  const inputDetails = record(usage.prompt_tokens_details)
    ?? record(usage.input_tokens_details)
    ?? record(usage.inputTokenDetails);
  const directCacheRead = firstToken(usage, [
    "cache_read_tokens", "cache_read", "cacheReadTokens", "cacheRead",
    "cache_read_input_tokens", "cachedContentTokenCount",
  ]);
  const cacheReadTokens = directCacheRead ?? firstToken(inputDetails ?? {}, ["cached_tokens", "cachedTokens"]);
  const cacheCreationTokens = firstToken(usage, ["cache_creation_input_tokens"]);
  const promptTokens = firstToken(usage, ["prompt_tokens", "input_tokens", "input", "inputTokens", "promptTokenCount"])
    ?? firstToken(message ?? {}, ["input_tokens"]);
  const inputExcludesCacheReads = "input" in usage || "cache_read_input_tokens" in usage;
  const inputTokens = promptTokens === null
    ? null
    : inputExcludesCacheReads
      ? promptTokens
      : Math.max(0, promptTokens - (cacheReadTokens ?? 0));
  const outputTokens = firstToken(usage, ["completion_tokens", "output_tokens", "output", "outputTokens", "candidatesTokenCount"]);
  const reportedTotal = firstToken(usage, ["total_tokens", "totalTokens", "totalTokenCount"]);
  const totalTokens = reportedTotal ?? (inputTokens !== null && outputTokens !== null
    ? inputTokens + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0) + outputTokens
    : null);
  if (inputTokens === null && cacheReadTokens === null && outputTokens === null && totalTokens === null) return null;
  return { inputTokens, cacheReadTokens, outputTokens, totalTokens };
}

/** Merge partial protocol events (for example Anthropic input then output usage). */
export function mergeGatewayUsage(
  current: GatewayTokenUsage | null,
  update: GatewayTokenUsage | null,
): GatewayTokenUsage | null {
  if (!update) return current;
  const merged: GatewayTokenUsage = {
    inputTokens: update.inputTokens ?? current?.inputTokens ?? null,
    cacheReadTokens: update.cacheReadTokens ?? current?.cacheReadTokens ?? null,
    outputTokens: update.outputTokens ?? current?.outputTokens ?? null,
    totalTokens: update.totalTokens ?? current?.totalTokens ?? null,
  };
  if (merged.totalTokens === null && merged.inputTokens !== null && merged.outputTokens !== null) {
    merged.totalTokens = merged.inputTokens + merged.outputTokens;
  }
  return merged;
}

export function emptyGatewayUsage(): GatewayTokenUsage {
  return { ...EMPTY_USAGE };
}
