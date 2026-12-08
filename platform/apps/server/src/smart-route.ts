import { modelKey, type EngineCandidate } from "./engine-catalog.js";
import { canSmartRoute, isTextModel, type SmartRouteTier } from "./model-fallback.js";
import { compareModelSpeed, contextUnproven, modelCapabilityRank, modelReleaseKey, observedModelSpeed, observedPromptCache } from "./model-performance.js";
import type { RecommendationsSnapshot } from "./recommendations.js";
import type { RoutingObservation } from "./routing-observations.js";

/** `auto` picks `fast` or `strong` per request from the request itself. */
export type SmartRouteAlias = SmartRouteTier | "auto";

/** Client-facing aliases. `smart-route` keeps its original speed-first meaning. */
export const SMART_ROUTE_ALIASES: Readonly<Record<string, SmartRouteAlias>> = {
  "smart-route": "fast",
  "smart-route-fast": "fast",
  "smart-route-strong": "strong",
  "smart-route-auto": "auto",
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
 * Thresholds for `smart-route-auto`. Most of the gain from routing comes from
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
  /** The first request signal that decided the tier (`alias` for fixed aliases). */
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
 * Decide the tier for one request. Fixed aliases keep their tier; `auto`
 * takes the first matching signal, explicit client hints first:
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
 *
 * Ordering, first key wins:
 * 1. fresh, available expiring-credit models;
 * 2. models not routed within three days (stale or never routed);
 * 3. the model this conversation already used (`pinned`), while it is still
 *    eligible — an agent loop must not change model between turns: the cache
 *    prefix, tool-call habits and any signed thinking all belong to it;
 * 4. pairs whose recent final outcomes fall below the success floor go last;
 * 5. pairs known to cut long histories (turn caps) go last;
 * 6. for prompts of at least `CONTEXT_FIT_MIN_TOKENS`, pairs with no recorded
 *    success at this size go last;
 * 7. pairs measured not to reuse a prompt cache on long prompts go last — an
 *    agent loop resends its whole growing history every turn;
 * 8. the tier: `fast` = speed → capability, `strong` = capability → speed.
 * Speed and cache evidence never cross engines: Agent2API rows only describe
 * Agent2API pairs, Magpie rows only Magpie pairs.
 * Demotion never removes a candidate: a weak pair still beats a 503. Expiring
 * models still must pass the hard capability, evidence, and circuit-breaker gates.
 */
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
  return input.catalog.flatMap((candidate) => {
    const identity = JSON.stringify([candidate.engine, candidate.model]);
    const rank = modelCapabilityRank(candidate.model);
    if (seen.has(identity) || rank === null || !isTextModel(candidate, tools) || input.isPenalized?.(candidate)) return [];
    seen.add(identity);
    const recommended = candidate.engine === "agent2api" && available.has(modelKey(candidate.model));
    const stale = input.lastRoutedAt !== undefined &&
      input.lastRoutedAt.has(identity) &&
      now - input.lastRoutedAt.get(identity)! >= SMART_ROUTE_COVERAGE_INTERVAL_MS;
    if (!recommended && !successes.has(identity) && !stale) return [];
    const rows = candidate.engine === "agent2api" ? input.observations : input.magpieObservations;
    return [{
      candidate,
      rank,
      continuity: continuity(candidate),
      unreliable: Number(input.isUnreliable?.(candidate) ?? false),
      capped: Number(input.isContextCapped?.(candidate) ?? false),
      unfit: contextUnproven(candidate, input.promptTokens, input.provenPromptTokens),
      uncached: Number(observedPromptCache(candidate.model, rows, now) === false),
      expiring: candidate.engine === "agent2api" && expiring.has(modelKey(candidate.model)),
      stale,
      lastRoutedAt: input.lastRoutedAt?.get(identity) ?? 0,
      speed: observedModelSpeed(candidate.model, rows, now),
    }];
  }).sort((left, right) =>
    Number(right.expiring) - Number(left.expiring) ||
    Number(right.stale) - Number(left.stale) ||
    (left.stale && right.stale ? right.lastRoutedAt - left.lastRoutedAt : 0) ||
    left.continuity - right.continuity ||
    left.unreliable - right.unreliable ||
    left.capped - right.capped ||
    left.unfit - right.unfit ||
    left.uncached - right.uncached ||
    (input.tier === "strong"
      ? left.rank - right.rank || compareModelSpeed(left.speed, right.speed)
      : compareModelSpeed(left.speed, right.speed) || left.rank - right.rank) ||
    Number(right.expiring) - Number(left.expiring),
  ).map(({ candidate }) => candidate);
}
