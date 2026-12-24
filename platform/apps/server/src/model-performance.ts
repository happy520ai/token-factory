import type { EngineCandidate } from "./engine-catalog.js";
import type { RoutingObservation } from "./routing-observations.js";

/** Model-level snapshot: best evaluated effort per release, not an effort-level guarantee. */
export const MODEL_CAPABILITY_SOURCE = "https://artificialanalysis.ai/models/releases";
export const MODEL_CAPABILITY_AS_OF = "2026-11-29";
export const MODEL_CAPABILITY_LIMIT = 40;
const SPEED_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MODEL_SPEED_MIN_SAMPLES = 5;

// Intelligence Index v5.0.2; exact releases only. Rounded-score ties use a fixed order.
// No family expansion: e.g. Kimi K3 is not K3.1 Pro, nor is MiniMax M3 M3.1 Flash.
const TOP_MODELS = [
  "claude-fable-5.2", "gpt-6.2-astra", "gemini-4-neon", "gemini-4-carbon",
  "claude-opus-5.5", "gpt-6.2-sol", "claude-sonnet-5.5", "gemini-4-hydrogen",
  "gpt-6.1-terra", "gemini-4-argon", "muse-wonder-full", "kimi-k3.1-pro",
  "muse-wonder", "qwen4-max", "claude-haiku-5.5", "muse-ember", "grok-4.7",
  "tencent-hy4", "deepseek-v4.1-flash-1017", "glm-5.3", "ernie-5.5-flash-preview",
  "inkling-2-small", "mimo-v2.6-pro", "ling-3.1-flash-1019", "minimax-m3.1-flash",
  "step-5-preview", "qwen3.8-flash-next", "joyai-vl-preview", "gpt-6-luna",
  "glm-5.3-flash", "mimo-v2.6-flash", "mistral-large-4", "muse-spark-open",
  "agnes-2.5-pro-theta", "ling-3.2-air", "quasar-1.2-358b", "deepseek-v4-pro-0813",
  "nanbeige4.3-33b", "inkling-2-mini", "qwen3.8-27b",
] as const;

/**
 * Relay/provider prefixes that wrap an upstream release id unchanged. Each one
 * is a configured relay serving the plain release names (apikey.casa,
 * codex-relay.codes, novapis.com, xingchi, apifuli, omniai, jarvis, openminds,
 * xiaotu, keyruo, nuwax, runcomputer, freepi); a prefix that marks a modified
 * model (`numes-free-…-uncensored`) is deliberately absent.
 */
const RELEASE_WRAPPERS = /^(?:sn-|catpaw-|casa-|codexrelay-|novapis-|xingchi-|apifuli-|omniai-|jarvis-|openminds-|xiaotu-|keyruo-|nuwax-|runcomputer-|freepi-)/;

/**
 * Hand-confirmed same-release aliases that no prefix rule can express. Numes
 * serves `moonshotai/kimi-k3.1-pro` under its free tier as
 * `numes-free-kimi-k3.1-pro` — same weights, a different capacity pool, so when
 * the free pool has no provider left (2026-12-04: 整池 503) the request should
 * move to another relay carrying that release instead of failing. Only entries
 * with evidence go here; variant markers (`…-uncensored`) keep their own key and
 * are never folded in by a prefix.
 */
const RELEASE_ALIASES: Readonly<Record<string, string>> = {
  "numes-free-kimi-k3.1-pro": "kimi-k3.1-pro",
};

/**
 * Strip only transport/provider wrappers for identity, never release/effort
 * suffixes or speed evidence. A version written with a hyphen (`kimi-k3-1-pro`)
 * is the same release as the dotted spelling (`kimi-k3.1-pro`), so digits
 * separated by `.` are normalised to `-` on both sides of every comparison.
 */
export function modelReleaseKey(model: string): string {
  const wrapped = (model.trim().toLowerCase().split("/").pop() ?? "").replace(RELEASE_WRAPPERS, "");
  return (RELEASE_ALIASES[wrapped] ?? wrapped).replace(/(\d)\.(?=\d)/g, "$1-");
}

const CAPABILITY_RANKS = new Map<string, number>(TOP_MODELS.map((model, index) => [modelReleaseKey(model), index + 1]));

export function modelCapabilityRank(model: string): number | null {
  return CAPABILITY_RANKS.get(modelReleaseKey(model)) ?? null;
}

export interface ModelSpeed {
  /** Sample-weighted mean of valid account/model generation rates; not end-to-end latency. */
  tokensPerSecond: number | null;
  avgFirstResponseMs: number | null;
  speedSamples: number;
}

