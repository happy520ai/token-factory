import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { authenticateGateway } from "./auth.js";
import { catalogName, modelKey, shouldFailover, isSessionTurnLimit, isTurnLimitMessage, type EngineCandidate } from "./engine-catalog.js";
import { canFallbackModel, canSmartRoute, parseProviderSuggestedModel, providerSuggestedFallback, type ModelFallbackCandidate } from "./model-fallback.js";
import { estimatePromptTokens, profileSmartRouteRequest, smartRouteTier } from "./smart-route.js";
import { isPermanentUpstreamError } from "./reliable-responses.js";
import type { PlatformService } from "./service.js";
import { beginLiveGatewayRequest } from "./workboard-live.js";
import { mergeGatewayUsage, usageFromPayload, type GatewayTokenUsage } from "./gateway-usage.js";
import { balanceGatewayCandidates, beginGatewayLoad } from "./gateway-load.js";
import { SseFrameBuffer, streamFailureFrame, type StreamFailureCode } from "./gateway-stream.js";
import { accountModelAccessError, resolveAccountModel } from "./account-models.js";

/** Items a client writes before the model has said anything. */
function isOpeningItem(item: unknown): boolean {
  const role = item !== null && typeof item === "object" ? (item as Record<string, unknown>).role : undefined;
  return role === "system" || role === "developer" || role === "user";
}

/**
 * Identity of a conversation for the engines' session stickiness.
 *
 * Rotation spreads requests over every account, which only keeps its cache
 * advantage if consecutive turns of one conversation land on the same account:
 * the context prefix is identical each turn, so pinning preserves reuse while
 * different conversations still rotate across the fleet. Clients rarely send
 * `x-session-id`, so we derive one from the conversation's opening — every
 * item before the first model output (assistant message, function call,
 * reasoning). That opening is fixed once the first answer exists, so the key
 * is stable across turns.
 *
 * The whole opening is hashed. Agent harnesses start every subagent with the
 * same long boilerplate (system prompt, environment, project rules) and put
 * the actual task last: a first-message-only or byte-capped window gave
 * parallel subagents one key (measured: two 14 KB system prompts with
 * different tasks hashed identically under the old 8 KB cap), pinning them all
 * to one account. `cache_control` markers move to the newest message on every
 * Anthropic turn, so they are not part of the identity.
 */
export function stableSessionKey(items: unknown): string | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const end = items.findIndex((item) => !isOpeningItem(item));
  const head = items.slice(0, end < 0 ? items.length : end);
  if (head.length === 0) return null;
  const text = JSON.stringify(head, (key, value: unknown) => (key === "cache_control" ? undefined : value));
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Session id for a request: the client's own `x-session-id`, else the
 * OpenAI `prompt_cache_key` (Codex sends one per conversation — the same
 * purpose, cache affinity), else the derived opening hash.
 */
export function requestSessionKey(header: unknown, body: Record<string, unknown> | null): string | null {
  if (typeof header === "string" && header.trim()) return header.trim().slice(0, 128);
  const cacheKey = body?.prompt_cache_key;
  if (typeof cacheKey === "string" && cacheKey.trim()) return cacheKey.trim().slice(0, 128);
  if (!body) return null;
  const items = body.messages ?? body.input;
  const opening = Array.isArray(items)
    ? items
    : items === undefined
      ? []
      : [{ role: "user", content: items }];
  const hasProtocolContext = body.system !== undefined || body.instructions !== undefined || body.tools !== undefined;
  if (!hasProtocolContext) return stableSessionKey(opening);
  // Include protocol-level context in the derived identity. Two requests with
  // the same user history but different system/instruction/tool contracts must
  // not share an upstream session or a persisted smart-route model pin.
  return stableSessionKey([
    { role: "system", content: { system: body.system, instructions: body.instructions, tools: body.tools } },
    ...opening,
  ]);
}

/**
 * Session affinity is scoped to a platform instance and expires after an idle
 * hour. The full engine/model pair is kept: ordinary requests only read the
 * engine, smart-route also keeps the model it chose for the conversation.
 *
 * smart-route pins are also written to the control-plane kv (`persist`), so a
 * gateway restart in the middle of a long agent run does not move that
 * conversation to another model. Ordinary affinity stays memory-only: losing
 * it costs one cache rebuild, not a model change.
 */
const ENGINE_SESSION_TTL_MS = 60 * 60_000;
const ENGINE_SESSION_CAPACITY = 2048;
/** A pin is rewritten at most this often while a conversation keeps using it. */
const SESSION_PIN_REFRESH_MS = 5 * 60_000;
const engineSessions = new WeakMap<PlatformService, Map<string, { target: EngineCandidate; expiresAt: number; persistedAt?: number }>>();

/** kv key of a persisted pin; the affinity key itself is hashed, it may hold a client session id. */
export function sessionPinKey(affinityKey: string): string {
  return `gateway:smart-pin:${createHash("sha256").update(affinityKey).digest("hex").slice(0, 32)}`;
}

function sessionTarget(service: PlatformService, key: string, persisted = false): EngineCandidate | null {
  let entries = engineSessions.get(service);
  const entry = entries?.get(key);
  if (entry && entry.expiresAt > Date.now()) return entry.target;
  if (entry) entries?.delete(key);
  if (!persisted) return null;
  const raw = service.store.kvGet(sessionPinKey(key));
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { engine?: unknown; model?: unknown; expiresAt?: unknown };
    const expiresAt = Number(value.expiresAt);
    if ((value.engine !== "magpie" && value.engine !== "agent2api") || typeof value.model !== "string" ||
        !value.model || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
    const target: EngineCandidate = { engine: value.engine, model: value.model };
    if (!entries) {
      entries = new Map();
      engineSessions.set(service, entries);
    }
    while (entries.size >= ENGINE_SESSION_CAPACITY) entries.delete(entries.keys().next().value!);
    entries.set(key, { target, expiresAt, persistedAt: expiresAt - ENGINE_SESSION_TTL_MS });
    return target;
  } catch {
    return null;
  }
}

/** Test seam: drop the in-memory pins of one service (simulates a restart; kv stays). */
export function forgetSessionTargets(service: PlatformService): void {
  engineSessions.delete(service);
}

/** Delete persisted smart-route pins whose idle hour is over; returns how many. */
export function pruneSessionPins(db: { prepare(sql: string): { run(...values: unknown[]): { changes: number | bigint } } }, now = Date.now()): number {
  const result = db.prepare(
    "DELETE FROM kv WHERE key LIKE 'gateway:smart-pin:%' AND CASE " +
    "WHEN json_valid(value) = 0 THEN 1 " +
    "WHEN json_type(value, '$.expiresAt') NOT IN ('integer', 'real') THEN 1 " +
    "ELSE COALESCE(json_extract(value, '$.expiresAt'), 0) <= ? END",
  ).run(now);
  return Number(result.changes);
}

function sessionEngine(service: PlatformService, key: string): EngineCandidate["engine"] | null {
  return sessionTarget(service, key)?.engine ?? null;
}

function rememberSessionTarget(service: PlatformService, key: string, target: EngineCandidate, persist = false): void {
  let entries = engineSessions.get(service);
  if (!entries) {
    entries = new Map();
    engineSessions.set(service, entries);
  }
  const previous = entries.get(key);
  entries.delete(key);
  if (entries.size >= ENGINE_SESSION_CAPACITY) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  const now = Date.now();
  const expiresAt = now + ENGINE_SESSION_TTL_MS;
  const same = previous?.target.engine === target.engine && previous.target.model === target.model;
  let persistedAt = same ? previous?.persistedAt : undefined;
  if (persist && (persistedAt === undefined || now - persistedAt >= SESSION_PIN_REFRESH_MS)) {
    try {
      service.store.kvSet(sessionPinKey(key), JSON.stringify({ engine: target.engine, model: target.model, expiresAt }));
      persistedAt = now;
    } catch (error) {
      service.logger.warn("gateway", `smart-route pin not persisted: ${(error as Error).message.slice(0, 160)}`);
    }
  }
  entries.set(key, { target: { engine: target.engine, model: target.model }, expiresAt, persistedAt });
}

function forgetSessionTarget(service: PlatformService, key: string, removePersisted = false): void {
  engineSessions.get(service)?.delete(key);
  if (!removePersisted) return;
  try {
    service.store.kvDelete(sessionPinKey(key));
  } catch (error) {
    service.logger.warn("gateway", `smart-route pin invalidation failed: ${(error as Error).message.slice(0, 160)}`);
  }
}

interface SmartRouteSelection {
  pinned: EngineCandidate | null;
  candidates: EngineCandidate[];
}

const smartRouteSelectionFlights = new WeakMap<PlatformService, Map<string, Promise<SmartRouteSelection>>>();

/** Build a single-flight key without changing the durable session-affinity key. */
function smartRouteFlightKey(
  affinityKey: string | null,
  endpoint: string,
  profile: { tier: string; reason: string; promptTokens: number } | null,
  body: Record<string, unknown> | null,
): string | null {
  if (!affinityKey) return null;
  // A single affinity may have concurrent fast/strong turns. They share the
  // durable session pin, but must not share the first request's ranking input.
  const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
  return `${affinityKey}\u0000${endpoint}\u0000${profile?.tier ?? "unknown"}\u0000${profile?.reason ?? "unknown"}\u0000${profile?.promptTokens ?? 0}\u0000${Number(hasTools)}`;
}

function selectSmartRouteSingleFlight(
  service: PlatformService,
  affinityKey: string | null,
  select: () => Promise<SmartRouteSelection>,
): Promise<SmartRouteSelection> {
  if (!affinityKey) return select();
  let flights = smartRouteSelectionFlights.get(service);
  if (!flights) {
    flights = new Map();
    smartRouteSelectionFlights.set(service, flights);
  }
  const existing = flights.get(affinityKey);
  if (existing) return existing;
  let flight!: Promise<SmartRouteSelection>;
  flight = Promise.resolve().then(select).finally(() => {
    if (flights?.get(affinityKey) === flight) flights.delete(affinityKey);
  });
  flights.set(affinityKey, flight);
  return flight;
}

/**
 * How many extra accounts one conversation may be moved across before the
 * gateway gives up and lets the refusal through. Each rotation costs a rebuilt
 * prefix cache on the new account, so this walks the pool, it does not scan it.
 * Back to 3 on 2026-11-27: with six rotations a single turn could grind through
 * six slow attempts (30–150 s each) and the client cancelled it at 600 s.
 */
const SESSION_ROTATION_MAX = 3;

/**
 * Wall-clock ceiling for retrying one client request.
 *
 * Each attempt can itself take 30–300 s on a slow upstream, so an unbounded
 * chain turns one turn into a ten-minute wait that the client simply cancels
 * (measured 2026-11-27: two requests cancelled at exactly 600 s). Past this
 * budget the gateway stops retrying and reports the last failure.
 *
 * Raised 150 s → 420 s on 2026-12-22: a single queued attempt on xiaotu
 * (100–280 s before headers/first byte) already blew the old 150 s budget, so
 * `canRetry()` was false before same-release fallbacks could even be enqueued
 * and slow-but-live upstreams ended as an instant 502 wall.
 */
const RETRY_BUDGET_MS = 420_000;
const XINGCHI_STREAM_RETRY_BUDGET_MS = 480_000;
const RETRY_ATTEMPT_LIMIT = 12;

export function retryBudgetExceeded(started: number, now: number = Date.now()): boolean {
  return now - started > RETRY_BUDGET_MS;
}
/** session key + engine + model → rotation index already in use. */
const sessionRotation = new Map<string, number>();
/** Bounds the map when many conversations run long enough to rotate. */
const SESSION_ROTATION_CAPACITY = 512;

/**
 * The rotation index is persisted: the upstream conversation lives on the
 * engine's side, so after a platform restart the base session id would revive
 * the already-exhausted conversation and the first turn would be refused
 * (measured 2026-11-26 morning, right after the 02:52 restart).
 */
const rotationKeyOf = (key: string): string => `gateway:rotation:${key}`;

function rotationIndex(key: string): number {
  const cached = sessionRotation.get(key);
  if (cached !== undefined) return cached;
  const persisted = witnessStore?.kvGet(rotationKeyOf(key));
  const value = persisted ? Number(persisted) : 0;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Test seam: forget the in-memory rotation map (simulates a restart; kv stays). */
export function clearRotationState(): void {
  sessionRotation.clear();
}

function bumpRotation(key: string): number {
  const next = rotationIndex(key) + 1;
  if (sessionRotation.size >= SESSION_ROTATION_CAPACITY && !sessionRotation.has(key)) {
    const oldest = sessionRotation.keys().next().value;
    if (oldest !== undefined) sessionRotation.delete(oldest);
  }
  sessionRotation.set(key, next);
  witnessStore?.kvSet(rotationKeyOf(key), String(next));
  return next;
}

/**
 * How much history a turn-capped conversation keeps on the trim replay.
 *
 * Measured 2026-11-25: 20 user turns pass, 21 is refused, so 19 anchors leaves
 * one turn of headroom for a client that appends its question after we look.
 */
const SESSION_TRIM_TURNS = 19;
/**
 * The other budget the same upstream enforces on the payload: model replies.
 * A body with 100 assistant items is refused as 「模型已回复 100 轮」 (measured
 * 2026-11-25, ~600 ms, fresh session id), so an agentic history — one assistant
 * message per tool-call round — can exceed the cap while its user-turn count
 * stays tiny.
 *
 * Kept well under the hard 100 on purpose: on the session-mapped path the
 * upstream replays the history it is handed, and a 95-reply payload took longer
 * than the origin's 120 s read timeout — a 524 that killed the turn even though
 * the payload was legal (measured 2026-11-26 11:23). 60 replies keeps the
 * replay under the timeout with room for the recap.
 */
const SESSION_ASSISTANT_CAP = 60;
/**
 * Byte ceiling for a trimmed payload. The origin starts answering slower the
 * more history it has to read (≈7 KB/s observed on the fast path), and above
 * the 120 s read timeout the answer is a 524 instead of tokens. 160 KB keeps a
 * normal session well inside that window; the recap carries what falls out.
 */
const SESSION_PAYLOAD_BYTES = 160 * 1024;
/** Size ceilings for the recap that replaces the dropped prefix. */
const SESSION_RECAP_BYTES = 4096;
const SESSION_RECAP_ITEM_BYTES = 160;

/** Flattens chat/content-part or responses content-block shapes into plain text. */
function messageText(item: Record<string, unknown>): string {
  const content = item.content ?? item.text;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const text = (part as Record<string, unknown>).text ?? (part as Record<string, unknown>).content;
        return typeof text === "string" ? text : "";
      }
      return "";
    })
    .join(" ");
}

/**
 * Condenses the turns a trim would otherwise delete.
 *
 * A plain truncation is what made long sessions useless: the opening turns hold
 * the task itself, so dropping everything before the last N anchors keeps the
 * recent noise and loses the assignment. The recap therefore spends most of its
 * budget on the newest dropped turns and a slice of it on the opening ones, and
 * it is written into a non-`user` channel on purpose — the upstream counts user
 * turns only, so the recap buys history back without paying for it.
 */
function buildRecap(dropped: Array<Record<string, unknown>>): string {
  const lines = dropped
    .map((item, index) => {
      const role = typeof item.role === "string" ? item.role : "turn";
      const text = messageText(item).replace(/\s+/g, " ").trim().slice(0, SESSION_RECAP_ITEM_BYTES);
      return text ? `${index + 1}. ${role}: ${text}` : "";
    })
    .filter(Boolean);
  if (lines.length === 0) return "";
  const budget = SESSION_RECAP_BYTES;
  const opening = lines.slice(0, 3);
  let size = opening.reduce((total, line) => total + line.length + 1, 0);
  const recent: string[] = [];
  for (let i = lines.length - 1; i >= opening.length; i--) {
    const line = lines[i];
    if (line === undefined) continue;
    if (size + line.length + 1 > budget) break;
    recent.unshift(line);
    size += line.length + 1;
  }
  const picked = [...opening, ...(lines.length > opening.length ? ["…"] : []), ...recent];
  return `Earlier turns, condensed by the gateway (numbers are original positions, ${dropped.length} dropped):\n${picked.join("\n")}`;
}

/**
 * Keeps the system/developer prefix plus the newest user-anchored turns of a
 * chat (`messages`) or responses (`input`) body, folding what it drops into
 * the recap. Two budgets bound the window: `maxTurns` user anchors, and
 * `assistantCap` assistant items — the upstream counts *model replies* too and
 * refuses at 100, so a tool-heavy stretch can overflow while the user-turn
 * count stays small. The window then gives up oldest anchors until the
 * assistant budget fits. Returns null when there is nothing worth trimming, so
 * the caller can fall back to account rotation instead.
 */
