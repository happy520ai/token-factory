import type { AccountRecord, EngineId, UsageDailyRecord } from "@coding-hub/core";

export interface EngineHealth {
  ok: boolean;
  version?: string;
  detail?: string;
}

export interface EngineModel {
  id: string;
  name?: string;
  ownedBy?: string;
  /** Upstream declares a selectable reasoning effort (thinking level). */
  supportsReasoning?: boolean;
  /**
   * Reasoning levels the client may pick from, normalised to one list across
   * engines (`low` / `medium` / `high` / `xhigh` / `max`, …). Magpie advertises
   * `reasoning_levels`, Agent2API `reasoning_efforts`; both mean the same thing.
   */
  reasoningLevels?: string[];
  /** Provenance of `reasoningLevels` (modelsdev / plugin catalog / …). */
  reasoningSource?: string;
  /**
   * What the model is *for*, normalised to one vocabulary across engines.
   *
   * Agent2API declares `kind` explicitly; Magpie does not, so it is derived from
   * `modalities.output` (image / video / audio, else chat). Without this a client
   * only sees a flat id list and has to hard-code which names can draw.
   */
  kind?: string;
  /** Modalities the model accepts (`text` / `image` / `video` / `audio` / `pdf`). */
  inputModalities?: string[];
  /**
   * Modalities the model produces. This — not `inputModalities` — is what says
   * whether a call yields a picture or a clip.
   */
  outputModalities?: string[];
  /** Model can be asked to draw from a prompt (`POST /v1/images/generations`). */
  supportsImageGeneration?: boolean;
  /** Model accepts reference images and redraws them (`POST /v1/images/edits`). */
  supportsImageEditing?: boolean;
}

/**
 * Merge modality spellings into one de-duplicated lowercase list.
 *
 * Agent2API sends `input_modalities` / `output_modalities` arrays; Magpie sends
 * `modalities: {input, output}`. Entries are plain strings on both sides.
 * Returns undefined when neither side declared anything, so callers can tell
 * "declared empty" from "not declared".
 */
export function normaliseModalities(...lists: Array<unknown>): string[] | undefined {
  const out = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === "string" && entry.trim()) out.add(entry.trim().toLowerCase());
    }
  }
  return out.size > 0 ? [...out] : undefined;
}

/**
 * Derive a coarse `kind` from output modalities.
 *
 * Used for Magpie, which has no `kind` field. Order matters: a model that emits
 * both text and image (Gemini image models do) is an image model for the
 * purpose of "which endpoint do I call", so media outputs win over `text`.
 */
export function deriveModelKind(outputModalities: string[] | undefined): string {
  const outputs = outputModalities ?? [];
  if (outputs.includes("video")) return "video";
  if (outputs.includes("image")) return "image";
  if (outputs.includes("audio")) return "audio";
  return "chat";
}

/**
 * Merge the level spellings each engine uses into one de-duplicated list.
 * Magpie sends `["low","high"]`; Agent2API sends either strings or
 * `[{effort:"low"}]`. Returns undefined when neither side declared anything.
 */
export function normaliseReasoningLevels(...lists: Array<unknown>): string[] | undefined {
  const levels = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const effort = typeof entry === "string" ? entry : (entry as { effort?: unknown })?.effort;
      if (typeof effort === "string" && effort.trim()) levels.add(effort.trim());
    }
  }
  return levels.size > 0 ? [...levels] : undefined;
}

export interface EngineAccountSummary {
  engineId: string;
  provider: string;
  name: string;
  enabled: boolean;
  payload: Record<string, unknown>;
}

export interface EngineUsageSummary {
  requests: number;
  successes: number;
  tokens: number;
  cacheHitTokens: number;
  daily: UsageDailyRecord[];
  raw?: unknown;
}

/**
 * Reporting window for per-model usage. Both engines accept a day count and
 * map it to their own range parameter (`range=7` / `period=7d`), so the control
 * plane can offer one selector for both sides.
 */
export interface UsageWindow {
  /** Days to look back, counting today. 1 means "today only". */
  days: number;
}

/**
 * Token accounting for one model over a window.
 * The two engines count input differently, so both are normalised to the same
 * vocabulary here:
 * - `inputTokens` is *non-cached* input (Agent2API's `prompt_tokens` minus
 *   `cache_read_tokens`; Magpie's `input` is already exclusive of cache).
 * - `cacheReadTokens` is the part of the prompt served from the cache.
 * - `outputTokens` is generated text (Magpie folds reasoning into it).
 *
 * That makes `totalTokens = input + cache + output` true on both sides and
 * `cacheRate = cache / (input + cache)` comparable across engines.
 */
