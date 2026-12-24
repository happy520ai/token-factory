import { modelKey, type EngineCandidate } from "./engine-catalog.js";
import { MODEL_FALLBACK_WINDOW_MS, canSmartRoute, isTextModel, type SmartRouteTier } from "./model-fallback.js";
import { compareModelSpeed, contextUnproven, MODEL_CAPABILITY_LIMIT, modelCapabilityRank, modelReleaseKey, observedModelSpeed, observedPromptCache } from "./model-performance.js";
import type { RecommendationsSnapshot } from "./recommendations.js";
import type { RoutingObservation } from "./routing-observations.js";

/** `smart-route` chooses its internal fast/strong tier from each request. */
export type SmartRouteAlias = SmartRouteTier | "auto";

/** Only one client-facing name; internal tiers are selected from request signals. */
export const SMART_ROUTE_ALIASES: Readonly<Record<string, SmartRouteAlias>> = {
  "smart-route": "auto",
};

/**
 * A pair is demoted (not removed) when at least `minSamples` final outcomes in
 * the last 24 h succeeded less often than `minSuccessRate`; the same 80 % floor
 * the account routing policy applies per account.
 */
export const SMART_ROUTE_RELIABILITY = { minSamples: 10, minSuccessRate: 0.8 } as const;
export const SMART_ROUTE_COVERAGE_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000;

export function smartRouteTier(model: string): SmartRouteAlias | null {
  return Object.hasOwn(SMART_ROUTE_ALIASES, model) ? SMART_ROUTE_ALIASES[model]! : null;
}

/**
 * Thresholds for the single `smart-route` entry. Most of the gain from routing comes from
 * the kind of task, so the profile reads what the protocol already states
 * (effort hints, thinking, tool turns, prompt size) instead of guessing
 * difficulty from the wording.
 */
export const SMART_ROUTE_PROFILE = {
  /** A harness that offers this many function tools is driving an agent. */
  agentTools: 3,
  /** Estimated prompt tokens from which a request counts as long-context work. */
  longContextTokens: 32_000,
} as const;

export type SmartRouteReason =
  | "alias" | "effort-low" | "effort-high" | "thinking"
  | "agent-loop" | "agent-tools" | "long-context" | "simple";

export interface SmartRouteProfile {
  tier: SmartRouteTier;
  /** The first request signal that decided the tier (`alias` for fixed tiers). */
  reason: SmartRouteReason;
  /** UTF-8 bytes / 4 of the prompt parts; a cheap estimate, not a tokenizer count. */
  promptTokens: number;
}

/**
 * Rough prompt size: system/instructions, history and tool definitions all
 * reach the model. Bytes / 4 tends to undercount JSON and CJK text, so it
 * errs towards treating a prompt as smaller, i.e. towards fewer demotions.
 */
export function estimatePromptTokens(body: Record<string, unknown> | null): number {
  if (!body) return 0;
  let bytes = 0;
  for (const part of [body.system, body.instructions, body.messages, body.input, body.tools]) {
    if (part === undefined || part === null) continue;
    bytes += Buffer.byteLength(typeof part === "string" ? part : JSON.stringify(part));
  }
  return Math.ceil(bytes / 4);
}

function effortHint(body: Record<string, unknown>): "low" | "high" | null {
  const values = [
    body.reasoning_effort,
    (body.reasoning as { effort?: unknown } | undefined)?.effort,
    (body.output_config as { effort?: unknown } | undefined)?.effort,
  ];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const effort = value.toLowerCase();
    if (effort === "none" || effort === "minimal" || effort === "low") return "low";
    if (effort === "high" || effort === "xhigh" || effort === "max") return "high";
  }
  return null;
}

/** Tool turns already in the history: Chat, Responses and Anthropic Messages shapes. */
function hasToolHistory(body: Record<string, unknown>): boolean {
  const items = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
  return items.some((value) => {
    if (!value || typeof value !== "object") return false;
    const item = value as Record<string, unknown>;
    if (item.role === "tool" || item.type === "function_call" || item.type === "function_call_output") return true;
    if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0) return true;
    return Array.isArray(item.content) && item.content.some((block) => {
      const type = (block as { type?: unknown } | null)?.type;
      return type === "tool_use" || type === "tool_result";
    });
  });
}

/**
 * Decide the tier for the single `smart-route` name from request signals:
 * low effort → fast; high effort or extended thinking → strong; tool turns
 * in the history or a multi-tool harness → strong; a long prompt → strong;
 * anything else is a simple request → fast.
 */