export function trimSessionBody(
  parsed: Record<string, unknown>,
  maxTurns: number,
  assistantCap: number = SESSION_ASSISTANT_CAP,
  byteCap: number = SESSION_PAYLOAD_BYTES,
): Record<string, unknown> | null {
  const field = Array.isArray(parsed.messages) ? "messages" : Array.isArray(parsed.input) ? "input" : null;
  if (!field) return null;
  const items = parsed[field] as Array<Record<string, unknown>>;
  if (!items || items.length === 0) return null;
  const roleOf = (item: Record<string, unknown> | undefined): string =>
    typeof item?.role === "string" ? item.role : "";
  const countRole = (from: number, role: string): number => {
    let count = 0;
    for (let i = from; i < items.length; i++) if (roleOf(items[i]) === role) count++;
    return count;
  };
  const itemBytes = (item: Record<string, unknown> | undefined): number => {
    if (!item) return 0;
    try {
      return JSON.stringify(item).length;
    } catch {
      return 0;
    }
  };
  const sizeFrom = (from: number): number => {
    let total = 0;
    for (let i = from; i < items.length; i++) total += itemBytes(items[i]);
    return total;
  };
  let head = 0;
  while (head < items.length && (roleOf(items[head]) === "system" || roleOf(items[head]) === "developer")) head++;
  const userAnchors: number[] = [];
  for (let i = head; i < items.length; i++) if (roleOf(items[i]) === "user") userAnchors.push(i);
  if (userAnchors.length <= maxTurns && countRole(head, "assistant") <= assistantCap && sizeFrom(head) <= byteCap) {
    return null;
  }

  // Newest-first window that satisfies every budget; oldest anchors are
  // surrendered one at a time, each taking its assistant replies and bytes with it.
  let windowTurns = Math.min(maxTurns, userAnchors.length);
  const anchorAt = (turns: number): number => userAnchors[userAnchors.length - turns] ?? head;
  let start = windowTurns > 0 ? anchorAt(windowTurns) : head;
  while (windowTurns > 1 && (countRole(start, "assistant") > assistantCap || sizeFrom(start) > byteCap)) {
    windowTurns -= 1;
    start = anchorAt(windowTurns);
  }
  // A tool loop inside the newest user turn can put hundreds of replies ahead
  // of the only anchor left, and no anchor-level trim can remove them (measured
  // 2026-11-25: a replayed 19-anchor window still carried 105 replies and was
  // refused again). Fall back to cutting *inside* the turn: keep the newest
  // `assistantCap` replies, snap the cut onto an assistant item so no tool
  // result is orphaned, and let the recap carry everything dropped.
  if (countRole(start, "assistant") > assistantCap) {
    let seen = 0;
    let cut = -1;
    for (let i = items.length - 1; i >= head; i--) {
      if (roleOf(items[i]) !== "assistant") continue;
      seen += 1;
      if (seen > assistantCap) {
        cut = i + 1;
        break;
      }
    }
    const snapped = cut;
    while (cut >= 0 && cut < items.length && roleOf(items[cut]) !== "assistant") cut += 1;
    const target = cut >= 0 && cut < items.length ? cut : snapped;
    if (target > start) start = target;
  }
  // Bytes get the same treatment: one giant tool result inside the newest turn
  // can blow the origin's read timeout on its own (2026-11-26: a legal payload
  // was answered with a 524 after 120 s). Walk back until the tail fits.
  if (sizeFrom(start) > byteCap) {
    let total = 0;
    let cut = items.length;
    for (let i = items.length - 1; i >= head; i--) {
      total += itemBytes(items[i]);
      if (total > byteCap) {
        cut = i + 1;
        break;
      }
      cut = i;
    }
    while (cut < items.length && roleOf(items[cut]) !== "assistant") cut += 1;
    if (cut > start && cut < items.length) start = cut;
  }
  const tail = items.slice(start);
  const recap = buildRecap(items.slice(head, start));
  const prefix = items.slice(0, head);
  if (!recap) return { ...parsed, [field]: [...prefix, ...tail] };
  // Cutting inside a tool loop can drop the turn's only user message, and a
  // chat payload without one is rejected outright. The recap then becomes that
  // user slot instead of a system note: same context, valid shape.
  const tailHasUser = tail.some((item) => roleOf(item) === "user");
  if (field === "messages") {
    const slot = tailHasUser ? { role: "system", content: recap } : { role: "user", content: recap };
    return { ...parsed, messages: [...prefix, slot, ...tail] };
  }
  // Responses has no system item convention worth relying on; `instructions`
  // is its system channel, so the recap rides there and `input` stays clean.
  if (tailHasUser) {
    const instructions =
      typeof parsed.instructions === "string" && parsed.instructions ? `${parsed.instructions}\n\n${recap}` : recap;
    return { ...parsed, instructions, input: [...prefix, ...tail] };
  }
  return { ...parsed, input: [...prefix, { role: "user", content: recap }, ...tail] };
}

/**
 * Homes that refused a turn cap recently, by `engine/model` → expiry.
 *
 * The caps are not a property of the model family: 星驰 enforced 20 user turns
 * in the morning, lifted it after retiring `/v1/chat/completions` the same day
 * (25- and 60-turn bodies answer `response.completed` again), and instead runs
 * a 100-model-turn cap. Trimming on a hardcoded provider list therefore
 * destroyed context on a home that no longer asks for the trim, so the decision
 * is evidence-driven: pay one fast refusal, remember it, and pre-trim only for
 * as long as the evidence stays fresh.
 *
 * The witness outlives the process on purpose. The platform restarts several
 * times a day (watchdog, engine adoption), and an in-memory witness made every
 * restart re-pay a doomed full-payload round trip before trimming kicked back
 * in (measured 2026-11-26 morning, right before a user turn died). The store
 * keeps it, and both a witnessed refusal and every pre-trim extend the window,
 * so a live session never falls back into the doomed round trip.
 */
const turnCapWitness = new Map<string, number>();
const TURN_CAP_WITNESS_TTL_MS = 6 * 60 * 60 * 1000;

/** Minimal kv surface; the platform store also carries everything else. */
interface WitnessStore {
  kvGet(key: string): string | null;
  kvSet(key: string, value: string): void;
}

let witnessStore: WitnessStore | null = null;
const witnessKeyOf = (key: string): string => `gateway:turn-cap-witness:${key}`;

/** Wire the persistent witness to the platform store (idempotent). */
export function bindWitnessStore(store: WitnessStore | null): void {
  witnessStore = store && typeof store.kvGet === "function" && typeof store.kvSet === "function" ? store : null;
}

export function witnessTurnCap(key: string, now = Date.now()): void {
  const until = now + TURN_CAP_WITNESS_TTL_MS;
  turnCapWitness.set(key, until);
  witnessStore?.kvSet(witnessKeyOf(key), String(until));
}

export function turnCapWitnessed(key: string, now = Date.now()): boolean {
  const cached = turnCapWitness.get(key);
  if (cached !== undefined && cached > now) return true;
  const persisted = witnessStore?.kvGet(witnessKeyOf(key));
  if (persisted) {
    const until = Number(persisted);
    if (Number.isFinite(until) && until > now) {
      turnCapWitness.set(key, until);
      return true;
    }
  }
  if (cached !== undefined) turnCapWitness.delete(key);
  return false;
}

/** Test seam: forget every witnessed cap so cases stay independent. */
export function clearTurnCapWitness(): void {
  turnCapWitness.clear();
}

/**
 * Whether this home has *ever* refused a turn cap, regardless of witness age.
 *
 * The six-hour witness decides whether to pre-trim outright. An oversized
 * payload is a second, independent signal: a turn-capped home replays the
 * history it is handed before answering, and above roughly 160 KB that replay
 * can outlast the client's patience without ever producing a refusal. Measured
 * 2026-11-27: a 900 KB ZCode body on 星驰 sat silent for 10–12 minutes and died
 * as 499 six turns in a row, while the same token with a 126-byte probe answered
 * in 4 s. The age of the last refusal does not make that body cheaper, so the
 * trim gate accepts a historical witness when the payload is oversized. Homes
 * that never refused (large-context engines) are untouched: no record, no trim.
 */
export function turnCapEverSeen(key: string): boolean {
  if (turnCapWitness.has(key)) return true;
  return Boolean(witnessStore?.kvGet(witnessKeyOf(key)));
}

/**
 * Buffering is only switched on while a home is actually misbehaving.
 *
 * Buffering buys retries but hides the answer until it is complete, and on a
 * slow upstream that reads as "no output at all" (2026-11-27: a 150 s answer sat
 * silent under full buffering). So the gateway streams live by default and only
 * buffers for five minutes after the last observed stream failure — the next
 * request after a failure is the reliable one, and ordinary turns keep their
 * tokens.
 */
const streamUnstable = new Map<string, number>();
const STREAM_UNSTABLE_TTL_MS = 5 * 60 * 1000;
const unstableKeyOf = (key: string): string => `gateway:stream-unstable:${key}`;

export function markStreamUnstable(key: string, now = Date.now()): void {
  const until = now + STREAM_UNSTABLE_TTL_MS;
  streamUnstable.set(key, until);
  witnessStore?.kvSet(unstableKeyOf(key), String(until));
}

export function streamUnstableNow(key: string, now = Date.now()): boolean {
  const cached = streamUnstable.get(key);
  if (cached !== undefined && cached > now) return true;
  const persisted = witnessStore?.kvGet(unstableKeyOf(key));
  if (persisted) {
    const until = Number(persisted);
    if (Number.isFinite(until) && until > now) {
      streamUnstable.set(key, until);
      return true;
    }
  }
  if (cached !== undefined) streamUnstable.delete(key);
  return false;
}

/** Test seam: pretend the home recovered. */
export function clearStreamUnstable(): void {
  streamUnstable.clear();
}

function countUserTurns(parsed: Record<string, unknown>): number {
  const items = (
    Array.isArray(parsed.messages) ? parsed.messages : Array.isArray(parsed.input) ? parsed.input : []
  ) as Array<Record<string, unknown>>;
  return items.filter((item) => item?.role === "user").length;
}

/**
 * Reads the provider-level error code off a refusal without consuming it.
 * Engines wrap upstream failures as `{ error: { provider_code, code, ... } }`;
 * anything that is not JSON simply has no code to learn.
 */
export async function providerErrorCode(response: Response): Promise<string | undefined> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("json")) return undefined;
  try {
    const text = await response.clone().text();
    if (!text || text.length > 64 * 1024) return undefined;
    const json = JSON.parse(text) as Record<string, unknown>;
    const error = (json.error ?? json) as Record<string, unknown>;
    for (const key of ["provider_code", "code", "type"]) {
      const value = error[key];
      if (typeof value === "string" && value) return value;
    }
  } catch {
    // Truncated or non-JSON body: no code, keep the original response intact.
  }
  return undefined;
}

/**
 * Reads a refusal body once, whatever its content type. Engines answer with
 * JSON most of the time, but a wrapper can also emit bare text or an SSE frame;
 * requiring `content-type: json` silently skipped classification there and the
 * refusal was forwarded as if it were a request problem (2026-11-26: a 403
 * balance refusal never rotated).
 */
async function refusalBody(response: Response): Promise<{ text: string; json: Record<string, unknown> | null }> {
  try {
    const text = await response.clone().text();
    if (!text) return { text: "", json: null };
    const capped = text.length > 256 * 1024 ? text.slice(0, 256 * 1024) : text;
    try {
      const parsed = JSON.parse(capped) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") return { text: capped, json: parsed };
    } catch {
      // Bare body: the caller's regexes still see the text.
    }
    return { text: capped, json: null };
  } catch {
    return { text: "", json: null };
  }
}

/**
 * One key or relay ran out of money or quota. 星驰 says `Insufficient account
 * balance`, others 余额不足/not active; measured 2026-12-02 in the engine logs:
 * `402 insufficient credits` (321×), `insufficient credit balance`, `Usage
 * limit reached`, `You exceeded your current quota`, WorkBuddy 额度已用尽,
 * ZCode 余额不足或无可用资源包. The rest of the pool still has quota, so each
 * of these must move the request on instead of ending it.
 */
const BALANCE_REFUSAL_RE = /insufficient[ _](?:account[ _])?(?:balance|credits?|funds|quota)|credit balance|account balance|out of credits|usage limit reached|quota (?:exceeded|exhausted)|exceeded your (?:current )?quota|余额不足|额度不足|额度已用尽|积分不足|无可用资源包|配额(?:不足|已用尽)|not active/i;
/**
 * The prompt is larger than this model accepts. Another model with a larger
 * window can still answer, so this is not a permanent refusal of the request
 * (measured: MiniMax `prompt is too long: 100001 tokens > 100000 maximum`,
 * OpenXLab `estimated input tokens exceed the model's context limit`,
 * OpenAgents `Prompt exceeds max_seq`).
 */
const CONTEXT_OVERFLOW_RE = /prompt is too long|prompt exceeds? (?:the )?max_seq(?:_len(?:gth)?)?\b|context[ _-]?(?:length|window)[ _-]?(?:exceeded|exceeds|limit)|context_length_exceeded|maximum context length|exceeds? (?:the )?(?:model's )?(?:maximum )?context|input tokens exceed|context window exceeds|too many (?:input )?tokens|上下文(?:长度)?(?:超出|超过|过长)/i;
/** Some pool accounts are chat-only; agent traffic (tools) needs Responses. */
const ACCOUNT_KIND_RE = /only supports Chat Completions|requires Responses for tool calls/i;
/** Account-scoped throttling: the same payload works on the next account. */
const RATE_LIMIT_RE = /rate limit exceeded|too many requests|请求过于频繁|频率限制/i;

/**
 * Turn-cap verdict for a refusal. Code fields are checked first; Magpie's
 * chat-completions wrapper nulls them out on the session-mapped slow path and
 * keeps only a human message, so the message phrasing is the fallback (verified
 * 2026-11-25: `code: null` plus the 星驰 20-turn text slips past every code
 * field), and the raw body is the last resort for non-JSON refusals.
 */
async function isTurnLimitRefusal(response: Response): Promise<boolean> {
  const { text, json } = await refusalBody(response);
  if (!text) return false;
  if (json) {
    const error = (json.error ?? json) as Record<string, unknown>;
    for (const key of ["provider_code", "code", "type"]) {
      const value = error[key];
      if (typeof value === "string" && isSessionTurnLimit(value)) return true;
    }
    const message = error.message ?? json.message;
    if (typeof message === "string" && isTurnLimitMessage(message)) return true;
  }
  return isTurnLimitMessage(text);
}

/**
 * Balance verdict for a refusal. One starved key must not end a conversation:
 * 星驰 answers 403 `Insufficient account balance` for a single depleted key
 * while the rest of the pool still serves (observed 2026-11-25 22:32), and the
 * engines only rest a key after repeated failures. Rebinding the conversation
 * to the next account turns that into a normal turn.
 */
async function isBalanceRefusal(response: Response): Promise<boolean> {
  // 402 Payment Required is a balance refusal by definition, whatever it says.
  if (response.status === 402) return true;
  if (response.status !== 403 && response.status !== 429) return false;
  const { text } = await refusalBody(response);
  return BALANCE_REFUSAL_RE.test(text);
}

/** Read only the structured error message, never echoed request fields. */
async function isContextOverflowRefusal(response: Response): Promise<boolean> {
  if (response.status < 400) return false;
  const { text, json } = await refusalBody(response);
  const error = json?.error && typeof json.error === "object" ? json.error as Record<string, unknown> : json;
  const description = [error?.code, error?.type, error ? error.message : text.slice(0, 4096)]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  return CONTEXT_OVERFLOW_RE.test(description);
}

/** Clients need a standard code to compact; an upstream's generic 400 hides that recovery path. */
async function normalizeContextOverflowResponse(response: Response): Promise<Response> {
  if (!await isContextOverflowRefusal(response)) return response;
  const { text, json } = await refusalBody(response);
  const error = json?.error && typeof json.error === "object" ? json.error as Record<string, unknown> : json;
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name);
  headers.set("content-type", "application/json");
  const detail = {
    ...error,
    ...(typeof error?.code === "string" && error.code !== "context_length_exceeded" && !error.provider_code
      ? { provider_code: error.code } : {}),
    message: typeof error?.message === "string" ? error.message : text.slice(0, 4096),
    type: "invalid_request_error",
    code: "context_length_exceeded",
  };
  await response.body?.cancel().catch(() => {});
  return new Response(JSON.stringify({ error: detail }), { status: 400, headers });
}

/** A provider account lacks this model's entitlement, not a bad prompt or safety refusal. */
const MODEL_ENTITLEMENT_RE = /model\s*\[[^\]\n]{1,160}\]\s+is not allowed for user type\s*\[[^\]\n]{1,80}\]/i;

function isModelEntitlementMessage(message: string): boolean {
  return MODEL_ENTITLEMENT_RE.test(message);
}

/** Only treat a successful JSON error envelope as a refusal when its error message is known. */
async function successfulRefusal(response: Response): Promise<{ message: string; error: Record<string, unknown> } | null> {
  const { json } = await refusalBody(response);
  const error = json?.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  const detail = error as Record<string, unknown>;
  const message = typeof detail.message === "string" ? detail.message : "";
  if (!message || !(BALANCE_REFUSAL_RE.test(message) || isTurnLimitMessage(message) || RATE_LIMIT_RE.test(message) || isModelEntitlementMessage(message) || CONTEXT_OVERFLOW_RE.test(message))) return null;
  return { message, error: detail };
}

async function isRateLimitRefusal(response: Response): Promise<boolean> {
  if (response.status === 429) return true;
  const { text, json } = await refusalBody(response);
  const error = json?.error && typeof json.error === "object" ? json.error as Record<string, unknown> : json;
  if ([error?.provider_code, error?.code, error?.type].some((code) => typeof code === "string" &&
    /^(?:rate_limit(?:_exceeded|_error|ed)?|too_many_requests|resource_exhausted)$/i.test(code))) return true;
  return RATE_LIMIT_RE.test(error ? String(error.message ?? "") : text);
}

function isPermanentFailureDetail(message: string, error?: Record<string, unknown>): boolean {
  // Generic compatibility wrappers also carry transient upstream failures.
  const description = [error?.code, error?.type]
    .filter((value): value is string => typeof value === "string" && value !== "invalid_request_error")
    .concat(message)
    .join(" ");
  return isPermanentUpstreamError(description) && !isTurnLimitMessage(message) &&
    !BALANCE_REFUSAL_RE.test(message) && !RATE_LIMIT_RE.test(message);
}

async function isPermanentUpstreamFailure(response: Response): Promise<boolean> {
  const { text, json } = await refusalBody(response);
  const error = json?.error && typeof json.error === "object" ? json.error as Record<string, unknown> : json;
  // Structured refusals must not be classified by echoed request/metadata fields.
  return isPermanentFailureDetail(error ? String(error.message ?? "") : text.slice(0, 4096), error ?? undefined);
}