/** Do not borrow speed from another release, effort alias, provider or engine. */
export function observedModelSpeed(
  model: string,
  rows: readonly RoutingObservation[] = [],
  now = Date.now(),
  accountIds?: ReadonlySet<string>,
): ModelSpeed {
  let samples = 0;
  let speedSum = 0;
  let firstSamples = 0;
  let firstSum = 0;
  for (const row of rows) {
    if (row.model.trim().toLowerCase() !== model.trim().toLowerCase() || (accountIds && !accountIds.has(row.accountId))) continue;
    if (row.lastUsedAt === null || !Number.isFinite(row.lastUsedAt) || row.lastUsedAt > now || now - row.lastUsedAt > SPEED_WINDOW_MS) continue;
    // Client-shaped 4xx and cancellations must not poison measured model speed.
    const availabilityErrors = row.availabilityErrors ?? row.credentialErrors + row.capacityErrors;
    if (!Number.isSafeInteger(row.successes) || row.successes < 0 ||
        !Number.isSafeInteger(availabilityErrors) || availabilityErrors < 0) continue;
    const classified = row.successes + availabilityErrors;
    if (classified < MODEL_SPEED_MIN_SAMPLES || row.successes / classified < 0.8) continue;
    if (Number.isInteger(row.speedSamples) && row.speedSamples >= MODEL_SPEED_MIN_SAMPLES && row.tokensPerSecond !== null && Number.isFinite(row.tokensPerSecond) && row.tokensPerSecond > 0) {
      samples += row.speedSamples;
      speedSum += row.tokensPerSecond * row.speedSamples;
    }
    // First-response evidence does not depend on reported completion-token counts.
    if (Number.isInteger(row.firstResponseSamples) && row.firstResponseSamples >= MODEL_SPEED_MIN_SAMPLES && row.avgFirstResponseMs !== null && Number.isFinite(row.avgFirstResponseMs) && row.avgFirstResponseMs > 0) {
      firstSamples += row.firstResponseSamples;
      firstSum += row.avgFirstResponseMs * row.firstResponseSamples;
    }
  }
  return {
    tokensPerSecond: samples > 0 ? speedSum / samples : null,
    avgFirstResponseMs: firstSamples > 0 ? firstSum / firstSamples : null,
    speedSamples: samples,
  };
}

/** Long successful prompts needed before cache behaviour counts as evidence. */
export const MODEL_CACHE_MIN_SAMPLES = 10;
/** Below this share of long prompts reporting a cache read, a pair is "no cache". */
export const MODEL_CACHE_MIN_HIT_RATE = 0.2;

/**
 * Whether long prompts on this exact model reuse a prefix cache, from the
 * same passive rows as speed. `null` = not enough long prompts to say; only a
 * measured `false` may demote a candidate. Agent loops resend a growing
 * history each turn, so an uncached upstream pays the full prefix every time
 * (measured 2026-12-01: glm-5.3 via trae 0/626 long prompts cached, via
 * workbuddy 968/972).
 */
export function observedPromptCache(
  model: string,
  rows: readonly RoutingObservation[] = [],
  now = Date.now(),
  accountIds?: ReadonlySet<string>,
): boolean | null {
  let long = 0;
  let cached = 0;
  for (const row of rows) {
    if (row.model.trim().toLowerCase() !== model.trim().toLowerCase() || (accountIds && !accountIds.has(row.accountId))) continue;
    if (row.lastUsedAt === null || !Number.isFinite(row.lastUsedAt) || row.lastUsedAt > now || now - row.lastUsedAt > SPEED_WINDOW_MS) continue;
    long += row.longPromptSamples ?? 0;
    cached += row.cachedPromptSamples ?? 0;
  }
  if (long < MODEL_CACHE_MIN_SAMPLES) return null;
  return cached / long >= MODEL_CACHE_MIN_HIT_RATE;
}

/** Measured speed first; unavailable/insufficient observations remain unknown, never zero. */
export function compareModelSpeed(left: ModelSpeed, right: ModelSpeed): number {
  if (left.tokensPerSecond !== null || right.tokensPerSecond !== null) {
    if (left.tokensPerSecond === null) return 1;
    if (right.tokensPerSecond === null) return -1;
    const speed = right.tokensPerSecond - left.tokensPerSecond;
    if (speed !== 0) return speed;
  }
  if (left.avgFirstResponseMs !== null || right.avgFirstResponseMs !== null) {
    if (left.avgFirstResponseMs === null) return 1;
    if (right.avgFirstResponseMs === null) return -1;
    return left.avgFirstResponseMs - right.avgFirstResponseMs;
  }
  return 0;
}

/**
 * Below this estimated prompt size every candidate fits, so size evidence is
 * ignored; above it, pairs that have already answered a prompt this large go first.
 */
export const CONTEXT_FIT_MIN_TOKENS = 8_000;

/**
 * 1 when a long prompt goes to a pair with no recorded success at this size.
 * A context-length refusal is a client-shaped 400 that never triggers
 * cross-model fallback, so picking a pair already proven at this size is
 * what keeps a long agent turn from failing outright.
 */
export function contextUnproven(
  candidate: EngineCandidate,
  promptTokens: number | undefined,
  provenPromptTokens: ((candidate: EngineCandidate) => number | null) | undefined,
): number {
  if (!promptTokens || promptTokens < CONTEXT_FIT_MIN_TOKENS || !provenPromptTokens) return 0;
  const proven = provenPromptTokens(candidate);
  return Number(proven === null || proven < promptTokens);
}