export interface EngineModelUsage {
  /** Engine-side model id (`workbuddy/glm-5.3` on Magpie, bare id on Agent2API). */
  model: string;
  /** Provider/owner when the engine reports one. */
  provider?: string;
  calls: number;
  errors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Priced cost in USD; only Magpie prices calls. */
  cost?: number;
  /** Calls the engine could not price (they are missing from `cost`). */
  unpricedCalls?: number;
}

export interface EngineModelUsageReport {
  models: EngineModelUsage[];
  /** Engine-level per-day totals; per-model-per-day is not exposed by Magpie. */
  daily: UsageDailyRecord[];
  /** Set when the numbers came from a lower-detail source (degraded). */
  note?: string;
}

export interface EngineQuotaWindow {
  name: string;
  used?: number;
  remaining?: number;
  display?: string;
  unlimited?: boolean;
  unit?: string;
  balance?: number;
  resetsAt?: number | null;
}

export interface EngineQuota {
  engineId: string;
  provider: string;
  name: string;
  kind: string;
  plan?: string;
  user?: string;
  balance?: string;
  error?: string;
  windows: EngineQuotaWindow[];
  /** Row-level conclusion time from the engine snapshot (0/undefined = never queried). */
  updatedAt?: number | null;
}

/**
 * One account's quota reading before/after a manual refresh. `before`/`after`
 * are display strings built by the adapter; `changed` compares the underlying
 * windows, not the text, so formatting changes don't look like real deltas.
 */
export interface UsageChangeItem {
  engineId: string;
  name: string;
  provider: string;
  before: string;
  after: string;
  changed: boolean;
  error?: string;
}

export interface Agent2ApiProviderOption {
  id: string;
  label: string;
  count: number;
  category?: string;
  source?: string;
}

/**
 * Agent2API model mapping (alias). An alias is an external model name that the
 * engine rewrites to `target` before forwarding, so clients keep working after
 * an upstream renames a model. `dangling` means the target no longer exists.
 */
export interface Agent2ApiModelMapping {
  alias: string;
  target: string;
  provider: string;
  enabled: boolean;
  carried?: boolean;
  dangling?: boolean;
  isDefault?: boolean;
  reasoning?: string | null;
}

export interface Agent2ApiPluginProvider {
  id: string;
  label: string;
  enabled: boolean;
  loaded: boolean;
  capabilities?: Record<string, boolean>;
  notes?: string;
}

export interface Agent2ApiPlugin {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  signed?: boolean;
  providers?: Agent2ApiPluginProvider[];
  error?: string;
  [key: string]: unknown;
}

export interface Agent2ApiPluginReleasePlatform {
  target: string;
  url?: string;
  size?: number;
  current?: boolean;
  requireSigned?: boolean;
}

export interface Agent2ApiPluginRelease {
  id: string;
  name: string;
  official?: boolean;
  version: string;
  page?: string;
  notes?: string;
  prerelease?: boolean;
  platforms?: Agent2ApiPluginReleasePlatform[];
  error?: string;
  reason?: string;
}

export interface Agent2ApiPluginOperation {
  id: string;
  action: string;
  stage: string;
  active: boolean;
  done: boolean;
  received?: number;
  total?: number;
  percent?: number;
  version?: string;
  error?: string;
  result?: unknown;
}

export interface EngineAdapter {
  readonly id: EngineId;
  readonly label: string;
  readonly gatewayBase: string;
  readonly webBase?: string;
  health(): Promise<EngineHealth>;
  models(): Promise<EngineModel[]>;
  accounts(): Promise<EngineAccountSummary[]>;
  usage(): Promise<EngineUsageSummary | null>;
  /** Per-model token accounting for one window; see `EngineModelUsage`. */
  modelUsage(window: UsageWindow): Promise<EngineModelUsageReport | null>;
  quotas(): Promise<EngineQuota[]>;
}

export async function fetchJson<T>(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 10_000,
): Promise<T> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return (await response.json()) as T;
}

export function normalizeAccounts(engine: EngineId, items: EngineAccountSummary[]): Array<Omit<AccountRecord, "engine" | "updatedAt">> {
  return items.map((item) => ({
    engineId: item.engineId,
    provider: item.provider,
    name: item.name,
    enabled: item.enabled,
    payload: item.payload,
  }));
}

export function num(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Reset timestamps arrive as ISO strings, seconds or milliseconds. */
export function toEpoch(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}