function hasUpstreamQueueSignal(value: unknown, depth = 0): boolean {
  if (depth > 5) return false;
  if (typeof value === "string") {
    if (/^\s*上游模型排队中[^\n]{0,160}(?:暂不可服务|重试)/i.test(value)) return true;
    if (value.length > 32 * 1024) return false;
    try {
      return hasUpstreamQueueSignal(JSON.parse(value), depth + 1);
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasUpstreamQueueSignal(item, depth + 1));
  const detail = value as Record<string, unknown>;
  if (detail.isQueued === true) return true;
  const queueMetadata = typeof detail.queueType === "string" || typeof detail.queueCount === "number" ||
    typeof detail.retryAfterSeconds === "number" || detail.serviceAvailable === true;
  if ([detail.code, detail.provider_code].some((code) => code === "10605" || code === 10605) && (depth === 0 || queueMetadata)) return true;
  return ["error", "message", "details", "data", "response", "cause"].some((key) =>
    hasUpstreamQueueSignal(detail[key], depth + 1),
  );
}

async function isUpstreamQueueRefusal(response: Response): Promise<boolean> {
  const { text, json } = await refusalBody(response);
  // Do not let echoed request/metadata fields opt a configured route into replay.
  return hasUpstreamQueueSignal(json?.error ?? json ?? text.slice(0, 32 * 1024));
}

async function isUpstreamAuthenticationFailure(response: Response): Promise<boolean> {
  if (response.status === 401) return true;
  const { text, json } = await refusalBody(response);
  const error = json?.error && typeof json.error === "object" ? json.error as Record<string, unknown> : json;
  const code = [error?.code, error?.type]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  const message = error ? String(error.message ?? "") : text.slice(0, 4096);
  return /authentication|invalid.?api.?key|invalid.?credential|unauthori[sz]ed/i.test(code) ||
    /(?:invalid|incorrect|expired|revoked)[\s_-]+(?:api[\s_-]*)?(?:key|credential|token)|authentication\s+(?:error|failed|required)|\bunauthenticated\b|\bunauthorized\b/i.test(message);
}

/** A provider account lacks this model's entitlement, not a bad prompt or safety refusal. */
async function isModelEntitlementFailure(response: Response): Promise<boolean> {
  if (response.status !== 400 && response.status !== 403) return false;
  const { json } = await refusalBody(response);
  const error = json?.error && typeof json.error === "object" ? json.error as Record<string, unknown> : json;
  const message = String(error?.message ?? "");
  // This precise upstream diagnostic was witnessed on a real SSE/tool request.
  // Never match generic "not allowed"/"policy" phrasing: content refusals stay terminal.
  return isModelEntitlementMessage(message);
}

/**
 * 星驰's ext-channel loop refusal in its plain JSON 400 shape. The streamed and
 * 200-envelope variants were already classified; a bare 400 fell through to the
 * permanent-error path with no shrink replay (measured 2026-12-07 01:38Z, two
 * 400s quoting `request_loop_detected` straight into the client).
 */
async function isLoopDetectedRefusal(response: Response): Promise<boolean> {
  if (response.status < 400) return false;
  const { text, json } = await refusalBody(response);
  const error = json?.error && typeof json.error === "object" ? json.error as Record<string, unknown> : json;
  return LOOP_DETECTED_RE.test(error ? String(error.message ?? "") : text.slice(0, 4096));
}

/** A missing endpoint is not evidence that a different model would work. */
async function isModelFallbackFailure(response: Response): Promise<boolean> {
  if (response.status === 429 || response.status >= 500) return !(await isPermanentUpstreamFailure(response));
  if (response.status !== 404 || await isPermanentUpstreamFailure(response)) return false;
  const { text } = await refusalBody(response);
  return /model[_ -]?not[_ -]?found|unknown model|unsupported model|model[^\n]{0,80}(?:not found|unavailable)|\bknows no model\b|模型[^\n]{0,40}(?:不存在|不可用)/i.test(text);
}

/** Only a model-pause notice that names a replacement can authorize a 400 fallback. */
async function providerSuggestedModel(response: Response, requestedModel: string): Promise<string | null> {
  if (response.status !== 400) return null;
  const { text, json } = await refusalBody(response);
  const error = json?.error && typeof json.error === "object" ? json.error as Record<string, unknown> : json;
  const message = error ? String(error.message ?? "") : text.slice(0, 4096);
  return parseProviderSuggestedModel(message, requestedModel);
}

/**
 * Waits for a local engine to answer its health endpoint again.
 *
 * Both engines restart a few times a day (supervised child, self-update), and a
 * request caught in that window dies with `fetch failed` within milliseconds
 * even though the engine is healthy a second later (measured 2026-11-26 19:04:
 * `fetch failed` 1 ms after the process died, `[magpie] healthy` 1 s later).
 * Retrying instantly throws the turn away; waiting a moment recovers it.
 */
export async function waitForEngine(base: string, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`${base}/api/hello`, { signal: AbortSignal.timeout(2_000) });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return true;
    } catch {
      // still down
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

/**
 * A refusal can also arrive inside a 200 stream: the engine opens the SSE, then
 * emits the refusal as an event, so the client sees a dead turn and the gateway
 * sees a success (measured 2026-11-26 — the trimmed replay of a 105-turn
 * conversation died exactly this way with no error line from Magpie).
 *
 * Read just enough of the head to tell an error event from the first real
 * delta. On error the caller classifies it like a status-level refusal and the
 * ordinary trim/rotate/cascade path applies; on success the buffered bytes are
 * replayed byte for byte, so the client never notices the inspection.
 *
 * Two windows: refusals land in 0.25–5 s, so a short window keeps latency
 * untouched — but the origin's own read timeout is 120 s, and a payload too big
 * to replay is answered with a 524 *inside* the stream after ~125 s of pure
 * keepalive (measured 2026-11-26 11:23). Payloads big enough to risk that get
 * the long window, and a timeout there counts as dead: the caller shrinks and
 * retries instead of handing the client two minutes of silence.
 */
const STREAM_HEAD_DEADLINE_MS = 20_000;
const STREAM_HEAD_LONG_DEADLINE_MS = 135_000;
const STREAM_HEAD_LONG_BYTES = 96 * 1024;
const STREAM_HEAD_LIMIT_BYTES = 512 * 1024;
const STREAM_FRAME_LIMIT_BYTES = 8 * 1024 * 1024;
const STREAM_ERROR_RE =
  /event:\s*(error|response\.failed)|"error"\s*:\s*\{|星驰API:|Proxy Read Timeout|did not return a complete response/;
const STREAM_CONTENT_RE =
  /"content"\s*:\s*"(?:\\.|[^"\\])+"|"tool_calls"\s*:\s*\[|"finish_reason"\s*:\s*"[a-z]+"|event:\s*response\.(output_text\.delta|output_item\.added|content_part\.added|completed)/;

/**
 * Collects a whole SSE answer instead of pumping it through.
 *
 * Why buffer: on a capped home the failures we still see arrive *after* the
 * first tokens — a mid-stream rate limit at 3 s, an h2 drop at 21 s, both with
 * HTTP 200 (measured 2026-11-26; the usage board showed 666 requests, all 200,
 * while the client kept reporting dead turns). Once bytes reach the client a
 * retry is impossible, so the answer is buffered first and replayed in one
 * intact burst: any failure becomes an ordinary attempt failure and the loop
 * above rotates/shrinks exactly like a status-level refusal would.
 */
const STREAM_BUFFER_LIMIT_BYTES = STREAM_FRAME_LIMIT_BYTES;
const STREAM_BUFFER_DEADLINE_MS = 300_000;
/** A silent Apifuli Astra tool stream is handed off before the client idle timeout. */
export const APIFULI_ASTRA_TOOL_IDLE_TIMEOUT_MS = 150_000;
const apifuliAstraToolIdleTimeoutMs = (): number => {
  const configured = Number(process.env.PLATFORM_APIFULI_ASTRA_TOOL_IDLE_MS);
  return Number.isFinite(configured) && configured >= 1
    ? Math.min(configured, APIFULI_ASTRA_TOOL_IDLE_TIMEOUT_MS)
    : APIFULI_ASTRA_TOOL_IDLE_TIMEOUT_MS;
};
const APIFULI_ASTRA_TOOL_FALLBACK_BUDGET_MS = 120_000;
/**
 * Guarded 星驰 tool-stream buffering ceilings.
 *
 * Two windows must finish strictly below `TOOL_LIMIT_FALLBACK_BUDGET_MS` (480 s)
 * so the fallback path remains reachable in real wall-clock time: with the old
 * 300 s + 240 s = 540 s ceilings, a double stall always exceeded 480 s and
 * `tool-fallback` was mathematically dead (measured 2026-12-15: 546 s and 577 s
 * 502s with 0 fallbacks). In 2,751 live `xingchi/gpt-6.3-astra` 200s, single-
 * attempt duration p99 = 195 s and p99.5 = 238 s, so 240 s + 180 s = 420 s keeps
 * >99.5 % of slow-but-valid tool turns intact while leaving ~60 s of headroom
 * below 480 s (even with engine header wait) and ~120–180 s for the fallback
 * model before the client's 600 s timeout.
 */
export const TOOL_BUFFER_DEADLINE_MS = 240_000;
export const TOOL_BUFFER_RETRY_DEADLINE_MS = 180_000;
/**
 * Fast-fail ceilings while a guarded tool stream has produced zero content
 * frames (`!frames.content`, e.g. only SSE keepalive comments while Magpie
 * grinds through 20–270 upstream 503 retries). In 2,659 live `xingchi/gpt-6.3-astra`
 * 200s, single-attempt TTFT p99 = 93.6 s and p99.5 = 112.9 s. Once any content,
 * reasoning, or tool-call delta arrives, this timer disarms and the full
 * `TOOL_BUFFER_*` deadline governs completion; if the stream stays silent, both
 * windows finish in ~210 s and hand the turn to a healthy fallback model.
 */
export const TOOL_BUFFER_NO_CONTENT_DEADLINE_MS = 120_000;
export const TOOL_BUFFER_NO_CONTENT_RETRY_DEADLINE_MS = 90_000;
/**
 * 星驰's plain chat streams are only held this long. 2026-12-14: buffering every
 * 星驰 stream until its terminal frame made an interactive turn sit at 60+ s
 * with nothing on screen, because a long answer only lands when the whole
 * generation ends. A short window still covers the shapes that break before any
 * text exists (pre-content 4xx/5xx, instant drops, quick answers — what the
 * retry loop needs to stay replay-safe); past it the bytes are handed to the
 * client live instead of holding the conversation hostage to a safety net.
 * Override with PLATFORM_XINGCHI_STREAM_FLUSH_MS when a slower upstream makes a
 * wider safety window worth the extra silence.
 */
const XINGCHI_STREAM_FLUSH_MS = 5_000;
/** Read per call so tests and operators can tune the window without a rebuild. */
const xingchiStreamFlushMs = (): number => {
  const raw = Number(process.env.PLATFORM_XINGCHI_STREAM_FLUSH_MS);
  return Number.isFinite(raw) && raw >= 1_000 ? raw : XINGCHI_STREAM_FLUSH_MS;
};
/**
 * Two exhausted tool windows cost up to 420 s (or ~210 s with zero content) and
 * the client cancels at 600 s. Below this elapsed budget a stalled 星驰 tool turn
 * is handed to another model instead of being failed; past it the extra attempt
 * would be cancelled mid-flight, so the turn keeps its terminal error.
 */
export const TOOL_LIMIT_FALLBACK_BUDGET_MS = 480_000;
/**
 * 星驰's ext-channel gateway replays the whole history before it answers, and
 * tool turns over a few tens of KB routinely outlast any sane wait: measured
 * 2026-12-06, turns sent at ≤48 KB completed in 52–79 s, while a 48–96 KB body
 * hung past the 300 s buffer deadline twice in a row (rows 82685, 82693). The
 * proven window is therefore applied before the first dispatch, not as a
 * post-timeout rescue, and its size equals the emergency-replay budget.
 */
const XINGCHI_TOOL_PAYLOAD_BYTES = 48 * 1024;
/** Anchors/replies/bytes for the emergency replay of a slow or looping turn. */
const HARD_TRIM_TURNS = 6;
const HARD_TRIM_ASSISTANTS = 30;
const HARD_TRIM_BYTES = 48 * 1024;
/** 星驰's own gateway rejects a request that looped back inside its ext-channel. */
const LOOP_DETECTED_RE = /request_loop_detected|loop detected|request looped back/i;
/** Shared frame state for inspection, buffering and the live pump. */
class StreamFrames {
  terminal = false;
  streamComplete = false;
  content = false;
  usage: GatewayTokenUsage | null = null;
  sequenceNumber = -1;
  error: { message: string; error: Record<string, unknown> } | null = null;
  readonly expectsTerminal: boolean;
  private readonly decoder = new TextDecoder();
  private pending = "";
  private data: string[] = [];
  private name = "";
  private size = 0;

  constructor(
    private readonly endpoint: string,
    private readonly onUsage?: (usage: GatewayTokenUsage) => void,
  ) {
    this.expectsTerminal = ["/v1/chat/completions", "/v1/responses", "/v1/messages"].includes(endpoint) ||
      /^\/v1beta\/models\/.+:streamGenerateContent$/.test(endpoint);
  }

  push(bytes: Uint8Array): void {
    this.consume(this.decoder.decode(bytes, { stream: true }));
  }

  finish(): void {
    this.consume(this.decoder.decode());
    if (this.pending) this.line(this.pending.replace(/\r$/, ""));
    this.pending = "";
    this.line("");
  }

  private consume(text: string): void {
    this.pending += text;
    for (;;) {
      const at = this.pending.search(/[\r\n]/);
      if (at < 0 || (this.pending[at] === "\r" && at === this.pending.length - 1)) break;
      const line = this.pending.slice(0, at);
      const width = this.pending[at] === "\r" && this.pending[at + 1] === "\n" ? 2 : 1;
      this.pending = this.pending.slice(at + width);
      this.line(line);
    }
    // Keep enough of an event to inspect any frame the live pump can forward.
    // The head sniffing deadline has a smaller cap of its own.
    if (this.pending.length > STREAM_FRAME_LIMIT_BYTES) {
      this.size = STREAM_FRAME_LIMIT_BYTES + 1;
      this.pending = this.pending.slice(-STREAM_FRAME_LIMIT_BYTES);
    }
  }

  private line(line: string): void {
    if (line.startsWith("event:")) this.name = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      this.size += line.length;
      if (this.size <= STREAM_FRAME_LIMIT_BYTES) this.data.push(line.slice(5).replace(/^ /, ""));
    } else if (!line) {
      const data = this.data.join("\n").trim();
      const hasData = this.data.length > 0;
      const name = this.name;
      const size = this.size;
      this.data = [];
      this.name = "";
      this.size = 0;
      if (size > STREAM_FRAME_LIMIT_BYTES || !hasData) return;
      if (data === "[DONE]") {
        if (this.endpoint === "/v1/chat/completions") {
          this.terminal = true;
          this.streamComplete = true;
        }
        return;
      }
      if (!data) {
        if ((this.endpoint === "/v1/messages" && name === "message_stop") ||
          (this.endpoint === "/v1/responses" && name === "response.completed")) {
          this.terminal = true;
          this.streamComplete = true;
        }
        else if (name === "error" || name === "response.failed") {
          this.error ??= { message: "upstream stream error", error: { message: "upstream stream error" } };
        }
        return;
      }
      try {
        const event = JSON.parse(data) as Record<string, unknown>;
        if (!event || typeof event !== "object" || Array.isArray(event)) return;
        if (typeof event.sequence_number === "number" && Number.isSafeInteger(event.sequence_number)) {
          this.sequenceNumber = Math.max(this.sequenceNumber, event.sequence_number);
        }
        const type = event.type ?? name;
        const response = event.response as Record<string, unknown> | undefined;
        const usage = usageFromPayload(event) ?? usageFromPayload(response);
        const mergedUsage = mergeGatewayUsage(this.usage, usage);
        if (mergedUsage !== this.usage && mergedUsage) {
          this.usage = mergedUsage;
          this.onUsage?.(mergedUsage);
        }
        const value = event.error ?? response?.error ?? (type === "error" ? event : null);
        if (value || type === "error" || type === "response.failed") {
          const error = value && typeof value === "object" ? value as Record<string, unknown>
            : { message: value ? String(value) : String(event.message ?? "upstream stream error") };
          this.error ??= { message: String(error.message ?? error.code ?? error.type ?? "upstream stream error"), error };
          return;
        }
        if (this.endpoint === "/v1/chat/completions" && Array.isArray(event.choices)) {
          for (const choice of event.choices as Array<Record<string, unknown>>) {
            const delta = choice?.delta as Record<string, unknown> | undefined;
            this.terminal ||= typeof choice?.finish_reason === "string" && Boolean(choice.finish_reason);
            this.content ||= Boolean(delta?.content) || Array.isArray(delta?.tool_calls) ||
              Boolean(delta?.reasoning_content) || Boolean(delta?.reasoning);
          }
        } else if (this.endpoint === "/v1/responses") {
          this.terminal ||= type === "response.completed" || type === "response.incomplete";
          this.streamComplete ||= type === "response.completed";
          this.content ||= typeof type === "string" && /^response\.(output_text\.delta|output_item\.added|content_part\.added|reasoning_summary_text\.delta|reasoning\.delta|reasoning_text\.delta)$/.test(type);
        } else if (this.endpoint === "/v1/messages") {
          this.terminal ||= type === "message_stop";
          this.streamComplete ||= type === "message_stop";
          this.content ||= type === "content_block_delta" || type === "content_block_start";
        } else if (this.endpoint.startsWith("/v1beta/models/") && Array.isArray(event.candidates)) {
          for (const candidate of event.candidates as Array<Record<string, unknown>>) {
            const complete = typeof candidate?.finishReason === "string" && Boolean(candidate.finishReason) &&
              candidate.finishReason !== "FINISH_REASON_UNSPECIFIED";
            this.terminal ||= complete;
            this.streamComplete ||= complete;
            this.content ||= Boolean(candidate?.content);
          }
        }
      } catch {
        if (name === "error" || name === "response.failed") {
          const message = data.slice(0, 400);
          this.error ??= { message, error: { message } };
        }
        // A malformed or oversized frame is not completion evidence.
      }
    }
  }
}

