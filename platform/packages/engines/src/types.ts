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
  /** Model can return client-side function tool calls through the gateway. */
  supportsToolCall?: boolean;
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
  /** What the model consumes / emits: `text` / `image` / `audio` / `video`. */
  kind?: string;
  inputModalities?: string[];
  outputModalities?: string[];
  supportsImageGeneration?: boolean;
  supportsImageEditing?: boolean;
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

/**
 * Normalise a modality list to a de-duplicated string array.
 * Engines send `["text","image"]`, some send `[{type:"image"}]`, and many omit
 * the field entirely — undefined means "the engine never declared it", which is
 * not the same as "text only".
 */
export function normaliseModalities(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const modalities = new Set<string>();
  for (const entry of input) {
    const value =
      typeof entry === "string"
        ? entry
        : (entry as { type?: unknown; modality?: unknown })?.type ??
          (entry as { modality?: unknown })?.modality;
    if (typeof value === "string" && value.trim()) modalities.add(value.trim().toLowerCase());
  }
  return modalities.size > 0 ? [...modalities] : undefined;
}

/** Window a usage report covers; `days` is rounded by the adapters. */
export interface UsageWindow {
  days: number;
}

/** Per-model token totals, split so that input + cache + output = total. */
export interface EngineModelUsage {
  model: string;
  calls: number;
  errors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/**
 * Model-level usage across a window. `note` explains a degraded report (the
 * adapter could not read the engine's request log, so only totals survived).
 */
export interface EngineModelUsageReport {
  models: EngineModelUsage[];
  daily: Array<{
    date: string;
    /** 引擎标识；控制面 UsageDailyRecord 用 EngineId，两个实现分别填 magpie / agent2api */
    engine: "magpie" | "agent2api";
    requests: number;
    successes: number;
    tokens: number;
    cacheHitTokens: number;
  }>;
  note?: string;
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