export function profileSmartRouteRequest(alias: SmartRouteAlias, body: Record<string, unknown> | null): SmartRouteProfile {
  const promptTokens = estimatePromptTokens(body);
  if (alias !== "auto") return { tier: alias, reason: "alias", promptTokens };
  const decide = (tier: SmartRouteTier, reason: SmartRouteReason): SmartRouteProfile => ({ tier, reason, promptTokens });
  if (!body) return decide("fast", "simple");
  const effort = effortHint(body);
  if (effort === "low") return decide("fast", "effort-low");
  if (effort === "high") return decide("strong", "effort-high");
  const thinking = (body.thinking as { type?: unknown } | undefined)?.type;
  if (thinking === "enabled" || thinking === "adaptive") return decide("strong", "thinking");
  if (hasToolHistory(body)) return decide("strong", "agent-loop");
  if (Array.isArray(body.tools) && body.tools.length >= SMART_ROUTE_PROFILE.agentTools) return decide("strong", "agent-tools");
  if (promptTokens >= SMART_ROUTE_PROFILE.longContextTokens) return decide("strong", "long-context");
  return decide("fast", "simple");
}

/**
 * Initial selection only: no inference probes, guessed prices, or fixed model target.
 * Expiring credits, three-day coverage, session continuity and health/context
 * safeguards remain ordered gates. Within each gate, the weighted reward score
 * balances fresh performance evidence, capability, cache, fairness and recovery.
 * Speed and cache evidence never cross engines.
 */
export interface SmartRouteRewardSignals {
  speed: number;
  capability: number;
  reliability: number;
  context: number;
  cache: number;
  balance: number;
  success: number;
  recoveryPenalty: number;
}

/** Positive rewards sum to 100 score points; recovery is a separate bounded penalty. */
export const SMART_ROUTE_REWARD_WEIGHTS = {
  fast: { speed: 35, capability: 15 },
  strong: { speed: 15, capability: 35 },
  reliability: 10,
  context: 10,
  cache: 5,
  balance: 15,
  success: 10,
  recoveryPenalty: 10,
} as const;

function unitScore(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.5;
}

/** A cheap weighted score; all evidence is precomputed/cached before selection. */
export function smartRouteRewardScore(tier: SmartRouteTier, signals: SmartRouteRewardSignals): number {
  const weights = SMART_ROUTE_REWARD_WEIGHTS;
  const tierWeights = weights[tier];
  return Math.round((
    unitScore(signals.speed) * tierWeights.speed +
    unitScore(signals.capability) * tierWeights.capability +
    unitScore(signals.reliability) * weights.reliability +
    unitScore(signals.context) * weights.context +
    unitScore(signals.cache) * weights.cache +
    unitScore(signals.balance) * weights.balance +
    unitScore(signals.success) * weights.success -
    unitScore(signals.recoveryPenalty) * weights.recoveryPenalty
  ) * 100) / 100;
}

function dynamicPercentile(value: number | null, values: readonly (number | null)[], higherIsBetter: boolean): number {
  if (value === null || !Number.isFinite(value)) return 0.5;
  const known = values.filter((entry): entry is number => entry !== null && Number.isFinite(entry));
  if (known.length <= 1) return known.length ? 0.75 : 0.5;
  const better = known.filter((entry) => higherIsBetter ? entry < value : entry > value).length;
  const equal = known.filter((entry) => entry === value).length;
  return (better + Math.max(0, equal - 1) / 2) / (known.length - 1);
}

function daysIdleScore(lastRoutedAt: number | undefined, now: number): number {
  if (lastRoutedAt === undefined || !Number.isFinite(lastRoutedAt) || lastRoutedAt <= 0) return 1;
  return Math.max(0, Math.min(1, (now - lastRoutedAt) / SMART_ROUTE_COVERAGE_INTERVAL_MS));
}

interface ObservedModelReliability {
  /** Bayesian-smoothed success share; null until the same minimum sample floor as gateway outcomes. */
  reliability: number | null;
  unreliable: boolean;
}

/**
 * Learn availability from passive engine attempts, not only the gateway's final
 * response. A failed model attempt followed by a successful fallback otherwise
 * disappears from `gateway_requests`. Callers must pass the account-scoped rows
 * so disabled/ineligible accounts cannot demote a healthy model.
 */