function isDeterministicDoubaoParseFailure(candidate: EngineCandidate, message: string): boolean {
  return candidate.engine === "agent2api" &&
    /doubaowork/i.test(candidate.model) &&
    /上游返回了无法解析的错误/.test(message);
}

function streamFailureResponse(message: string, error?: Record<string, unknown>): Response {
  const detail: Record<string, unknown> = {
    ...error,
    message: error?.message ?? message,
    code: error?.code ?? (isTurnLimitMessage(message) ? "session_turn_limit_exceeded" : "upstream_stream_error"),
  };
  // A context overflow is client-shaped (400) even though another model can serve it.
  const permanent = isPermanentFailureDetail(String(detail.message), detail) || CONTEXT_OVERFLOW_RE.test(String(detail.message));
  return new Response(JSON.stringify({ error: detail }), {
    status: permanent ? 400 : 502,
    headers: { "content-type": "application/json" },
  });
}

function replayStream(
  response: Response,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  buffered: Uint8Array[],
  pending?: Promise<ReadableStreamReadResult<Uint8Array>>,
): Response {
  let index = 0;
  let stopped = false;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (stopped) return;
      if (index < buffered.length) {
        controller.enqueue(buffered[index++]!);
        if (index === buffered.length) {
          buffered.length = 0;
          index = 0;
        }
        return;
      }
      try {
        const next = pending ?? reader.read();
        pending = undefined;
        const { done, value } = await next;
        if (stopped) return;
        if (done) {
          stopped = true;
          release();
          controller.close();
        } else if (value) controller.enqueue(value);
      } catch (error) {
        if (stopped) return;
        stopped = true;
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      if (stopped) return;
      stopped = true;
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function collectStreamBody(
  response: Response,
  endpoint: string,
  signal: AbortSignal,
  requireComplete = false,
  onUsage?: (usage: GatewayTokenUsage) => void,
  deadlineMs: number = STREAM_BUFFER_DEADLINE_MS,
  noContentDeadlineMs?: number,
  idleTimeoutMs?: number,
): Promise<{
  ok: boolean;
  localLimit?: boolean;
  noContent?: boolean;
  bytes?: Uint8Array;
  response?: Response;
  message?: string;
  error?: Record<string, unknown>;
}> {
  if (!response.body) return { ok: false, message: "empty upstream body" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const frames = new StreamFrames(endpoint, onUsage);
  let size = 0;
  const now0 = Date.now();
  const deadline = now0 + deadlineMs;
  const idleTimeout = requireComplete && idleTimeoutMs != null && idleTimeoutMs > 0 ? idleTimeoutMs : null;
  let idleDeadline = idleTimeout === null ? null : now0 + idleTimeout;
  const useNoContent = requireComplete && noContentDeadlineMs != null && noContentDeadlineMs > 0 && noContentDeadlineMs < deadlineMs;
  let noContentDeadline: number | null = useNoContent ? now0 + noContentDeadlineMs! : null;
  const cancel = (): void => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const finish = (): Uint8Array => {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  };
  const fail = async (message: string, error?: Record<string, unknown>): Promise<{ ok: false; message: string; error?: Record<string, unknown> }> => {
    await reader.cancel().catch(() => {});
    return { ok: false, message, error };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), deadlineMs);
    timer.unref?.();
  });
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimeoutPromise: Promise<"idle-timeout"> | undefined;
  const armIdleTimeout = (): void => {
    if (idleTimeout === null) return;
    clearTimeout(idleTimer);
    idleDeadline = Date.now() + idleTimeout;
    idleTimeoutPromise = new Promise((resolve) => {
      idleTimer = setTimeout(() => resolve("idle-timeout"), idleTimeout);
      idleTimer.unref?.();
    });
  };
  armIdleTimeout();
  let noContentTimer: ReturnType<typeof setTimeout> | undefined;
  let noContentTimeout: Promise<"no-content"> | undefined;
  if (useNoContent) {
    noContentTimeout = new Promise<"no-content">((resolve) => {
      noContentTimer = setTimeout(() => resolve("no-content"), noContentDeadlineMs!);
      noContentTimer.unref?.();
    });
  }
  const disarmNoContent = (): void => {
    if (noContentTimer !== undefined) {
      clearTimeout(noContentTimer);
      noContentTimer = undefined;
    }
    noContentTimeout = undefined;
    noContentDeadline = null;
  };
  try {
    for (;;) {
      // Tool protection must never silently degrade into live delivery: that
      // would expose a tool call before we know this attempt can finish.
      const now = Date.now();
      if (now > deadline) {
        if (requireComplete) return { ...await fail("Tool response exceeded the safe buffering deadline"), localLimit: true };
        return { ok: true, response: replayStream(response, reader, chunks) };
      }
      if (noContentDeadline !== null && !frames.content && !frames.terminal && now > noContentDeadline) {
        return {
          ...await fail("Tool response produced no content before the safe buffering deadline"),
          localLimit: true,
          noContent: true,
        };
      }
      if (idleDeadline !== null && now > idleDeadline) {
        return { ...await fail("Upstream SSE stream idle timeout"), localLimit: true };
      }
      const pending = reader.read();
      const racers: Array<Promise<ReadableStreamReadResult<Uint8Array> | "deadline" | "no-content" | "idle-timeout">> = [pending, timeout];
      if (noContentTimeout && !frames.content && !frames.terminal) racers.push(noContentTimeout);
      if (idleTimeoutPromise) racers.push(idleTimeoutPromise);
      const result = await Promise.race(racers);
      if (result === "idle-timeout") {
        return { ...await fail("Upstream SSE stream idle timeout"), localLimit: true };
      }
      if (result === "deadline" || result === "no-content") {
        const noContent = result === "no-content";
        if (requireComplete) {
          return {
            ...await fail(
              noContent
                ? "Tool response produced no content before the safe buffering deadline"
                : "Tool response exceeded the safe buffering deadline",
            ),
            localLimit: true,
            noContent,
          };
        }
        return { ok: true, response: replayStream(response, reader, chunks, pending) };
      }
      const { done, value } = result;
      if (done) break;
      if (!value) continue;
      armIdleTimeout();
      chunks.push(value);
      size += value.byteLength;
      frames.push(value);
      if (frames.content || frames.terminal) disarmNoContent();
      if (frames.error) return await fail(frames.error.message.slice(0, 400), frames.error.error);
      if (size > STREAM_BUFFER_LIMIT_BYTES) {
        if (requireComplete) return { ...await fail("Tool response exceeded the safe buffering size limit"), localLimit: true };
        return { ok: true, response: replayStream(response, reader, chunks) };
      }
      // A guarded tool stream is safe to release once its protocol terminal is
      // complete. Do not wait for a provider that keeps the HTTP connection
      // open after the answer; no later bytes can be part of this tool turn.
      if (requireComplete && frames.streamComplete) {
        await reader.cancel().catch(() => {});
        return { ok: true, bytes: finish() };
      }
    }
  } catch (error) {
    return { ok: false, message: (error as Error).message.slice(0, 200) || "upstream stream aborted" };
  } finally {
    clearTimeout(timer);
    clearTimeout(noContentTimer);
    clearTimeout(idleTimer);
    signal.removeEventListener("abort", cancel);
  }
  frames.finish();
  if (frames.error) return { ok: false, message: frames.error.message.slice(0, 400), error: frames.error.error };
  if (frames.expectsTerminal && !frames.terminal) return { ok: false, message: "stream ended without a completion frame" };
  return { ok: true, bytes: finish() };
}

async function inspectStreamHead(
  response: Response,
  endpoint: string,
  deadlineMs: number = STREAM_HEAD_DEADLINE_MS,
): Promise<{ error?: string; upstreamError?: Record<string, unknown>; response: Response }> {
  if (!response.body) return { response };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames = new StreamFrames(endpoint);
  const buffered: Uint8Array[] = [];
  let seen = "";
  let bytes = 0;
  let verdict: "content" | "error" | "timeout" | "limit" = "timeout";
  const deadline = Date.now() + deadlineMs;
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), deadlineMs);
    timer.unref?.();
  });
  try {
    while (Date.now() < deadline) {
      pending = reader.read();
      const result = await Promise.race([pending, timeout]);
      if (!result) break;
      pending = undefined;
      const { done, value } = result;
      if (done) {
        frames.finish();
        break;
      }
      if (!value) continue;
      buffered.push(value);
      bytes += value.byteLength;
      seen += decoder.decode(value, { stream: true });
      frames.push(value);
      if (frames.error) {
        verdict = "error";
        break;
      }
      // Only parsed top-level errors count: deltas may quote error objects.
      if (frames.content || frames.terminal || STREAM_CONTENT_RE.test(seen)) {
        verdict = "content";
        break;
      }
      if (STREAM_ERROR_RE.test(seen) && !/(^|\n)(event|data):/.test(seen)) {
        verdict = "error";
        break;
      }
      if (bytes > STREAM_HEAD_LIMIT_BYTES) {
        verdict = "limit";
        break;
      }
    }
  } catch {
    verdict = "error";
  } finally {
    clearTimeout(timer);
  }
  if (frames.error) verdict = "error";
  if (verdict === "error" || (verdict === "timeout" && deadlineMs > STREAM_HEAD_DEADLINE_MS)) {
    await reader.cancel().catch(() => {});
    const detail = frames.error;
    const quoted = seen.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/)?.[1];
    const named = seen.match(/星驰API:[^\n"]{0,200}/)?.[0];
    const message =
      verdict === "error"
        ? (detail?.message ?? quoted ?? named ?? "").replace(/\\"/g, '"').slice(0, 400)
        : `upstream produced no content within ${Math.round(deadlineMs / 1000)}s`;
    return { error: message || "upstream stream error", upstreamError: detail?.error, response };
  }
  return { response: replayStream(response, reader, buffered, pending) };
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "authorization",
  "cookie",
]);

const FORWARD_ONLY_ENDPOINTS: Record<string, "magpie" | "agent2api" | "any"> = {
  "/v1/chat/completions": "any",
  "/v1/responses": "any",
  "/v1/messages": "any",
  "/v1/messages/count_tokens": "any",
  "/v1/images/generations": "any",
  "/v1/images/edits": "any",
  "/v1/embeddings": "magpie",
  "/v1/rerank": "magpie",
  "/v1/audio/transcriptions": "magpie",
  "/v1/audio/translations": "magpie",
  "/v1/audio/speech": "magpie",
};

function isTextual(contentType: string): boolean {
  const value = contentType.toLowerCase();
  return (
    value.includes("json") ||
    value.includes("text/") ||
    value.includes("xml") ||
    value.includes("event-stream") ||
    value.includes("x-www-form-urlencoded")
  );
}

/** Keeps at most `maxBytes` of a textual body and notes the original size. */
class BodyCapture {
  private readonly chunks: Buffer[] = [];
  private stored = 0;
  private total = 0;
  truncated = false;

  constructor(
    private readonly maxBytes: number,
    private readonly contentType: string,
  ) {}

  push(chunk: Buffer | Uint8Array): void {
    const buffer = Buffer.from(chunk);
    this.total += buffer.length;
    if (!isTextual(this.contentType)) return;
    if (this.stored >= this.maxBytes) {
      this.truncated = true;
      return;
    }
    const room = this.maxBytes - this.stored;
    const slice = buffer.subarray(0, room);
    this.chunks.push(slice);
    this.stored += slice.length;
    if (slice.length < buffer.length) this.truncated = true;
  }

  text(): string {
    if (!isTextual(this.contentType)) return `<binary ${this.total} bytes>`;
    const value = Buffer.concat(this.chunks).toString("utf8");
    if (!this.truncated) return value;
    return `${value}\n…[truncated at ${this.maxBytes} bytes; original ${this.total} bytes]`;
  }
}

function requestCapture(body: Buffer, contentType: string, maxBytes: number): { text: string; truncated: boolean } {
  if (!isTextual(contentType)) return { text: `<binary ${body.length} bytes>`, truncated: false };
  if (body.length <= maxBytes) return { text: body.toString("utf8"), truncated: false };
  return {
    text: `${body.subarray(0, maxBytes).toString("utf8")}\n…[truncated at ${maxBytes} bytes; original ${body.length} bytes]`,
    truncated: true,
  };
}

export function rawBody(request: FastifyRequest): Buffer {
  const fromParser = (request as unknown as { rawBody?: Buffer }).rawBody;
  if (Buffer.isBuffer(fromParser)) return fromParser;
  if (Buffer.isBuffer(request.body)) return request.body;
  if (request.body && typeof request.body === "object") return Buffer.from(JSON.stringify(request.body));
  return Buffer.alloc(0);
}

export function gatewayEndpoint(request: FastifyRequest): string {
  const url = request.url;
  const path = url.split("?")[0] ?? "";
  return path.startsWith("/gw") ? path.slice(3) : path;
}

/** OpenAI-format error envelope, used by both gateway and model listing. */
export function gatewayError(reply: FastifyReply, status: number, message: string, code = "gateway_error"): void {
  reply
    .code(status)
    .header("content-type", "application/json; charset=utf-8")
    .send({ error: { message, type: "invalid_request_error", code } });
}

/**
 * Upstream request-body ceilings. A long agent session easily reaches a few
 * MiB, and a provider that caps bodies lower rejects it before the request
 * ever reaches a model — the client then watches every account in the pool
 * burn a retry (Meoo: 3 accounts, ~11s, still an opaque 413). Refusing such a
 * request at the gateway keeps the error actionable and the fleet untouched.
 */
const UPSTREAM_BODY_CAPS: Array<{ needle: string; cap: UpstreamBodyCap }> = [
  // Meoo 兼容模式实测：1,048,576 B 放行，1,048,577 B 起 413。
  { needle: "meoo", cap: { limit: 1024 * 1024, label: "秒悟 Meoo" } },
  // CanTrust 实测（2026-12-07）：262,137 B 放行，262,147 B 起 413，
  // 硬上限正好 256 KiB。该网关下全部 6 款共享此上限；超限上游会打满 4 次
  // 账号重试才回 413，网关提前拒绝省掉无谓重试。
  { needle: "cantrust", cap: { limit: 256 * 1024, label: "CanTrust" } },
];

export interface UpstreamBodyCap {
  /** Hard request-body ceiling in bytes. */
  limit: number;
  /** Provider name for the error message. */
  label: string;
}

/** Known body cap for a model id (matched by substring), or null if uncapped. */
export function upstreamBodyCap(model: string | null | undefined): UpstreamBodyCap | null {
  if (!model) return null;
  const lower = model.toLowerCase();
  return UPSTREAM_BODY_CAPS.find((entry) => lower.includes(entry.needle))?.cap ?? null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const mib = bytes / (1024 * 1024);
  return `${mib.toFixed(mib >= 10 ? 0 : 1)} MiB`;
}

/** Enforce the manual publication boundary before any engine or direct provider runs. */
export function rejectUnpublishedAccountModel(request: FastifyRequest, reply: FastifyReply, service: PlatformService): boolean {
  const endpoint = gatewayEndpoint(request);
  let model = "";
  if (String(request.headers["content-type"] ?? "").includes("json")) {
    try {
      const body = JSON.parse(rawBody(request).toString("utf8")) as Record<string, unknown>;
      if (typeof body.model === "string") model = body.model;
    } catch { /* The forwarding handler reports malformed JSON. */ }
  }
  const gemini = endpoint.match(/^\/v1beta\/models\/([^:]+?)(:.*)?$/);
  if (!model && gemini?.[1]) model = decodeURIComponent(gemini[1]);
  const error = accountModelAccessError(service.store, model);
  if (!error) return false;
  if (!authenticateGateway(request, service)) {
    gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
  } else {
    gatewayError(reply, 403, error, "model_not_published");
  }
  return true;
}

