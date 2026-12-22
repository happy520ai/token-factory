import { catalogName, modelKey, type EngineCandidate } from "./engine-catalog.js";
import type { RecommendationsSnapshot } from "./recommendations.js";
import { compareModelSpeed, contextUnproven, modelCapabilityRank, modelReleaseKey, observedModelSpeed, observedPromptCache, type ModelSpeed } from "./model-performance.js";
import type { RoutingObservation } from "./routing-observations.js";

export const MODEL_FALLBACK_LIMIT = 2;
export const MODEL_FALLBACK_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface ModelFallbackCandidate extends EngineCandidate {
  /**
   * `same-release`: the very same release on another relay or engine, tried
   * before any other model. The other two pick a different release.
   */
  reason: "same-release" | "recent-success" | "expiring-credits" | "provider-suggested";
}

/** Same-release relays need a success in this window; a week covers relays used only occasionally. */
export const SAME_RELEASE_EVIDENCE_MS = 7 * 24 * 60 * 60 * 1000;
export const SAME_RELEASE_LIMIT = 3;

/** Parse a named replacement only when the refusal pauses the requested model. */
export function parseProviderSuggestedModel(message: string, requestedModel: string): string | null {
  const paused = /([a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)?)\s*(?:is\s+paused\b|暂停(?:供应|服务)?)/i.exec(message);
  if (!paused || modelKey(modelReleaseKey(paused[1]!)) !== modelKey(modelReleaseKey(catalogName("agent2api", requestedModel)))) return null;
  const suggestion = /(?:切换到|切换为|switch\s+to)\s*[`"']?([a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*(?:\/[a-z0-9][a-z0-9_.-]*)?)/i.exec(message);
  return suggestion?.[1] ?? null;
}

/**
 * A provider may explicitly tell the client that a model is paused and name a
 * replacement. This path is deliberately separate from the capability-ranked
 * fallback list: provider-suggested replacements are authoritative only when
 * the requested pair and the replacement are published by the same engine.
 */
export function providerSuggestedFallback(
  original: EngineCandidate,
  suggestedModel: string,
  catalog: readonly EngineCandidate[],
  isPenalized?: (candidate: EngineCandidate) => boolean,
): ModelFallbackCandidate | null {
  const requestedProvider = providerPrefix(original);
  const suggested = suggestedModel.trim();
  if (!suggested || !requestedProvider) return null;
  const candidate = catalog.find((entry) =>
    entry.engine === original.engine &&
    providerPrefix(entry) === requestedProvider &&
    modelKey(modelReleaseKey(providerModelKey(entry, requestedProvider))) === modelKey(modelReleaseKey(suggested)) &&
    modelKey(catalogName(entry.engine, entry.model)) !== modelKey(catalogName(original.engine, original.model)) &&
    !isPenalized?.(entry),
  );
  return candidate ? { ...candidate, reason: "provider-suggested" } : null;
}

/** Keep provider-specific aliases together (`apifuli-gpt-6-astra`). */
function providerPrefix(candidate: EngineCandidate): string | null {
  if (candidate.engine === "magpie") {
    const parts = candidate.model.split("/");
    return parts.length > 1 ? parts.slice(0, -1).join("/").toLowerCase() : null;
  }
  const name = catalogName(candidate.engine, candidate.model).trim().toLowerCase();
  const family = /(?:^|[-/])(gpt|chatgpt|claude|gemini|qwen|deepseek|glm|kimi|minimax|longcat)(?:[-_.\d]|$)/i.exec(name);
  if (!family || family.index === undefined) return null;
  const familyStart = family.index + (family[0]![0] === "-" || family[0]![0] === "/" ? 1 : 0);
  return familyStart > 0 ? name.slice(0, familyStart - 1) : null;
}

function providerModelKey(candidate: EngineCandidate, provider: string): string {
  const name = catalogName(candidate.engine, candidate.model).trim();
  if (candidate.engine === "agent2api") {
    for (const separator of ["-", "/"]) {
      const prefix = `${provider}${separator}`;
      if (name.toLowerCase().startsWith(prefix)) return modelKey(name.slice(prefix.length));
    }
  }
  return modelKey(name);
}

/** Cross-model replay is only defined for text chat and the native Responses API. */
export function canFallbackModel(endpoint: string, body: Record<string, unknown> | null): boolean {
  if (!body || !["/v1/chat/completions", "/v1/responses"].includes(endpoint)) return false;
  if (body.previous_response_id || body.conversation || body.prompt || body.background) return false;
  const input = endpoint === "/v1/chat/completions" ? body.messages : body.input;
  if (!(typeof input === "string" ? input.length > 0 : Array.isArray(input) && input.length > 0)) return false;
  if (endpoint === "/v1/chat/completions" && !Array.isArray(input)) return false;
  if (body.n !== undefined && body.n !== 1) return false;
  if (body.response_format && (body.response_format as { type?: unknown }).type !== "text") return false;
  if (body.modalities !== undefined && JSON.stringify(body.modalities) !== '["text"]') return false;
  if (body.audio || body.prediction || body.logprobs || body.top_logprobs) return false;
  const format = (body.text as { format?: { type?: unknown } } | undefined)?.format;
  if (format && format.type !== "text") return false;
  const inspect = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.every(inspect);
    if (!value || typeof value !== "object") return true;
    const part = value as Record<string, unknown>;
    if (typeof part.type === "string" && /image|audio|video|file|computer|web_search|code_interpreter/i.test(part.type)) return false;
    if (["image_url", "input_audio", "file_id", "file_data", "video_url"].some((key) => key in part)) return false;
    return Object.values(part).every(inspect);
  };
  if (!inspect(body.messages ?? body.input)) return false;
  if (Array.isArray(body.tools) && body.tools.some((tool) => !tool || (tool as { type?: unknown }).type !== "function")) return false;
  return !body.functions && !body.function_call;
}

/**
 * `fast` orders measured speed before capability (the original smart-route
 * behaviour); `strong` orders capability first for work where a wrong answer
 * costs more than a slow one, such as coding subagents.
 */
export type SmartRouteTier = "fast" | "strong";

const ANTHROPIC_ENDPOINTS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);

function isTextBlock(value: unknown): boolean {
  const block = value as { type?: unknown; text?: unknown } | null;
  return Boolean(block) && typeof block === "object" && block!.type === "text" && typeof block!.text === "string";
}

/**
 * Anthropic Messages bodies whose meaning survives a model swap: text,
 * thinking and client-side tool turns only. Images, documents, server tools
 * (web search, code execution, computer use) and structured output all bind
 * the request to capabilities another text model may not have.
 */
function isPortableAnthropicBody(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
  const outputConfig = body.output_config as { format?: unknown } | undefined;
  if (body.output_format || outputConfig?.format || body.container || body.mcp_servers || body.thread) return false;
  const system = body.system;
  if (system !== undefined && typeof system !== "string" && !(Array.isArray(system) && system.every(isTextBlock))) return false;
  const portable = (value: unknown): boolean => {
    const block = value as Record<string, unknown> | null;
    if (!block || typeof block !== "object") return false;
    switch (block.type) {
      case "text":
        return typeof block.text === "string";
      case "thinking":
      case "redacted_thinking":
      case "tool_use":
        return true;
      case "tool_result":
        return block.content === undefined || typeof block.content === "string" ||
          (Array.isArray(block.content) && block.content.every(isTextBlock));
      default:
        return false;
    }
  };
  for (const value of body.messages) {
    const message = value as { role?: unknown; content?: unknown } | null;
    if (!message || typeof message !== "object" || (message.role !== "user" && message.role !== "assistant")) return false;
    if (typeof message.content === "string") continue;
    if (!Array.isArray(message.content) || !message.content.every(portable)) return false;
  }
  if (body.tools === undefined) return true;
  return Array.isArray(body.tools) && body.tools.every((value) => {
    const tool = value as { type?: unknown; name?: unknown } | null;
    return Boolean(tool) && typeof tool === "object" &&
      (tool!.type === undefined || tool!.type === "custom") && typeof tool!.name === "string";
  });
}

/**
 * Whether smart-route may choose the model for this request. The client opted
 * into a gateway-chosen model, so Anthropic Messages (Claude Code subagents)
 * qualify too. Plain bare-name fallback keeps `canFallbackModel`: a client
 * that named a Claude model must not be moved off it on the Messages API.
 */
export function canSmartRoute(endpoint: string, body: Record<string, unknown> | null): boolean {
  if (canFallbackModel(endpoint, body)) return true;
  return Boolean(body) && ANTHROPIC_ENDPOINTS.has(endpoint) && isPortableAnthropicBody(body!);
}

/** Keep unknown/specialist models out: a catalog entry alone proves no chat capability. */
export function isTextModel(candidate: EngineCandidate, tools: boolean): boolean {
  const name = catalogName(candidate.engine, candidate.model).toLowerCase();
  if (/embed|rerank|image|vision|audio|speech|tts|whisper|dall|flux|sora|video|transcri|realtime|moderation/.test(name)) return false;
  const family = /(?:^|[-_/.])(gpt|chatgpt|claude|gemini|qwen|deepseek|glm|kimi|minimax|longcat)(?:[-_.\d]|$)/.test(name);
  return !tools || (family && !/deepseek[-_]?r1|qwen.*(?:qwq|reason)|(?:^|[-_/])o1(?:[-_/]|$)/.test(name));
}

export function selectModelFallbacks(input: {
  requestedModel: string;
  endpoint: string;
  body: Record<string, unknown> | null;
  catalog: EngineCandidate[];
  recentSuccesses: EngineCandidate[];
  recommendations?: RecommendationsSnapshot | null;
  /** Passive Agent2API-only generation speeds; never borrowed by another engine. */
  observations?: readonly RoutingObservation[];
  /** Passive Magpie rows, keyed by Magpie model id; only describe Magpie pairs. */
  magpieObservations?: readonly RoutingObservation[];
  /**
   * Engine/model pairs the caller currently considers unhealthy (the gateway's
   * circuit breaker). Applied to the catalog *before* evidence matching,
   * cross-engine de-duplication and truncation: a penalized pair must never
   * occupy one of the two slots, otherwise two dead candidates can crowd out a
   * healthy third model and the list comes back empty. It also must not shadow
   * the same model's healthy instance on the other engine.
   */
  isPenalized?: (candidate: EngineCandidate) => boolean;
  /** Recent final outcomes fall below the success floor: kept, but tried last. */
  isUnreliable?: (candidate: EngineCandidate) => boolean;
  /** Estimated prompt size; long prompts prefer pairs already proven at this size. */
  promptTokens?: number;
  /** Largest prompt (input + cache read tokens) the pair answered with 2xx recently. */
  provenPromptTokens?: (candidate: EngineCandidate) => number | null;
  /** The request came through smart-route, which also accepts Anthropic Messages. */
  smartRoute?: boolean;
  tier?: SmartRouteTier;
  now?: number;
}): ModelFallbackCandidate[] {
  if (!(input.smartRoute ? canSmartRoute : canFallbackModel)(input.endpoint, input.body)) return [];
  const now = input.now ?? Date.now();
  const original = modelKey(modelReleaseKey(input.requestedModel));
  const tools = Array.isArray(input.body?.tools) && input.body.tools.length > 0;
  const supported = input.catalog.filter((candidate) =>
    modelKey(modelReleaseKey(candidate.model)) !== original &&
    modelCapabilityRank(candidate.model) !== null &&
    isTextModel(candidate, tools) &&
    !input.isPenalized?.(candidate),
  );
  const result: Array<ModelFallbackCandidate & { speed: ModelSpeed; uncached: number; unfit: number }> = [];
  const add = (candidate: EngineCandidate, reason: ModelFallbackCandidate["reason"]): void => {
    if (result.some((entry) => entry.engine === candidate.engine && entry.model === candidate.model)) return;
    const rows = candidate.engine === "agent2api" ? input.observations : input.magpieObservations;
    const speed = observedModelSpeed(candidate.model, rows, now);
    const uncached = Number(observedPromptCache(candidate.model, rows, now) === false);
    const unfit = contextUnproven(candidate, input.promptTokens, input.provenPromptTokens);
    result.push({ ...candidate, reason, speed, uncached, unfit });
  };
  const recommendation = input.recommendations;
  if (recommendation && recommendation.generatedAt <= now && now - recommendation.generatedAt < 60_000) {
    for (const item of recommendation.items) {
      if (item.mode !== "expiry" || item.availableAccounts <= 0 || !item.soonestExpiry || item.soonestExpiry <= now) continue;
      const candidate = supported.find((entry) => entry.engine === "agent2api" && modelKey(entry.model) === modelKey(item.model));
      if (candidate) add(candidate, "expiring-credits");
    }
  }
  for (const success of input.recentSuccesses) {
    const candidate = supported.find((entry) => entry.engine === success.engine && entry.model === success.model);
    if (candidate) add(candidate, "recent-success");
  }
  const unreliable = (candidate: EngineCandidate): number => Number(input.isUnreliable?.(candidate) ?? false);
  const rank = (candidate: EngineCandidate): number => modelCapabilityRank(candidate.model) ?? Number.MAX_SAFE_INTEGER;
  // Stable sort: equal keys keep the expiring-credits-before-recent-success order.
  result.sort((left, right) =>
    unreliable(left) - unreliable(right) ||
    left.unfit - right.unfit ||
    left.uncached - right.uncached ||
    (input.tier === "strong"
      ? rank(left) - rank(right) || compareModelSpeed(left.speed, right.speed)
      : compareModelSpeed(left.speed, right.speed)),
  );
  const seen = new Set<string>();
  return result.filter((candidate) => {
    const key = modelKey(modelReleaseKey(candidate.model));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MODEL_FALLBACK_LIMIT).map(({ speed: _speed, uncached: _uncached, unfit: _unfit, ...candidate }) => candidate);
}

/**
 * The same release on other relays or engines, tried before any other model:
 * `pool/casa-gpt-6.2-astra` failing moves to `pool/gpt-6.2-astra` or
 * `magpie/apikeyfun/gpt-6.2-astra`, keeping the model the client asked for.
 *
 * Evidence is still required (a 2xx for that exact pair inside the caller's
 * window, newest first): a relay that only exists in a catalog may be dead,
 * and a dead relay costs a full upstream wait. Penalized pairs are skipped;
 * unreliable ones and ones unproven at this prompt size go last.
 */
export function selectSameReleaseFallbacks(input: {
  /** The engine/model pair the request resolved to. */
  original: EngineCandidate;
  endpoint: string;
  body: Record<string, unknown> | null;
  catalog: EngineCandidate[];
  recentSuccesses: EngineCandidate[];
  isPenalized?: (candidate: EngineCandidate) => boolean;
  isUnreliable?: (candidate: EngineCandidate) => boolean;
  promptTokens?: number;
  provenPromptTokens?: (candidate: EngineCandidate) => number | null;
  smartRoute?: boolean;
}): ModelFallbackCandidate[] {
  if (!(input.smartRoute ? canSmartRoute : canFallbackModel)(input.endpoint, input.body)) return [];
  // Same release, same capabilities: unlike a different model, no tool or
  // capability-rank screening is needed, only proof that the relay answers.
  const release = modelKey(modelReleaseKey(catalogName(input.original.engine, input.original.model)));
  const recency = new Map(input.recentSuccesses.map((entry, index) => [JSON.stringify([entry.engine, entry.model]), index]));
  return input.catalog
    .filter((candidate) =>
      !(candidate.engine === input.original.engine && candidate.model === input.original.model) &&
      modelKey(modelReleaseKey(catalogName(candidate.engine, candidate.model))) === release &&
      recency.has(JSON.stringify([candidate.engine, candidate.model])) &&
      !input.isPenalized?.(candidate))
    .map((candidate) => ({
      candidate,
      unreliable: Number(input.isUnreliable?.(candidate) ?? false),
      unfit: contextUnproven(candidate, input.promptTokens, input.provenPromptTokens),
      recency: recency.get(JSON.stringify([candidate.engine, candidate.model]))!,
    }))
    .sort((left, right) => left.unreliable - right.unreliable || left.unfit - right.unfit || left.recency - right.recency)
    .slice(0, SAME_RELEASE_LIMIT)
    .map(({ candidate }) => ({ engine: candidate.engine, model: candidate.model, reason: "same-release" as const }));
}