function observedModelReliability(
  model: string,
  rows: readonly RoutingObservation[] | undefined,
  now: number,
): ObservedModelReliability {
  let successes = 0;
  let availabilityErrors = 0;
  for (const row of rows ?? []) {
    if (row.model.trim().toLowerCase() !== model.trim().toLowerCase() ||
        row.lastUsedAt === null || !Number.isFinite(row.lastUsedAt) ||
        row.lastUsedAt > now || now - row.lastUsedAt > MODEL_FALLBACK_WINDOW_MS) continue;
    const rowAvailabilityErrors = row.availabilityErrors ?? row.credentialErrors + row.capacityErrors;
    if (!Number.isSafeInteger(row.successes) || row.successes < 0 ||
        !Number.isSafeInteger(rowAvailabilityErrors) || rowAvailabilityErrors < 0) continue;
    successes += row.successes;
    availabilityErrors += rowAvailabilityErrors;
  }
  const samples = successes + availabilityErrors;
  if (samples < SMART_ROUTE_RELIABILITY.minSamples) return { reliability: null, unreliable: false };
  return {
    reliability: (successes + 4) / (samples + 5),
    unreliable: successes / samples < SMART_ROUTE_RELIABILITY.minSuccessRate,
  };
}

export function selectSmartRouteCandidates(input: {
  endpoint: string;
  body: Record<string, unknown> | null;
  catalog: EngineCandidate[];
  recentSuccesses: EngineCandidate[];
  /** Most recent gateway request timestamp per exact engine/model pair. */
  lastRoutedAt?: ReadonlyMap<string, number>;
  recommendations?: RecommendationsSnapshot | null;
  observations?: readonly RoutingObservation[];
  /** Passive Magpie rows keyed by the Magpie model id (`xingchi/gpt-6.1-sol`). */
  magpieObservations?: readonly RoutingObservation[];
  isPenalized?: (candidate: EngineCandidate) => boolean;
  /** Soft score penalty while a previously penalized pair is being reclaimed. */
  recoveryPenalty?: (candidate: EngineCandidate) => number;
  /** Exact eligible Agent2API account IDs from a fresh routing-queue sweep. */
  observationAccountIds?: (candidate: EngineCandidate) => ReadonlySet<string> | undefined;
  /** Current in-flight request count for the candidate's engine/model. */
  activeLoad?: (candidate: EngineCandidate) => number;
  /** Smoothed gateway-ledger success share, used when passive engine outcomes are insufficient. */
  reliability?: (candidate: EngineCandidate) => number;
  /** Gateway-ledger failures exceeded its minimum sample and success-rate floor. */
  isUnreliable?: (candidate: EngineCandidate) => boolean;
  isContextCapped?: (candidate: EngineCandidate) => boolean;
  /** Estimated size of this request's prompt, see `estimatePromptTokens`. */
  promptTokens?: number;
  /** Largest prompt (input + cache read tokens) the pair answered with 2xx recently. */
  provenPromptTokens?: (candidate: EngineCandidate) => number | null;
  pinned?: EngineCandidate | null;
  tier?: SmartRouteTier;
  now?: number;
}): EngineCandidate[] {
  if (!canSmartRoute(input.endpoint, input.body)) return [];
  const now = input.now ?? Date.now();
  const tools = Array.isArray(input.body?.tools) && input.body.tools.length > 0;
  const successes = new Set(input.recentSuccesses.map((entry) => JSON.stringify([entry.engine, entry.model])));
  const available = new Set<string>();
  const expiring = new Set<string>();
  const snapshot = input.recommendations;
  if (snapshot && snapshot.generatedAt <= now && now - snapshot.generatedAt < 60_000) {
    for (const item of snapshot.items) {
      if (!(item.availableAccounts > 0)) continue;
      if (item.mode === "expiry" && (!item.soonestExpiry || item.soonestExpiry <= now)) continue;
      available.add(modelKey(item.model));
      if (item.mode === "expiry") expiring.add(modelKey(item.model));
    }
  }
  const pinned = input.pinned ?? null;
  const pinnedRelease = pinned ? modelKey(modelReleaseKey(pinned.model)) : null;
  // 0 = exact pair, 1 = same release on another engine/relay, 2 = unrelated.
  const continuity = (candidate: EngineCandidate): number =>
    !pinned ? 2
      : candidate.engine === pinned.engine && candidate.model === pinned.model ? 0
        : modelKey(modelReleaseKey(candidate.model)) === pinnedRelease ? 1 : 2;
  const seen = new Set<string>();
  const eligible = input.catalog.flatMap((candidate) => {
    const identity = JSON.stringify([candidate.engine, candidate.model]);
    const rank = modelCapabilityRank(candidate.model);
    if (seen.has(identity) || rank === null || !isTextModel(candidate, tools) || input.isPenalized?.(candidate)) return [];
    seen.add(identity);
    const recommended = candidate.engine === "agent2api" && available.has(modelKey(candidate.model));
    const lastRoutedAt = input.lastRoutedAt?.get(identity);
    const stale = lastRoutedAt !== undefined && now - lastRoutedAt >= SMART_ROUTE_COVERAGE_INTERVAL_MS;
    const recoveryPenalty = input.recoveryPenalty?.(candidate) ?? 0;
    if (!recommended && !successes.has(identity) && !stale && recoveryPenalty <= 0) return [];
    const sourceRows = candidate.engine === "agent2api" ? input.observations : input.magpieObservations;
    // Agent2API speed/cache metrics are trusted only when a fresh queue sweep
    // proves which accounts are currently eligible for this exact model.
    // Missing scope is unknown evidence, not permission to aggregate all accounts.
    const accountIds = candidate.engine === "agent2api" ? input.observationAccountIds?.(candidate) : undefined;
    const rows = candidate.engine === "agent2api"
      ? accountIds ? sourceRows?.filter((row) => accountIds.has(row.accountId)) : []
      : sourceRows;
    const cache = observedPromptCache(candidate.model, rows, now);
    const observedOutcome = observedModelReliability(candidate.model, rows, now);
    const gatewayUnreliable = Boolean(input.isUnreliable?.(candidate));
    const gatewayReliability = input.reliability?.(candidate) ?? (gatewayUnreliable ? 0 : 0.8);
    return [{
      identity,
      candidate,
      rank,
      continuity: continuity(candidate),
      unreliable: Number(gatewayUnreliable || observedOutcome.unreliable),
      reliability: observedOutcome.reliability === null
        ? gatewayReliability
        : Math.min(gatewayReliability, observedOutcome.reliability),
      capped: Number(input.isContextCapped?.(candidate) ?? false),
      unfit: contextUnproven(candidate, input.promptTokens, input.provenPromptTokens),
      uncached: Number(cache === false),
      cache,
      expiring: candidate.engine === "agent2api" && expiring.has(modelKey(candidate.model)),
      stale,
      lastRoutedAt: lastRoutedAt ?? 0,
      balance: daysIdleScore(lastRoutedAt, now),
      activeLoad: input.activeLoad?.(candidate) ?? null,
      success: successes.has(identity),
      recoveryPenalty,
      speed: observedModelSpeed(candidate.model, rows, now),
    }];
  });
  const throughput = eligible.map((entry) => entry.speed.tokensPerSecond);
  const firstResponse = eligible.map((entry) => entry.speed.avgFirstResponseMs);
  const activeLoads = eligible.map((entry) => entry.activeLoad);
  const scored = eligible.map((entry) => {
    const speedSignals = [
      entry.speed.tokensPerSecond === null ? null : dynamicPercentile(entry.speed.tokensPerSecond, throughput, true),
      entry.speed.avgFirstResponseMs === null ? null : dynamicPercentile(entry.speed.avgFirstResponseMs, firstResponse, false),
    ].filter((value): value is number => value !== null);
    const speed = speedSignals.length ? speedSignals.reduce((sum, value) => sum + value, 0) / speedSignals.length : 0.5;
    const capability = 1 - (entry.rank - 1) / Math.max(1, MODEL_CAPABILITY_LIMIT - 1);
    const activeLoadScore = entry.activeLoad === null ? 0.5 : dynamicPercentile(entry.activeLoad, activeLoads, false);
    const score = smartRouteRewardScore(input.tier ?? "fast", {
      speed,
      capability,
      reliability: unitScore(entry.reliability),
      context: Number(!entry.capped && !entry.unfit),
      cache: entry.cache === null ? 0.5 : Number(entry.cache),
      balance: (entry.balance + activeLoadScore) / 2,
      success: Number(entry.success),
      recoveryPenalty: entry.recoveryPenalty,
    });
    return { ...entry, score };
  });
  return scored.sort((left, right) =>
    Number(right.expiring) - Number(left.expiring) ||
    Number(right.stale) - Number(left.stale) ||
    (left.stale && right.stale ? left.lastRoutedAt - right.lastRoutedAt : 0) ||
    left.continuity - right.continuity ||
    left.unreliable - right.unreliable ||
    left.capped - right.capped ||
    left.unfit - right.unfit ||
    left.uncached - right.uncached ||
    right.score - left.score ||
    (input.tier === "strong"
      ? left.rank - right.rank || compareModelSpeed(left.speed, right.speed)
      : compareModelSpeed(left.speed, right.speed) || left.rank - right.rank),
  ).map(({ candidate }) => candidate);
}