export async function handleGatewayModels(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<void> {
  const principal = authenticateGateway(request, service);
  if (!principal) return gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
  const data = await service.mergedModels();
  reply.send({ object: "list", data });
}

export async function handleGatewayForward(
  request: FastifyRequest,
  reply: FastifyReply,
  service: PlatformService,
): Promise<void> {
  const loadLease = beginGatewayLoad(service, reply.raw);
  try {
    await forwardGatewayRequest(request, reply, service, loadLease);
  } catch (error) {
    loadLease.release();
    throw error;
  } finally {
    if (reply.raw.destroyed || reply.raw.writableEnded) loadLease.release();
  }
}

async function forwardGatewayRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  service: PlatformService,
  loadLease: ReturnType<typeof beginGatewayLoad>,
): Promise<void> {
  const principal = authenticateGateway(request, service);
  if (!principal) return gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
  if (rejectUnpublishedAccountModel(request, reply, service)) return;
  // The turn-cap witness lives in the store so restarts do not re-pay a doomed
  // full-payload round trip; wiring it here keeps the gateway free of the store.
  bindWitnessStore(service.store);

  const started = Date.now();
  let endpoint = gatewayEndpoint(request);
  const body = rawBody(request);
  const contentType = String(request.headers["content-type"] ?? "");
  let parsed: Record<string, unknown> | null = null;
  let requestedModel = "";

  if (body.length > 0 && contentType.includes("json")) {
    try {
      parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      if (typeof parsed.model === "string") requestedModel = parsed.model;
    } catch {
      return gatewayError(reply, 400, "Request body is not valid JSON", "invalid_json");
    }
  }

  const gemini = endpoint.match(/^\/v1beta\/models\/([^:]+?)(:.*)?$/);
  if (!requestedModel && gemini?.[1]) requestedModel = decodeURIComponent(gemini[1]);

  const activity = beginLiveGatewayRequest(service, reply.raw, {
    model: requestedModel || "default",
    stream: parsed?.stream === true,
    ts: started,
  });
  const smartAlias = smartRouteTier(requestedModel);
  const smartRoute = smartAlias !== null;
  const requestedBody = parsed && requestedModel ? parsed : null;
  if (smartRoute && !canSmartRoute(endpoint, requestedBody)) {
    return gatewayError(reply, 400, `${requestedModel} only supports stateless text chat/Responses/Messages requests with client-side function tools; specify a model for this request`, "unsupported_smart_route");
  }
  // The single `smart-route` entry derives its tier here; request-size fit is
  // also supplied to the cached dynamic reward scorer below.
  const smartProfile = smartAlias ? profileSmartRouteRequest(smartAlias, requestedBody) : null;
  const smartTier = smartProfile?.tier ?? null;
  // Keep both the engine and its account stable across turns. Responses clients
  // can derive the same identity from their opening input as chat clients do.
  const sessionKey = requestSessionKey(request.headers["x-session-id"], parsed);
  const affinityKey = sessionKey && !isMediaEndpoint(endpoint)
    ? JSON.stringify([principal.id, modelKey(requestedModel), sessionKey])
    : null;
  const accountPublication = resolveAccountModel(service.store, requestedModel);
  const doubaoPublishedRoute = endpoint === "/v1/chat/completions" &&
    accountPublication?.engine === "agent2api" &&
    accountPublication.provider.split(",").some((provider) => provider.trim().toLowerCase() === "doubaowork");
  const doubaoDeepseekFlashAlias = "pool/doubaowork-person-deepseek-v4-1-flash-261017";
  let explicit = accountPublication
    ? {
        engine: accountPublication.engine,
        model: accountPublication.engine === "agent2api" ? accountPublication.alias : accountPublication.model,
        ruleId: `account-publication:${accountPublication.id}`,
      }
    : service.store.resolveRoute(requestedModel || "default");
  // 请求账本记公开的模型名：映射的内部名只是网关到引擎之间的改写，按原模型名统计。
  const ledgerModel = (engineModel: string): string =>
    accountPublication?.scope === "model" && engineModel === accountPublication.alias
      ? accountPublication.model
      : engineModel;
  // Only the single built-in smart-route entry chooses a release before dispatch.
  // Other configured rules and explicit engine prefixes retain their authority.
  const bareName = Boolean(requestedModel) && !requestedModel.includes("/");
  const smartSelection = smartRoute
    ? await selectSmartRouteSingleFlight(service, smartRouteFlightKey(affinityKey, endpoint, smartProfile, requestedBody), async () => {
        // Re-read after entering the single-flight: another concurrent first
        // request may have installed the conversation's initial reservation.
        const pinned = affinityKey ? sessionTarget(service, affinityKey, true) : null;
        const candidates = await service.smartRouteCandidates(endpoint, requestedBody, {
          tier: smartProfile!.tier,
          promptTokens: smartProfile!.promptTokens,
          reservePreferred: (candidate) => loadLease.update(candidate.engine, candidate.model),
          pinned,
          isContextCapped: (candidate) => {
            const key = `${candidate.engine}/${candidate.model}`;
            return turnCapWitnessed(key) || turnCapEverSeen(key);
          },
        });
        // Publish the first reservation before releasing the flight. It remains
        // memory-only until the chosen model returns a successful response.
        if (affinityKey && candidates[0]) rememberSessionTarget(service, affinityKey, candidates[0], false);
        return { pinned, candidates };
      })
    : null;
  const smartPin = smartSelection?.pinned ?? null;
  const federated = smartSelection?.candidates ?? (bareName && explicit.ruleId == null
    ? await service.engineCandidates(requestedModel)
    : []);
  if (smartRoute) {
    const selected = federated[0];
    if (!selected) return gatewayError(reply, 503, `No evidence-backed compatible model is currently available for ${requestedModel}`, "smart_route_unavailable");
    explicit = { ...selected, ruleId: null };
    const kept = smartPin && smartPin.engine === selected.engine && smartPin.model === selected.model;
    service.logger.info("gateway", `smart-route: selected ${selected.engine}/${selected.model} (${smartProfile!.tier}/${smartProfile!.reason}, prompt~${smartProfile!.promptTokens}${kept ? ", session pin" : smartPin ? `, re-ranked from ${smartPin.engine}/${smartPin.model}` : ""})`);
  }
  const selectedModel = smartRoute ? catalogName(explicit.engine, explicit.model) : requestedModel;
  let candidates: EngineCandidate[] = federated.length
    ? federated
    : [{ engine: explicit.engine, model: explicit.model }];
  // Reserve the first resolved target before any slow account preparation so a
  // concurrent request can see this in-flight model during its next ranking.
  if (candidates[0]) loadLease.update(candidates[0].engine, candidates[0].model);
  // Prepare the actual engine model (including slash-bearing ids) before its
  // first request enters the traffic-based sweep. Manual account preference
  // and expiring credits precede cross-engine rotation and normal session pins.
  const expiryCandidates = new Set<EngineCandidate>();
  if (!accountPublication && !isMediaEndpoint(endpoint) && !requestedModel.startsWith("magpie/")) {
    for (const candidate of candidates) {
      if (candidate.engine === "agent2api" && await service.routingPolicy.prepareModel(candidate.model)) {
        expiryCandidates.add(candidate);
      }
    }
  }
  // Penalized engines still fall behind healthy fallbacks, even in expiry mode.
  if (candidates.length > 1) {
    const key = modelKey(selectedModel);
    const healthy = candidates.filter((candidate) => !service.enginePenalized(key, candidate.engine));
    const available = healthy.length ? healthy : candidates;
    const expiring = available.filter((candidate) => expiryCandidates.has(candidate));
    const pool = expiring.length ? expiring : available;
    const rest = candidates.filter((candidate) => !pool.includes(candidate));
    const preferred = affinityKey ? sessionEngine(service, affinityKey) : null;
    const pinned = pool.find((candidate) => candidate.engine === preferred);
    if (pinned) {
      candidates = [pinned, ...pool.filter((candidate) => candidate !== pinned), ...rest];
    } else if (smartRoute || service.cascadeMode === "balance") {
      const start = service.nextCascadeSlot(key) % pool.length;
      const balanced = balanceGatewayCandidates(
        service,
        pool,
        start,
        smartRoute || (!preferred && process.env.GATEWAY_LOAD_AWARE !== "0"),
        (candidate) => service.engineRecoveryPenalty?.(
          modelKey(catalogName(candidate.engine, candidate.model)), candidate.engine,
        ) ?? 0,
      );
      candidates = [...balanced, ...rest];
    } else {
      candidates = [...pool, ...rest];
    }
    // Keep the reservation in RAM for concurrent turns; durable smart pins are
    // written only after the response is accepted.
    const first = candidates[0];
    if (affinityKey && first) rememberSessionTarget(service, affinityKey, first, false);
  }
  // A capped provider cannot serve a body this large on any account, so refuse
  // before the forwarding loop instead of burning a retry per account.
  const bodyCap = upstreamBodyCap(requestedModel) ?? upstreamBodyCap(candidates[0]?.model);
  if (bodyCap && body.length > bodyCap.limit) {
    service.logger.warn(
      "gateway",
      `reject ${requestedModel || "(none)"}: body ${body.length}B exceeds ${bodyCap.label} cap ${bodyCap.limit}B`,
    );
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: principal.id,
      engine: explicit.engine,
      model: ledgerModel(explicit.model),
      status: 413,
      ms: Date.now() - started,
      stream: false,
    });
    return gatewayError(
      reply,
      413,
      `${bodyCap.label} 单请求请求体上限 ${formatBytes(bodyCap.limit)}，本次 ${formatBytes(body.length)}；请换用其他模型或缩短上下文后再试`,
      "request_too_large",
    );
  }

  const cascading = candidates.length > 1;
  // An explicitly named `pool/` or `magpie/` model keeps the conversation
  // going when every account behind it is out: the same release on another
  // relay first, then an evidence-backed other model. One relay running out of
  // quota must not end work while the rest of the gateway still has plenty.
  // `PLATFORM_EXPLICIT_MODEL_CONTINUITY=0` restores strict pinning.
  const explicitContinuity = !bareName && !smartRoute && explicit.ruleId == null &&
    service.config?.explicitModelContinuity !== false &&
    (requestedModel.startsWith("pool/") || requestedModel.startsWith("magpie/"));
  const modelFallbackEligible = (bareName || explicitContinuity) && (smartRoute ? canSmartRoute : canFallbackModel)(endpoint, requestedBody);
  // A configured alias stays pinned unless upstream credentials or an explicit
  // model queue refusal prove its target unusable. Generic 5xx stay pinned.
  let allowModelFallback = modelFallbackEligible && explicit.ruleId == null;
  const fallbackPromptTokens = smartProfile?.promptTokens ?? estimatePromptTokens(requestedBody);
  // The existing account/engine chain stays first. Alternative models are loaded lazily.
  let retryDeadline = started + RETRY_BUDGET_MS;
  let budgetExtended = false;
  let dispatches = 0;
  const disconnected = new AbortController();
  reply.raw.once("close", () => disconnected.abort());
  const canRetry = (): boolean => !disconnected.signal.aborted && Date.now() < retryDeadline && dispatches < RETRY_ATTEMPT_LIMIT;
  const fallbackReasons = new Map<EngineCandidate, ModelFallbackCandidate["reason"]>();
  let fallbackLoaded = false;
  let sameReleaseLoaded = false;
  let providerPauseObserved = false;
  let providerModelSwitch: { original: EngineCandidate; suggestedModel: string } | null = null;
  /** Two tool windows stalled 星驰; one bounded attempt on another home is still owed. */
  let toolLimitFallback = false;
  let apifuliAstraFallbackPending = false;
  let apifuliAstraFallbackUsed = false;
  let apifuliAstraFallbackLoaded = false;
  let apifuliAstraFallbackFailed = false;
  let fallbackSafe = false;
  let lastFailure: { response: Response; candidate: EngineCandidate; body: Buffer } | null = null;
  let fallbackUsed: ModelFallbackCandidate | null = null;
  const identifySmartRoute = (headers: Record<string, string>, target: EngineCandidate): void => {
    if (!smartRoute) return;
    headers["x-platform-smart-route"] = "true";
    headers["x-platform-requested-model"] = encodeURIComponent(requestedModel);
    headers["x-platform-resolved-model"] = encodeURIComponent(`${target.engine}/${target.model}`);
    headers["x-platform-route-profile"] = `${smartProfile!.tier};reason=${smartProfile!.reason};prompt-tokens=${smartProfile!.promptTokens}`;
    headers["access-control-expose-headers"] = [
      headers["access-control-expose-headers"],
      "x-platform-smart-route, x-platform-requested-model, x-platform-resolved-model, x-platform-route-profile",
    ].filter(Boolean).join(", ");
  };

  let resolved: EngineCandidate | null = null;
  let upstream: Response | null = null;
  let upstreamBody: Buffer = body;
  // 媒体请求优先走 Magpie（多 provider key 池 + 生图/视频/音频通道）。
  // 不硬过滤 Agent2API：hunyuan 生图只在 Agent2API 侧可用，Magpie 没有候选
  // 时仍要能回落，否则会把唯一能生图的通道掐掉。
  const ordered = isMediaEndpoint(endpoint)
    ? [...candidates].sort(
        (left, right) => (left.engine === "magpie" ? 0 : 1) - (right.engine === "magpie" ? 0 : 1),
      )
    : candidates;

  const attempts: string[] = [];
  /**
   * Set once the buffered-stream path has sent 200 + headers to the client.
   * From then on the reply is ours: retries keep writing into the same SSE
   * (heartbeats in between), and a final failure closes it with an error frame
   * instead of pretending the stream ended normally.
   */
  let committedStream = false;
  let streamHeartbeat: ReturnType<typeof setInterval> | undefined;
  const usageByTarget = new Map<string, GatewayTokenUsage>();
  let candidateUsage: GatewayTokenUsage | null = null;
  const recordUsage: (value: GatewayTokenUsage) => void = (value: GatewayTokenUsage): void => {
    candidateUsage = mergeGatewayUsage(candidateUsage, value);
    if (candidateUsage) {
      usageByTarget.set(`${activeTarget.engine}/${activeTarget.model}`, candidateUsage);
      activity.usage(candidateUsage);
    }
  };
  let activeTarget: EngineCandidate = { engine: explicit.engine, model: explicit.model };
  const recoveryProbes: Array<{ key: string; engine: EngineCandidate["engine"] }> = [];
  const releaseRecoveryProbes = (): void => {
    for (const probe of recoveryProbes.splice(0)) {
      service.releaseEngineRecoveryProbe?.(probe.key, probe.engine);
    }
  };
  const finishDisconnected = (): boolean => {
    if (!disconnected.signal.aborted && !reply.raw.destroyed) return false;
    releaseRecoveryProbes();
    clearInterval(streamHeartbeat);
    streamHeartbeat = undefined;
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: principal.id,
      engine: activeTarget.engine,
      model: ledgerModel(activeTarget.model),
      status: 499,
      ms: Date.now() - started,
      stream: committedStream || parsed?.stream === true || Boolean(gemini?.[2]?.includes("streamGenerateContent")),
    });
    return true;
  };

  for (let candidateIndex = 0; ; candidateIndex++) {
    if (candidateIndex >= ordered.length) {
      // A committed stream is still safe here: in buffered mode the client has
      // only seen keepalive comments, and the failed attempt was discarded.
      if (apifuliAstraFallbackFailed || !allowModelFallback || !fallbackSafe || !(canRetry() || toolLimitFallback || (apifuliAstraFallbackPending && !apifuliAstraFallbackLoaded))) break;
      if (apifuliAstraFallbackPending) apifuliAstraFallbackLoaded = true;
      const enqueue = (alternatives: ModelFallbackCandidate[]): void => {
        for (const alternative of alternatives) {
          if (ordered.some((entry) => entry.engine === alternative.engine && entry.model === alternative.model)) continue;
          const cap = upstreamBodyCap(alternative.model);
          if (cap && body.length > cap.limit) continue;
          fallbackReasons.set(alternative, alternative.reason);
          ordered.push(alternative);
          if (apifuliAstraFallbackPending) break;
        }
      };
      // An upstream-provided pause replacement is more specific than generic
      // model suggestions. It must be present on the same engine/provider.
      if (providerModelSwitch) {
        try {
          const candidate = await service.providerSuggestedModelFallback?.(
            providerModelSwitch.original,
            providerModelSwitch.suggestedModel,
          );
          if (candidate) enqueue([candidate]);
        } catch (error) {
          service.logger.warn("gateway", `provider-model-fallback ${requestedModel}: candidate lookup failed (${(error as Error).message.slice(0, 160)})`);
        }
        providerModelSwitch = null;
      }
      // Stage 1: the release the client asked for, on another relay/engine.
      if (candidateIndex >= ordered.length && !providerPauseObserved && !sameReleaseLoaded) {
        sameReleaseLoaded = true;
        try {
          const original = ordered[0] ?? { engine: explicit.engine, model: explicit.model };
          enqueue(await service.sameReleaseFallbackCandidates?.(original, endpoint, requestedBody, {
            smartRoute,
            promptTokens: fallbackPromptTokens,
          }) ?? []);
        } catch (error) {
          service.logger.warn("gateway", `same-release ${requestedModel}: candidate lookup failed (${(error as Error).message.slice(0, 160)})`);
        }
      }
      // A named pause replacement is the only permitted target for this failure;
      // do not then fall through to an unrelated generic model.
      if (providerPauseObserved) {
        if (candidateIndex >= ordered.length) break;
      }
      // Stage 2: only once that release is unavailable everywhere, another model.
      if (candidateIndex >= ordered.length && !providerPauseObserved && !fallbackLoaded) {
        fallbackLoaded = true;
        try {
          const sourceModel = smartRoute ? selectedModel : explicit.ruleId == null ? requestedModel : explicit.model;
          enqueue(await service.modelFallbackCandidates(sourceModel, endpoint, requestedBody, {
            smartRoute,
            tier: smartTier ?? undefined,
            promptTokens: fallbackPromptTokens,
          }));
        } catch (error) {
          service.logger.warn("gateway", `model-fallback ${requestedModel}: candidate lookup failed (${(error as Error).message.slice(0, 160)})`);
        }
      }
      if (candidateIndex >= ordered.length) break;
    }
    const candidate = ordered[candidateIndex]!;
    activeTarget = candidate;
    candidateUsage = usageByTarget.get(`${candidate.engine}/${candidate.model}`) ?? null;
    if (candidateUsage) activity.usage(candidateUsage);
    const fallbackReason = fallbackReasons.get(candidate);
    // A stream-idle recovery gets exactly one alternative under its own short budget.
    const apifuliAstraFallbackAttempt = fallbackReason != null && apifuliAstraFallbackPending && !apifuliAstraFallbackUsed;
    const toolLimitAttempt = fallbackReason != null && toolLimitFallback;
    if (candidateIndex > 0 && !canRetry() && !toolLimitAttempt && !apifuliAstraFallbackAttempt) break;
    if (apifuliAstraFallbackAttempt) {
      apifuliAstraFallbackUsed = true;
      apifuliAstraFallbackPending = false;
      retryDeadline = Date.now() + APIFULI_ASTRA_TOOL_FALLBACK_BUDGET_MS;
    }
    if (fallbackReason) {
      if (!fallbackSafe) break;
      toolLimitFallback = false;
      service.noteFailover();
      service.logger.warn("gateway", `model-fallback ${requestedModel}: trying ${candidate.engine}/${candidate.model} (${fallbackReason})`);
    }
    activity.update(candidate.engine, candidate.model);
    // Gemini names the model in the path, so the namespace has to be rewritten
    // per candidate too — sending only the JSON body would leave the upstream
    // looking for a model it has never heard of.
    let candidateEndpoint = endpoint;
    if (gemini?.[1] && requestedModel) {
      const modelPath = candidate.model.split("/").map(encodeURIComponent).join("/");
      candidateEndpoint = `/v1beta/models/${modelPath}${gemini[2] ?? ""}`;
    }
    const allowed = FORWARD_ONLY_ENDPOINTS[candidateEndpoint];
    if (allowed && allowed !== "any" && allowed !== candidate.engine) {
      attempts.push(`${candidate.engine}/${candidate.model}: endpoint is only served by ${allowed}`);
      continue;
    }
    if (candidate.engine === "agent2api" && !isAgent2ApiEndpoint(candidateEndpoint)) {
      attempts.push(`${candidate.engine}/${candidate.model}: endpoint not exposed by this engine`);
      continue;
    }

    const recoveryKey = modelKey(catalogName(candidate.engine, candidate.model));
    if ((service.engineRecoveryPenalty?.(recoveryKey, candidate.engine) ?? 0) > 0) {
      if (!service.beginEngineRecoveryProbe?.(recoveryKey, candidate.engine)) {
        attempts.push(`${candidate.engine}/${candidate.model}: recovery probe already active`);
        continue;
      }
      recoveryProbes.push({ key: recoveryKey, engine: candidate.engine });
    }
    loadLease.update(candidate.engine, candidate.model);
    let candidateParsed: Record<string, unknown> | null = requestedBody
      ? { ...requestedBody, model: candidate.model }
      : null;
    if (
      candidateParsed &&
      requestedModel === doubaoDeepseekFlashAlias &&
      candidateParsed.reasoning_effort == null
    ) {
      candidateParsed.reasoning_effort = "low";
    }
    let candidateBody = candidateParsed ? Buffer.from(JSON.stringify(candidateParsed)) : body;
    let trimmedOnce = false;
    /** A buffered stream broke mid-answer; nothing reached the client yet. */
    let interruptedStream = false;
    /** Doubao's provider returned a deterministic parse-error frame. */
    let deterministicDoubaoParseFailure = false;
    /** The engine's own stream timeout (~3 min) killed a long generation. */
    let timedOut = false;
    /** That timeout already got its one much-smaller replay. */
    let hardTrimmed = false;
    /** The local tool-buffer ceiling (deadline/size) already got its hard replay. */
    let localLimitRetried = false;
    /** The ceiling already got its one key rotation when nothing was left to trim. */
    let localLimitRotated = false;
    /** A loop-detected refusal already got its one hard replay, never a pool walk. */
    let loopTrimmed = false;
    /** Let one bounded attempt run even though the wall-clock retry budget is spent. */
    let forceRetry = toolLimitAttempt || apifuliAstraFallbackAttempt;

    const base =
      candidate.engine === "magpie"
        ? service.adapters.magpie.gatewayBase
        : service.adapters.agent2api.gatewayBase;
    const upstreamUrl = `${base}${candidateEndpoint}${request.url.includes("?") ? "?" + request.url.split("?")[1] : ""}`;

    // A turn cap belongs to the account, not to the model: the same payload on
    // the next account of the same engine works. So each candidate gets a few
    // extra attempts on other accounts before the engine is given up on.
    // 星驰 的 ext-channel 会在下游流进行到一半时主动断开 TCP/SSE（近一日网关日志里
    // 多次出现 "Upstream response stream interrupted" / "Upstream request failed"，
    // 且发生在 HTTP 200 之后）。HTTP 200 + 中途断掉意味着请求本身已被执行，因此只做
    // 原请求体 + 下一把 key 的重放，绝不改写会话。所有星驰流式请求都缓冲到完整终止帧
    // 才对客户端输出，否则断流后内容已泄漏给客户端、无法安全重放，正是本次问题的根源。
    const rotationKey = sessionKey ? `${sessionKey}|${candidate.engine}|${candidate.model}` : null;
    const xingchiStreamHome = candidate.engine === "magpie" && candidate.model.startsWith("xingchi/") &&
      candidateParsed?.stream === true;
    if (xingchiStreamHome) {
      retryDeadline = started + XINGCHI_STREAM_RETRY_BUDGET_MS;
      budgetExtended = true;
    }
    let rotationsLeft = SESSION_ROTATION_MAX;
    let accepted: Response | null = null;

    // Turn-capped providers refuse any conversation seeded with ≥ cap turns,
    // and long clients replay their full history every turn, so such a payload
    // is dead on arrival — shrink it before the first byte leaves. Gated on
    // fresh evidence rather than a provider name list: a home that lifted the
    // cap keeps its full context, and a home that starts enforcing it pays one
    // fast refusal before the trimming kicks in for the rest of the window.
    //
    // Oversized bodies are the second gate: once a home has refused at least
    // once (kv record, any age), a payload past STREAM_HEAD_LONG_BYTES is
    // pre-trimmed even when the six-hour witness has lapsed. Without it a big
    // session silently replays forever — the hang produces no refusal, so the
    // witness never refreshes (measured 2026-11-27).
    const capKey = `${candidate.engine}/${candidate.model}`;
    const oversized = candidateBody.byteLength > STREAM_HEAD_LONG_BYTES;
    const xingchiToolHome = candidate.engine === "magpie" && candidate.model.startsWith("xingchi/") &&
      candidateParsed !== null && canFallbackModel(endpoint, candidateParsed) &&
      Array.isArray(candidateParsed.tools) && candidateParsed.tools.length > 0;
    if (!fallbackReason && candidateParsed && (turnCapWitnessed(capKey) || (oversized && turnCapEverSeen(capKey)))) {
      const turns = countUserTurns(candidateParsed);
      const trimmed = trimSessionBody(candidateParsed, SESSION_TRIM_TURNS);
      if (trimmed) {
        candidateParsed = trimmed;
        candidateBody = Buffer.from(JSON.stringify(trimmed));
        trimmedOnce = true;
        // Using the witness refreshes it: an active session never drifts back
        // into paying a doomed round trip mid-task.
        witnessTurnCap(capKey);
        if (rotationKey) {
          // A trimmed payload replays into a virgin conversation, so move the
          // sticky suffix: this turn and every later one start past the dead
          // conversation instead of re-paying a doomed round trip.
          bumpRotation(rotationKey);
        }
        attempts.push(
          `${capKey}: payload has ${turns} user turns / ${candidateBody.byteLength} bytes — pre-trimmed to the last ${SESSION_TRIM_TURNS} plus a recap`,
        );
        service.logger.warn(
          "gateway",
          `pre-trim ${requestedModel || "(none)"}: ${capKey} payload has ${turns} user turns / ${candidateBody.byteLength} bytes ≥ budgets, sending the last ${SESSION_TRIM_TURNS} plus a recap`,
        );
      }
    }
    // A Xingchi tool turn can stay huge even after the generic pre-trim: one
    // tool result inside the newest anchor is enough. Buffering it takes the
    // whole 300 s and then dies on the local deadline (measured 2026-12-05:
    // 212 KB tool stream). Shrink before dispatch instead of paying that wait.
    if (xingchiToolHome && candidateBody.byteLength > XINGCHI_TOOL_PAYLOAD_BYTES) {
      const smaller = trimSessionBody(candidateParsed!, HARD_TRIM_TURNS, HARD_TRIM_ASSISTANTS, HARD_TRIM_BYTES);
      if (smaller) {
        const before = candidateBody.byteLength;
        candidateParsed = smaller;
        candidateBody = Buffer.from(JSON.stringify(smaller));
        trimmedOnce = true;
        hardTrimmed = true;
        if (rotationKey) bumpRotation(rotationKey);
        attempts.push(
          `${capKey}: tool payload ${before} bytes — hard-trimmed to ${candidateBody.byteLength} bytes before dispatch`,
        );
        service.logger.warn(
          "gateway",
          `tool-shrink ${requestedModel || "(none)"}: ${capKey} tool payload ${before} bytes ≥ ${XINGCHI_TOOL_PAYLOAD_BYTES}, sending the last ${HARD_TRIM_TURNS} turns / ${HARD_TRIM_BYTES} bytes`,
        );
      }
    }

    for (let suffix = rotationKey ? rotationIndex(rotationKey) : 0; ; suffix++) {
      if (!canRetry() && !forceRetry) break;
      forceRetry = false;
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (value == null || HOP_BY_HOP.has(key.toLowerCase())) continue;
        if (key.toLowerCase() === "accept-encoding") continue;
        if (Array.isArray(value)) headers.set(key, value.join(", "));
        else headers.set(key, String(value));
      }
      // Session stickiness: one conversation keeps one account so the cached
      // context prefix is reused instead of reprocessed on a fresh account.
      // A rotated conversation gets a suffixed id, which is how the engines
      // bind it to the next account while the client's history stays intact.
      if (sessionKey) headers.set("x-session-id", suffix > 0 ? `${sessionKey.slice(0, 118)}#r${suffix}` : sessionKey);
      if (candidate.engine === "agent2api") {
        headers.set("authorization", `Bearer ${service.engineKeys.agent2apiApiKey}`);
        headers.set("x-api-key", service.engineKeys.agent2apiApiKey);
      }
      // Magpie trusts loopback callers without a gateway key and only forwards
      // client credentials to upstream providers itself. Sending a made-up bearer
      // here would make Magpie treat the request as a named-key call if it ever
      // learns that name, so leave both auth headers off.

      let response: Response;
      const attemptStarted = Date.now();
      let headerTimedOut = false;
      const send = async (): Promise<Response> => {
        dispatches += 1;
        // A smart-route or fallback candidate may hang without sending any
        // headers. Explicit models keep their historical long first-attempt
        // timeout unless an admin opts in via explicitModelHeadersTimeoutMs.
        // Clear the timer at headers: never interrupt a healthy answer once it begins.
        headerTimedOut = false;
        const headerAbort = new AbortController();
        const configuredHeaderTimeout = smartRoute || fallbackReason
          ? service.config?.smartRouteHeadersTimeoutMs ?? 45_000
          : service.config?.explicitModelHeadersTimeoutMs;
        const headerTimer = configuredHeaderTimeout ? setTimeout(() => {
          headerTimedOut = true;
          headerAbort.abort(new Error(`${smartRoute ? "smart-route" : fallbackReason ? "fallback" : "explicit-model"} upstream headers timed out`));
        }, configuredHeaderTimeout) : undefined;
        headerTimer?.unref();
        try {
          return await fetch(upstreamUrl, {
            method: request.method,
            headers,
            body: request.method === "GET" || request.method === "HEAD" ? undefined : new Uint8Array(candidateBody),
            signal: AbortSignal.any([
              disconnected.signal,
              headerAbort.signal,
              AbortSignal.timeout(15 * 60 * 1000),
            ]),
          });
        } finally {
          clearTimeout(headerTimer);
        }
      };
      try {
        response = await send();
      } catch (error) {
        if (finishDisconnected()) return;
        fallbackSafe = true;
        const elapsed = Date.now() - attemptStarted;
        service.logger.warn(
          "gateway",
          `transport ${candidate.engine}/${candidate.model}: ${(error as Error).message.slice(0, 160)} after ${elapsed}ms`,
        );
        // No headers is evidence against this engine/model, not an engine
        // restart: don't spend another full header wait on the same target.
        if (headerTimedOut) {
          service.noteEngineFailure(modelKey(catalogName(candidate.engine, candidate.model)), candidate.engine);
          attempts.push(`${candidate.engine}/${candidate.model}: upstream headers timed out`);
          break;
        }
        // A fast transport failure usually means the engine is restarting, not
        // that the account is bad. Wait for its health endpoint and retry once:
        // the supervised child answers again within a second or two, and giving
        // up there is what turned a one-second blip into a dead turn
        // (measured 2026-11-26 19:04). Slow failures keep the old rule — retrying
        // a 10-minute attempt would just double the wait.
        if (elapsed < 60_000 && canRetry()) {
          const back = await waitForEngine(base, Math.max(1, Math.min(20_000, retryDeadline - Date.now())));
          service.logger.warn(
            "gateway",
            `transport ${candidate.engine}/${candidate.model}: engine ${back ? "answered again" : "still down"}, retrying`,
          );
          if (back && canRetry()) {
            try {
              response = await send();
            } catch (again) {
              attempts.push(`${candidate.engine}/${candidate.model}: ${(again as Error).message}`);
              break;
            }
          } else {
            attempts.push(`${candidate.engine}/${candidate.model}: ${(error as Error).message}`);
            break;
          }
        } else {
          attempts.push(`${candidate.engine}/${candidate.model}: ${(error as Error).message}`);
          break;
        }
      }

      if (finishDisconnected()) {
        await response.body?.cancel().catch(() => {});
        return;
      }

      // Detecting the cap must not depend on having a session id: a client that
      // talks the responses protocol without `x-session-id` still needs the trim
      // replay, even though account rotation stays unavailable without one.
      let sessionLimited = response.status >= 400 ? await isTurnLimitRefusal(response) : false;
      let balanceLimited = false;
      let rateLimited = response.status === 429;
      let authenticationFailed = false;
      let modelEntitlementDenied = false;
      let upstreamQueued = false;
      let contextOverflow = false;
      let accountKindMismatch = false;
      let loopDetected = false;
      // An engine may return a refusal with HTTP 200, even for a stream request.
      // Inspect explicit JSON error envelopes, never strings inside valid answers.
      const candidateStreams = candidateParsed?.stream === true || Boolean(gemini?.[2]?.includes("streamGenerateContent"));
      if (response.ok && ["/v1/chat/completions", "/v1/responses", "/v1/messages"].includes(endpoint) &&
        (!candidateStreams || response.headers.get("content-type")?.includes("json"))) {
        const refusal = await successfulRefusal(response);
        if (refusal) {
          sessionLimited = isTurnLimitMessage(refusal.message);
          balanceLimited = BALANCE_REFUSAL_RE.test(refusal.message);
          rateLimited = RATE_LIMIT_RE.test(refusal.message);
          loopDetected = LOOP_DETECTED_RE.test(refusal.message);
          await response.body?.cancel().catch(() => {});
          response = streamFailureResponse(refusal.message, refusal.error);
        }
      }
      // A loop refusal is payload-shaped no matter how it arrives: classify the
      // bare 400 here, before the shrink replay, or it reaches the permanent
      // path and the client sees 星驰's request_loop_detected verbatim.
      if (!loopDetected && !response.ok) {
        loopDetected = await isLoopDetectedRefusal(response);
      }
      // Xingchi has dropped tool streams after output began even outside the
      // unstable window. Hold tool-capable turns from their very first attempt;
      // no client-side tool can run until this attempt is complete.
      const guardedTools = candidate.engine === "magpie" && candidate.model.startsWith("xingchi/") &&
        canFallbackModel(endpoint, candidateParsed) &&
        Array.isArray(candidateParsed?.tools) && candidateParsed.tools.length > 0;
      const apifuliAstraToolStream = candidate.engine === "agent2api" &&
        (modelKey(candidate.model) === modelKey("apifuli-gpt-6.3-astra") || apifuliAstraFallbackAttempt) &&
        candidateParsed?.stream === true && canFallbackModel(endpoint, candidateParsed) &&
        Array.isArray(candidateParsed.tools) && candidateParsed.tools.length > 0;
      const bufferedHome = xingchiStreamHome || guardedTools || apifuliAstraToolStream || apifuliAstraFallbackAttempt || (!fallbackReason && streamUnstableNow(capKey));
      if (response.ok && candidateStreams && response.headers.get("content-type")?.includes("text/event-stream") && bufferedHome) {
        // Commit the client stream once, then keep it alive with SSE comments
        // while the answer is buffered. That is what makes a two-minute failure
        // still retryable: measured 2026-11-26 14:25, a 60 s flush window let a
        // 132 s "Upstream service temporarily unavailable" reach the client and
        // kill the turn, because by then the bytes were already out.
        if (!committedStream) {
          reply.hijack();
          const responseHeaders: Record<string, string> = {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            "access-control-allow-origin": "*",
          };
          identifySmartRoute(responseHeaders, candidate);
          reply.raw.writeHead(response.status, responseHeaders);
          committedStream = true;
          reply.raw.flushHeaders();
          streamHeartbeat = setInterval(() => {
            if (reply.raw.destroyed) return;
            try {
              reply.raw.write(": keepalive\n\n");
            } catch {
              // socket already gone; the read loop will notice
            }
          }, 15_000);
          streamHeartbeat.unref?.();
        }
        const collected = await collectStreamBody(
          response,
          endpoint,
          disconnected.signal,
          guardedTools || apifuliAstraToolStream,
          recordUsage,
          // Tool turns must stay fully buffered (a half-emitted tool call cannot
          // be replayed); a plain 星驰 chat stream only waits XINGCHI_STREAM_FLUSH_MS.
          guardedTools
            ? localLimitRetried || localLimitRotated
              ? TOOL_BUFFER_RETRY_DEADLINE_MS
              : TOOL_BUFFER_DEADLINE_MS
            : xingchiStreamHome
              ? xingchiStreamFlushMs()
              : localLimitRetried || localLimitRotated
                ? TOOL_BUFFER_RETRY_DEADLINE_MS
                : STREAM_BUFFER_DEADLINE_MS,
          guardedTools
            ? localLimitRetried || localLimitRotated
              ? TOOL_BUFFER_NO_CONTENT_RETRY_DEADLINE_MS
              : TOOL_BUFFER_NO_CONTENT_DEADLINE_MS
            : undefined,
          apifuliAstraToolStream ? apifuliAstraToolIdleTimeoutMs() : undefined,
        );


        if (finishDisconnected()) {
          await collected.response?.body?.cancel().catch(() => {});
          return;
        }
        if (collected.localLimit) {
          // The tool buffer ceiling was reached before a complete tool turn.
          // Nothing reached the client, so one more attempt is still safe:
          // shrink first, rotate a key if there is nothing left to shrink, and
          // never both. Both windows finish under TOOL_LIMIT_FALLBACK_BUDGET_MS
          // so a persistent stall or upstream 503 retry storm still moves to a
          // healthy fallback model instead of dying at ~540–580 s.
          const reasonTag = collected.noContent ? " (0 content)" : "";
          const toolCeiling = streamFailureResponse(collected.message ?? "Safe tool buffering limit exceeded");
          if (apifuliAstraToolStream) {
            if (apifuliAstraFallbackAttempt) {
              apifuliAstraFallbackFailed = true;
              fallbackSafe = false;
              accepted = toolCeiling;
              service.logger.warn(
                "gateway",
                `apifuli-tool-fallback ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} also went idle; stopping after the single bounded fallback`,
              );
            } else if (modelFallbackEligible && !fallbackReason && !disconnected.signal.aborted &&
              Date.now() - started < TOOL_LIMIT_FALLBACK_BUDGET_MS) {
              apifuliAstraFallbackPending = true;
              fallbackSafe = true;
              lastFailure = { response: toolCeiling, candidate, body: candidateBody };
              attempts.push(`${candidate.engine}/${candidate.model}: Apifuli Astra tool SSE idle timeout; trying a healthy alternative`);
              service.logger.warn(
                "gateway",
                `apifuli-tool-fallback ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} SSE idle timeout after ${Math.round((Date.now() - started) / 1000)}s; handing the unchanged request to one evidence-backed alternative`,
              );
            } else {
              accepted = toolCeiling;
            }
            await response.body?.cancel().catch(() => {});
            break;
          }
          const smaller = !apifuliAstraToolStream && candidateParsed && !localLimitRetried && !localLimitRotated
            ? trimSessionBody(candidateParsed, HARD_TRIM_TURNS, HARD_TRIM_ASSISTANTS, HARD_TRIM_BYTES)
            : null;
          if (smaller) {
            candidateParsed = smaller;
            candidateBody = Buffer.from(JSON.stringify(smaller));
            localLimitRetried = true;
            hardTrimmed = true;
            forceRetry = true;
            if (rotationKey) bumpRotation(rotationKey);
            attempts.push(`${candidate.engine}/${candidate.model}: local tool buffer limit${reasonTag} — replaying ${HARD_TRIM_TURNS} anchors / ${HARD_TRIM_BYTES} bytes`);
            service.logger.warn(
              "gateway",
              `tool-limit ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} hit the local tool buffer${reasonTag}, replaying ${HARD_TRIM_TURNS} anchors / ${HARD_TRIM_BYTES} bytes with a ${TOOL_BUFFER_RETRY_DEADLINE_MS / 1000}s deadline (${TOOL_BUFFER_NO_CONTENT_RETRY_DEADLINE_MS / 1000}s no-content)`,
            );
            await response.body?.cancel().catch(() => {});
            continue;
          }
          if (!apifuliAstraToolStream && !localLimitRetried && !localLimitRotated && rotationKey && rotationsLeft > 0) {
            localLimitRotated = true;
            rotationsLeft -= 1;
            forceRetry = true;
            bumpRotation(rotationKey);
            attempts.push(`${candidate.engine}/${candidate.model}: local tool buffer limit${reasonTag} with no trim left — next account on ${suffix}`);
            service.logger.warn(
              "gateway",
              `tool-rotate ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} buffered a whole window${reasonTag} with ${candidateBody.byteLength} bytes that cannot shrink further, retrying on the next account (#r${suffix + 1}) with a ${TOOL_BUFFER_RETRY_DEADLINE_MS / 1000}s deadline (${TOOL_BUFFER_NO_CONTENT_RETRY_DEADLINE_MS / 1000}s no-content)`,
            );
            await response.body?.cancel().catch(() => {});
            continue;
          }
          // Second ceiling: this home has stalled both windows, but nothing
          // beyond keepalives reached the client, so the trimmed body is still
          // replayable. A shape that stalls 星驰 for 540 s is an upstream
          // problem, not a bad key (measured 2026-12-07: 30+ tool-rotate
          // replays across one session, every turn dying on this ceiling).
          // Hand it to the fallback chain while the client has time left;
          // otherwise keep the terminal error instead of a doomed attempt.
          if (modelFallbackEligible && !fallbackReason && !disconnected.signal.aborted &&
            Date.now() - started < TOOL_LIMIT_FALLBACK_BUDGET_MS) {
            toolLimitFallback = true;
            fallbackSafe = true;
            lastFailure = { response: toolCeiling, candidate, body: candidateBody };
            attempts.push(`${candidate.engine}/${candidate.model}: tool buffer ceiling twice — trying another home`);
            service.logger.warn(
              "gateway",
              `tool-fallback ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} stalled both tool windows (${candidateBody.byteLength} bytes), handing the turn to another model after ${Math.round((Date.now() - started) / 1000)}s`,
            );
          } else {
            // Stop without leaking buffered tools.
            accepted = toolCeiling;
          }
          break;
        }
        if (!collected.ok) {
          interruptedStream = true;
          deterministicDoubaoParseFailure = isDeterministicDoubaoParseFailure(candidate, collected.message ?? "");
          // A failed streaming attempt is followed by a stream-level retry whose
          // wait restarts the deadline. Extending a separate wall-clock cap per
          // failure would make a long turn unbounded, so keep one budget moved
          // once per request (below), not once per attempt.
        }
        if (collected.ok) {
          if (collected.response) {
            accepted = collected.response;
            break;
          }
          if (affinityKey && federated.length) rememberSessionTarget(service, affinityKey, candidate, smartRoute);
          clearInterval(streamHeartbeat);
          streamHeartbeat = undefined;
          if (!reply.raw.destroyed) {
            if (collected.bytes && collected.bytes.byteLength > 0) reply.raw.write(collected.bytes);
            reply.raw.end();
          }
          service.noteEngineSuccess?.(modelKey(catalogName(candidate.engine, candidate.model)), candidate.engine);
          releaseRecoveryProbes();
          service.store.recordGatewayRequest({
            ts: started,
            tokenId: principal.id,
            engine: candidate.engine,
            model: ledgerModel(candidate.model),
            status: 200,
            ms: Date.now() - started,
            stream: true,
            inputTokens: candidateUsage?.inputTokens,
            cacheReadTokens: candidateUsage?.cacheReadTokens,
            outputTokens: candidateUsage?.outputTokens,
            totalTokens: candidateUsage?.totalTokens,
          });
          return;
        }
        const message = collected.message ?? "upstream stream failed";
        sessionLimited = isTurnLimitMessage(message);
        balanceLimited = BALANCE_REFUSAL_RE.test(message);
        rateLimited = RATE_LIMIT_RE.test(message);
        timedOut = /stream timed out|timed out/i.test(message);
        loopDetected = LOOP_DETECTED_RE.test(message);
        // Extend the unstable window: this home is still dropping streams.
        markStreamUnstable(`${candidate.engine}/${candidate.model}`);
        service.logger.warn(
          "gateway",
          `stream-failure ${candidate.engine}/${candidate.model}: ${message.slice(0, 180)}`,
        );
        response = streamFailureResponse(message, collected.error);
      } else if (
        response.ok &&
        candidateStreams &&
        (!bareName || modelFallbackEligible || turnCapWitnessed(`${candidate.engine}/${candidate.model}`) || trimmedOnce)
      ) {
        // Only a witnessed cap justifies the long no-content deadline. Merely
        // enabling model fallback must not turn a slow first token into failure.
        if (doubaoPublishedRoute) {
          // Doubao's provider has already validated upstream SSE headers and
          // sent StreamHead. This pinned route cannot fail over, so waiting for
          // content here only hides the response headers without enabling retry.
          // Pass the stream through immediately; stream frames still validate
          // and audit errors as the body is consumed.
        } else {
          const capObserved = turnCapWitnessed(`${candidate.engine}/${candidate.model}`) || trimmedOnce;
          const deadline = capObserved && candidateBody.length > STREAM_HEAD_LONG_BYTES ? STREAM_HEAD_LONG_DEADLINE_MS : STREAM_HEAD_DEADLINE_MS;
          const head = await inspectStreamHead(response, endpoint, deadline);
          if (finishDisconnected()) {
            await head.response.body?.cancel().catch(() => {});
            return;
          }
          if (head.error) {
          sessionLimited = isTurnLimitMessage(head.error);
          balanceLimited = BALANCE_REFUSAL_RE.test(head.error);
          // 「Upstream rate limit exceeded, please retry later」 is account-scoped
          // throttling, not a size or shape problem: another account serves the
          // same payload (observed 2026-11-26 12:26, at 100 % of the weekly window).
          rateLimited = RATE_LIMIT_RE.test(head.error);
          loopDetected = LOOP_DETECTED_RE.test(head.error);
          deterministicDoubaoParseFailure = isDeterministicDoubaoParseFailure(candidate, head.error);
          // Account refusals do not prove a broken stream. Buffering their next
          // attempt would commit headers before model fallback can run.
          if (!balanceLimited && !rateLimited) markStreamUnstable(`${candidate.engine}/${candidate.model}`);
          service.logger.warn(
            "gateway",
            `stream-refusal ${candidate.engine}/${candidate.model}: ${head.error.slice(0, 180)}`,
          );
          response = streamFailureResponse(head.error, head.upstreamError);
          } else {
            response = head.response;
          }
        }
      }
      // 星驰's ext-channel answers `request_loop_detected` when the same request
      // loops inside its own gateway. The payload is the problem, not the key:
      // rotating accounts replays the identical huge body and burns the pool
      // (measured 2026-12-05: 4 refusals 4 s apart, #r31→#r34). Try one hard
      // shrink on the same account; if it still loops, the permanent-error path
      // below ends the turn without touching another key.
      if (loopDetected && candidateParsed && !loopTrimmed) {
        const smaller = trimSessionBody(candidateParsed, HARD_TRIM_TURNS, HARD_TRIM_ASSISTANTS, HARD_TRIM_BYTES);
        if (smaller) {
          candidateParsed = smaller;
          candidateBody = Buffer.from(JSON.stringify(smaller));
          loopTrimmed = true;
          hardTrimmed = true;
          forceRetry = true;
          if (rotationKey) bumpRotation(rotationKey);
          attempts.push(`${candidate.engine}/${candidate.model}: request loop detected — replaying ${HARD_TRIM_TURNS} anchors / ${HARD_TRIM_BYTES} bytes`);
          service.logger.warn(
            "gateway",
            `loop-shrink ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} refused the request as looped; replaying ${HARD_TRIM_TURNS} anchors / ${HARD_TRIM_BYTES} bytes instead of rotating keys`,
          );
          await response.body?.cancel().catch(() => {});
          continue;
        }
      }
      if (response.status >= 400) {
        if (!sessionLimited) sessionLimited = await isTurnLimitRefusal(response);
        if (!balanceLimited) balanceLimited = await isBalanceRefusal(response);
        if (!rateLimited) rateLimited = await isRateLimitRefusal(response);
        authenticationFailed = await isUpstreamAuthenticationFailure(response);
        // Entitlement refusals are model-shaped, not route-shaped: the exact
        // "not allowed for user type" diagnostic from an explicit `pool/` or
        // `magpie/` alias must also unpin the turn instead of ending it
        // (measured 2026-12-07: casa 503 → same-release gpt-6.2-astra answered
        // this 400 after 61 s and the turn died with no other model tried).
        modelEntitlementDenied = await isModelEntitlementFailure(response);
        if (modelEntitlementDenied && affinityKey) forgetSessionTarget(service, affinityKey, true);
        // Too large for this model, not a bad request: a larger window serves it.
        contextOverflow = await isContextOverflowRefusal(response);
        // Only an explicit pause notice with a named replacement can make a
        // model-shaped 400 safe to replay; ordinary request/policy errors stay terminal.
        const suggestedModel = await providerSuggestedModel(response, candidate.model);
        if (suggestedModel && modelFallbackEligible) {
          providerPauseObserved = true;
          providerModelSwitch = { original: candidate, suggestedModel };
          allowModelFallback = true;
        }
        // Payload/policy refusals remain terminal even when they mention queues.
        if (!suggestedModel && !sessionLimited && !balanceLimited && !rateLimited && !authenticationFailed && !modelEntitlementDenied && !contextOverflow && await isPermanentUpstreamFailure(response)) {
          fallbackSafe = false;
          accepted = response;
          break;
        }
        upstreamQueued = await isUpstreamQueueRefusal(response);
        if ((authenticationFailed || upstreamQueued) && modelFallbackEligible) allowModelFallback = true;
      }
      if (sessionLimited) witnessTurnCap(`${candidate.engine}/${candidate.model}`);

      // The refusal counts the turns *inside the payload*, not the history this
      // conversation accumulated (measured 2026-11-25: a 21-turn body was
      // refused in ~250 ms on a virgin session id, while the same home later
      // answered 25- and 60-turn bodies fine). So switching accounts cannot
      // help, shrinking the visible history can — replay once with the system
      // prefix, a recap of what fell out, and the last SESSION_TRIM_TURNS user
      // turns, before spending rotations on accounts that refuse identically.
      if (sessionLimited && candidateParsed && !trimmedOnce && !fallbackReason && canRetry()) {
        const trimmed = trimSessionBody(candidateParsed, SESSION_TRIM_TURNS);
        if (trimmed) {
          candidateParsed = trimmed;
          candidateBody = Buffer.from(JSON.stringify(trimmed));
          trimmedOnce = true;
          if (rotationKey) bumpRotation(rotationKey);
          attempts.push(
            `${candidate.engine}/${candidate.model}: session turn cap — replaying with the last ${SESSION_TRIM_TURNS} turns plus a recap`,
          );
          service.logger.warn(
            "gateway",
            `trim ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} hit the per-conversation turn cap, replaying with the last ${SESSION_TRIM_TURNS} turns plus a recap`,
          );
          await response.body?.cancel().catch(() => {});
          continue;
        }
      }

      if (sessionLimited && rotationKey && rotationsLeft > 0 && canRetry()) {
        rotationsLeft -= 1;
        bumpRotation(rotationKey);
        attempts.push(`${candidate.engine}/${candidate.model}: session turn cap on account ${suffix}`);
        service.logger.warn(
          "gateway",
          `rotate ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} exhausted this account's turn budget, retrying on the next account (#r${suffix + 1})`,
        );
        await response.body?.cancel().catch(() => {});
        continue;
      }

      // A single starved key answers 403 while the rest of the pool works, so
      // the conversation moves to the next account instead of dying here. A
      // smart-route HTTP 402 is a whole-candidate quota signal: skip the three
      // account-rotation slots and load a proven alternate model immediately;
      // explicit pool names keep the old per-account rotation contract.
      if (!balanceLimited && response.status >= 400) balanceLimited = await isBalanceRefusal(response);
      if (balanceLimited && !(smartRoute && response.status === 402) && rotationKey && rotationsLeft > 0 && canRetry()) {
        rotationsLeft -= 1;
        bumpRotation(rotationKey);
        attempts.push(`${candidate.engine}/${candidate.model}: account out of balance on ${suffix}`);
        service.logger.warn(
          "gateway",
          `rotate ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} account out of balance, retrying on the next account (#r${suffix + 1})`,
        );
        await response.body?.cancel().catch(() => {});
        continue;
      }

      // A chat-only account cannot serve tool calls at all. Another account in
      // the pool can, so rotate instead of telling the client its request is bad
      // (measured 2026-11-28: “gpt-6.1-sol requires Responses for tool calls;
      // this account only supports Chat Completions”, status 400).
      if (!accountKindMismatch && response.status >= 400) {
        const body = await refusalBody(response);
        accountKindMismatch = ACCOUNT_KIND_RE.test(body.text);
      }
      if (accountKindMismatch && rotationKey && rotationsLeft > 0 && canRetry()) {
        rotationsLeft -= 1;
        bumpRotation(rotationKey);
        attempts.push(`${candidate.engine}/${candidate.model}: chat-only account on ${suffix}`);
        service.logger.warn(
          "gateway",
          `rotate ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} account is chat-only, retrying on the next account (#r${suffix + 1})`,
        );
        await response.body?.cancel().catch(() => {});
        continue;
      }

      // Throttling is per account, so moving the conversation to the next one
      // costs a cache rebuild and dodges the window entirely.
      if (rateLimited && rotationKey && rotationsLeft > 0 && canRetry()) {
        rotationsLeft -= 1;
        bumpRotation(rotationKey);
        attempts.push(`${candidate.engine}/${candidate.model}: rate limited on ${suffix}`);
        service.logger.warn(
          "gateway",
          `rotate ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} rate limited, retrying on the next account (#r${suffix + 1})`,
        );
        await response.body?.cancel().catch(() => {});
        continue;
      }

      // The engine gave up on a long generation ("Upstream response stream timed
      // out", ~3 min). A much smaller replay finishes inside that window, so
      // retry once with a tighter budget on a fresh conversation — the only
      // lever left when the answer itself is what takes too long.
      if (timedOut && !hardTrimmed && candidateParsed && rotationsLeft > 0) {
        const smaller = trimSessionBody(candidateParsed, 6, 30, 48 * 1024);
        if (smaller) {
          hardTrimmed = true;
          candidateParsed = smaller;
          candidateBody = Buffer.from(JSON.stringify(smaller));
          trimmedOnce = true;
          rotationsLeft -= 1;
          if (rotationKey) bumpRotation(rotationKey);
          attempts.push(`${candidate.engine}/${candidate.model}: upstream timeout — replaying a much smaller window`);
          service.logger.warn(
            "gateway",
            `shrink-timeout ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} timed out after a long generation, replaying 6 anchors / 48 KB`,
          );
          continue;
        }
      }

      // Buffered means the client has seen nothing but keepalives, so an
      // interruption of *any* kind is safe to retry — this is the
      // "Generation did not complete: the upstream response was interrupted"
      // class, which used to fall straight through to the client (measured
      // 2026-11-27 17:20, 51 s into a long answer).
      //
      // 星驰 can fail its first stream on a slow account and succeed on the
      // next key; the first failure usually happens after the ordinary 150 s
      // budget was spent. The whole turn gets one fixed 480 s ceiling instead —
      // an earlier version extended `retryDeadline = now + 480 s` on every
      // failure, so stacked retries could keep a dead turn alive indefinitely.
      if (xingchiStreamHome && !budgetExtended) {
        budgetExtended = true;
        retryDeadline = started + XINGCHI_STREAM_RETRY_BUDGET_MS;
      }
      if (
        interruptedStream &&
        !deterministicDoubaoParseFailure &&
        !sessionLimited &&
        !balanceLimited &&
        !rateLimited &&
        !authenticationFailed &&
        !cascading &&
        rotationKey &&
        rotationsLeft > 0 &&
        canRetry()
      ) {
        rotationsLeft -= 1;
        bumpRotation(rotationKey);
        attempts.push(`${candidate.engine}/${candidate.model}: stream interrupted on ${suffix}`);
        service.logger.warn(
          "gateway",
          `retry ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} stream interrupted, retrying on the next account (#r${suffix + 1})`,
        );
        continue;
      }

      // A service error or origin timeout is not evidence of a context limit.
      // Preserve the payload when cascading; only explicit turn-cap refusals
      // above may authorize a shorter history.
      fallbackSafe = deterministicDoubaoParseFailure || providerModelSwitch !== null || authenticationFailed || modelEntitlementDenied || upstreamQueued || sessionLimited || balanceLimited || rateLimited || contextOverflow || await isModelFallbackFailure(response);
      if ((cascading || allowModelFallback) && (shouldFailover(response.status) || providerModelSwitch !== null || authenticationFailed || modelEntitlementDenied || upstreamQueued || sessionLimited || balanceLimited || rateLimited || contextOverflow)) {
        const remaining = ordered.length - candidateIndex - 1;
        attempts.push(
          `${candidate.engine}/${candidate.model}: HTTP ${response.status}${upstreamQueued ? " (upstream model queued)" : sessionLimited ? " (session turn cap)" : balanceLimited ? " (out of balance)" : contextOverflow ? " (prompt exceeds context)" : ""}`,
        );
        service.noteFailover();
        // A queue refusal, turn cap or starved key says nothing about the model's
        // health for other conversations, so it must not put the engine on cooldown.
        if (!upstreamQueued && !sessionLimited && !balanceLimited && !rateLimited && !contextOverflow) service.noteEngineFailure(modelKey(catalogName(candidate.engine, candidate.model)), candidate.engine);
        service.logger.warn(
          "gateway",
          `cascade ${requestedModel || "(none)"}: ${candidate.engine}/${candidate.model} unusable (HTTP ${response.status})${remaining > 0 ? `, ${remaining} more candidate(s)` : ", no candidate left"}`,
        );
        if (lastFailure) await lastFailure.response.body?.cancel().catch(() => {});
        lastFailure = { response, candidate, body: candidateBody };
        break;
      }

      accepted = response;
      break;
    }

    if (!accepted) {
      loadLease.update(null);
      continue;
    }
    // smart-route keeps whichever model actually answered, fallback included:
    // the next turn continues on the model that holds this conversation.
    if (accepted.ok && affinityKey && federated.length && (smartRoute || !fallbackReason)) rememberSessionTarget(service, affinityKey, candidate, smartRoute);
    if (accepted.ok && fallbackReason) fallbackUsed = { ...candidate, reason: fallbackReason };
    resolved = candidate;
    upstream = accepted;
    upstreamBody = candidateBody;
    break;
  }

  if (finishDisconnected()) {
    await lastFailure?.response.body?.cancel().catch(() => {});
    return;
  }
  if (!upstream && lastFailure) {
    resolved = lastFailure.candidate;
    loadLease.update(resolved.engine, resolved.model);
    upstream = lastFailure.response;
    upstreamBody = lastFailure.body;
  } else if (lastFailure) {
    await lastFailure.response.body?.cancel().catch(() => {});
  }
  if (upstream && upstream.status >= 400) upstream = await normalizeContextOverflowResponse(upstream);

  // Body capture is opt-in and bounded. It records prompts/responses verbatim,
  // so it stays off unless an admin explicitly enables it in Settings.
  const debugSettings = service.store.gatewayDebugSettings();

  // A committed heartbeat does not mean failover failed: a successful standby
  // response must still reach the client. Only failures close with an SSE error.
  if (committedStream && (!resolved || !upstream || !(upstream as Response).ok)) {
    clearInterval(streamHeartbeat);
    streamHeartbeat = undefined;
    const failedResponse = upstream as Response | null;
    const failure = failedResponse ? await refusalBody(failedResponse) : null;
    const originalError = failure?.json?.error;
    const error = originalError && typeof originalError === "object" ? originalError as Record<string, unknown> : null;
    const detail = attempts.length ? attempts.slice(-3).join(" · ") : "upstream failed";
    await failedResponse?.body?.cancel().catch(() => {});
    if (!reply.raw.destroyed) {
      const streamError = error
        ? { ...error, code: error.code ?? "upstream_stream_error" }
        : { message: detail.slice(0, 400), code: "upstream_stream_error" };
      const named = endpoint === "/v1/messages" || endpoint === "/v1/responses";
      reply.raw.write(
        `${named ? "event: error\n" : ""}data: ${JSON.stringify(named ? { type: "error", error: streamError } : { error: streamError })}\n\n`,
      );
      reply.raw.end();
    }
    releaseRecoveryProbes();
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: principal.id,
      engine: resolved?.engine ?? explicit.engine,
      model: ledgerModel(resolved?.model ?? explicit.model),
      status: failedResponse && error && isPermanentFailureDetail(String(error.message ?? ""), error) ? failedResponse.status : 502,
      ms: Date.now() - started,
      stream: true,
    });
    return;
  }

  if (!resolved || !upstream) {
    releaseRecoveryProbes();
    const detail = attempts.length ? ` · ${attempts.join("; ")}` : "";
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: principal.id,
      engine: explicit.engine,
      model: ledgerModel(explicit.model),
      status: 502,
      ms: Date.now() - started,
      stream: false,
    });
    if (debugSettings.enabled) {
      const capture = requestCapture(body, contentType, debugSettings.maxBytes);
      service.store.recordGatewayDebug({
        ts: started,
        requestId: String(request.id),
        tokenId: principal.id,
        engine: explicit.engine,
        model: explicit.model,
        status: 502,
        ms: Date.now() - started,
        stream: false,
        requestBody: capture.text,
        responseBody: `No engine could serve this request${detail}`,
        truncated: capture.truncated,
      });
    }
    return gatewayError(
      reply,
      502,
      `No engine could serve ${requestedModel || "(none)"}${detail}`,
      "all_engines_unavailable",
    );
  }

  const debugRequest = debugSettings.enabled
    ? requestCapture(upstreamBody, contentType, debugSettings.maxBytes)
    : null;

  // The guard above returned unless both were chosen.
  const finalTarget = resolved as EngineCandidate;
  const finalUpstream = upstream as Response;

  clearInterval(streamHeartbeat);
  streamHeartbeat = undefined;
  if (!committedStream) {
    reply.hijack();
    const responseHeaders: Record<string, string> = {};
    finalUpstream.headers.forEach((value, key) => {
      if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(key.toLowerCase())) return;
      responseHeaders[key] = value;
    });
    responseHeaders["access-control-allow-origin"] = "*";
    identifySmartRoute(responseHeaders, finalTarget);
    if (fallbackUsed) {
      responseHeaders["x-platform-model-fallback"] = "true";
      responseHeaders["x-platform-requested-model"] = encodeURIComponent(requestedModel);
      responseHeaders["x-platform-resolved-model"] = encodeURIComponent(`${finalTarget.engine}/${finalTarget.model}`);
      responseHeaders["x-platform-fallback-reason"] = fallbackUsed.reason;
      responseHeaders["access-control-expose-headers"] = [
        responseHeaders["access-control-expose-headers"],
        "x-platform-model-fallback, x-platform-requested-model, x-platform-resolved-model, x-platform-fallback-reason",
      ].filter(Boolean).join(", ");
      service.logger.warn("gateway", `model-fallback ${requestedModel}: served by ${finalTarget.engine}/${finalTarget.model} (${fallbackUsed.reason})`);
    }
    reply.raw.writeHead(finalUpstream.status, responseHeaders);
  } else if (fallbackUsed) {
    // Buffered streams commit their headers before the answer exists, so a
    // fallback cannot be advertised in headers; the log and audit still show it.
    service.logger.warn("gateway", `model-fallback ${requestedModel}: served by ${finalTarget.engine}/${finalTarget.model} (${fallbackUsed.reason}, after buffered stream commit)`);
  }

  const isStream = (finalUpstream.headers.get("content-type") ?? "").includes("text/event-stream") || parsed?.stream === true;
  const debugResponse = debugRequest
    ? new BodyCapture(debugSettings.maxBytes, finalUpstream.headers.get("content-type") ?? "")
    : null;
  let debugRecorded = false;
  const recordDebug = (status: number = finalUpstream.status) => {
    if (debugRecorded || !debugRequest || !debugResponse) return;
    debugRecorded = true;
    service.store.recordGatewayDebug({
      ts: started,
      requestId: String(request.id),
      tokenId: principal.id,
      engine: finalTarget.engine,
      model: finalTarget.model,
      status,
      ms: Date.now() - started,
      stream: isStream,
      requestBody: debugRequest.text,
      responseBody: debugResponse.text(),
      truncated: debugRequest.truncated || debugResponse.truncated,
    });
  };

  // One record per request, written when the response has actually finished (or
  // the client went away). Recording at dispatch time made `ms` a time-to-first-
  // byte reading for streams, which hid the real duration from the console.
  let recorded = false;
  const recordOnce = (status: number): void => {
    if (recorded) return;
    recorded = true;
    if (status >= 200 && status < 300) {
      service.noteEngineSuccess?.(modelKey(catalogName(finalTarget.engine, finalTarget.model)), finalTarget.engine);
    }
    releaseRecoveryProbes();
    const measuredUsage = usageByTarget.get(`${finalTarget.engine}/${finalTarget.model}`) ?? null;
    service.store.recordGatewayRequest({
      ts: started,
      tokenId: principal.id,
      engine: finalTarget.engine,
      model: ledgerModel(finalTarget.model),
      status,
      ms: Date.now() - started,
      stream: isStream,
      inputTokens: measuredUsage?.inputTokens,
      cacheReadTokens: measuredUsage?.cacheReadTokens,
      outputTokens: measuredUsage?.outputTokens,
      totalTokens: measuredUsage?.totalTokens,
    });
  };

  if (finalUpstream.body) {
    // Write the upstream bytes straight through instead of wrapping them in a
    // Readable: that wrapper adds a second buffer between upstream and client,
    // which coalesces SSE chunks (measured 91 chunks in, 27 out) and holds
    // tokens back. On a token stream that is exactly the "feels laggy" symptom.
    // Manual backpressure keeps memory bounded the same way pipe() did.
    reply.raw.socket?.setNoDelay(true);
    const reader = finalUpstream.body.getReader();
    const abort = new AbortController();
    const frames = new StreamFrames(endpoint, recordUsage);
    const responseType = finalUpstream.headers.get("content-type") ?? "";
    const jsonUsageDecoder = new TextDecoder();
    let jsonUsageText = "";
    const jsonUsageEligible = !isStream && responseType.includes("json");
    // Only SSE on known protocols can receive a synthetic protocol error. A JSON
    // error returned to a stream:true request must still pass through unchanged.
    const sseBuffer = frames.expectsTerminal &&
      (finalUpstream.headers.get("content-type") ?? "").includes("text/event-stream")
      ? new SseFrameBuffer(STREAM_FRAME_LIMIT_BYTES) : null;
    let writeFailed = false;
    // Release the upstream body as soon as the client is gone. Stopping only
    // our own loop left the engine working for nobody (observed as an endless
    // stream of billing calls) and kept this pump from ever reaching its finally
    // block, so the request went unrecorded.
    const onClose = (): void => {
      abort.abort();
      void reader.cancel().catch(() => {});
    };
    const onWriteError = (): void => {
      writeFailed = true;
      onClose();
    };
    reply.raw.on("close", onClose);
    reply.raw.on("error", onWriteError);
    const write = async (bytes: Uint8Array): Promise<void> => {
      if (abort.signal.aborted || reply.raw.destroyed || reply.raw.writableEnded) return;
      try {
        if (!reply.raw.write(bytes)) {
          await new Promise<void>((resolve) => {
            const finish = (): void => {
              reply.raw.off("drain", finish);
              reply.raw.off("close", finish);
              reply.raw.off("error", finish);
              abort.signal.removeEventListener("abort", finish);
              resolve();
            };
            reply.raw.once("drain", finish);
            reply.raw.once("close", finish);
            reply.raw.once("error", finish);
            abort.signal.addEventListener("abort", finish, { once: true });
            if (abort.signal.aborted || reply.raw.destroyed || reply.raw.writableEnded) finish();
          });
        }
        if (isStream && !writeFailed) frames.push(bytes);
      } catch (error) {
        onWriteError();
        throw error;
      }
    };
    // Some clients vanish without ever emitting "close" on a hijacked response.
    // Poll the socket so the pump always terminates instead of hanging forever.
    const watchdog = setInterval(() => {
      if (reply.raw.destroyed) onClose();
    }, 500);
    watchdog.unref?.();
    void (async () => {
      let clientAborted = false;
      let upstreamFailed = false;
      let readFailed = false;
      let timedOut = false;
      let streamFailureCode: StreamFailureCode | null = null;
      try {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (abort.signal.aborted || reply.raw.destroyed) break;
            if (done) break;
            if (!value) continue;
            debugResponse?.push(value);
            if (jsonUsageEligible && jsonUsageText.length <= 64 * 1024) {
              jsonUsageText += jsonUsageDecoder.decode(value, { stream: true });
            }
            const framed = sseBuffer?.push(value);
            const bytes = framed ? framed.bytes : value;
            if (bytes) await write(bytes);
            if (framed?.overflow) {
              streamFailureCode = "upstream_stream_frame_too_large";
              void reader.cancel().catch(() => {});
              break;
            }
          }
        } catch (error) {
          readFailed = true;
          timedOut = error instanceof Error && error.name === "TimeoutError";
        }
        if (!streamFailureCode && !abort.signal.aborted && !reply.raw.destroyed) {
          const tail = sseBuffer?.finish();
          if (tail) await write(tail);
        }
        frames.finish();
        clientAborted = (abort.signal.aborted || reply.raw.destroyed || writeFailed) && !frames.terminal;
        upstreamFailed = !clientAborted && (!frames.terminal || Boolean(frames.error)) &&
          (readFailed || Boolean(streamFailureCode) || (sseBuffer !== null && frames.expectsTerminal));
        if (upstreamFailed) {
          markStreamUnstable(`${finalTarget.engine}/${finalTarget.model}`);
          const cause = frames.error ? "upstream_error_event" : streamFailureCode ? "sse_event_too_large"
            : timedOut ? "upstream_timeout" : readFailed ? "upstream_read_error" : "upstream_eof";
          service.logger.warn(
            "gateway",
            `stream ${readFailed ? "broke mid-flight" : "ended without completion"} after ${Date.now() - started}ms · ${finalTarget.engine}/${finalTarget.model} · cause=${cause} endpoint=${endpoint}`,
          );
          // Headers and possibly tool calls are already out: never replay or
          // pretend success. The partial event was withheld, so this stays a
          // separate parseable failure even if upstream cut a JSON/UTF-8 chunk.
          if (sseBuffer && !frames.error && !frames.terminal && !reply.raw.destroyed) {
            const frame = streamFailureFrame(endpoint, streamFailureCode ??
              (readFailed ? "upstream_stream_error" : "upstream_stream_incomplete"), frames.sequenceNumber + 1);
            if (frame) {
              const separator = sseBuffer.failureSeparator();
              if (separator) await write(separator);
              await write(frame);
              clientAborted = (abort.signal.aborted || reply.raw.destroyed || writeFailed) && !frames.terminal;
            }
          }
        }
        // Non-SSE responses retain their original bytes and transport semantics.
        if (readFailed && !sseBuffer && !frames.terminal && !reply.raw.destroyed) reply.raw.destroy();
      } catch {
        frames.finish();
        clientAborted = (abort.signal.aborted || reply.raw.destroyed || writeFailed) && !frames.terminal;
        upstreamFailed ||= !clientAborted && (!frames.terminal || Boolean(frames.error));
        if (!reply.raw.destroyed) reply.raw.destroy();
      } finally {
        clearInterval(watchdog);
        reply.raw.off("close", onClose);
        reply.raw.off("error", onWriteError);
        void reader.cancel().catch(() => {});
        reader.releaseLock();
        const status = clientAborted ? 499 : upstreamFailed && finalUpstream.ok ? 502 : finalUpstream.status;
        recordDebug(status);
        if (clientAborted) {
          service.logger.warn(
            "gateway",
            `stream cut by client after ${Date.now() - started}ms · ${finalTarget.engine}/${finalTarget.model} · cause=${writeFailed ? "client_write_error" : "client_cancelled"} endpoint=${endpoint}`,
          );
        }
        if (jsonUsageEligible && !readFailed && jsonUsageText.length <= 64 * 1024) {
          try {
            const payload = JSON.parse(jsonUsageText) as unknown;
            const usage = usageFromPayload(payload);
            if (usage) recordUsage(usage);
          } catch {
            // Malformed/large JSON responses remain opaque to usage accounting.
          }
        }
        recordOnce(status);
        if (!reply.raw.destroyed) reply.raw.end();
      }
    })();
  } else {
    reply.raw.end();
    recordDebug();
    recordOnce(finalUpstream.status);
  }
}

function isAgent2ApiEndpoint(endpoint: string): boolean {
  return (
    endpoint === "/v1/chat/completions" ||
    endpoint === "/v1/responses" ||
    endpoint === "/v1/messages" ||
    endpoint === "/v1/messages/count_tokens" ||
    endpoint.startsWith("/v1/images/")
  );
}

/** 生图/改图/视频/音频/向量：这些能力优先由 Magpie 承担。 */
function isMediaEndpoint(endpoint: string): boolean {
  return (
    endpoint.startsWith("/v1/images/") ||
    endpoint.startsWith("/v1/videos") ||
    endpoint.startsWith("/v1/audio/") ||
    endpoint.startsWith("/v1/embeddings") ||
    endpoint.startsWith("/v1/rerank")
  );
}
