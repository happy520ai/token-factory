/**
 * Passive Magpie request observations (read-only).
 *
 * Magpie appends one JSON line per proxied request to `usage.jsonl` under its
 * XDG config directory. The smart-route selector only had Agent2API speed
 * data, so Magpie models could never win a speed comparison; this reader
 * fills that gap with the same aggregate shape (`RoutingObservation`), keyed
 * by the model id Magpie was asked for (`xingchi/gpt-6.1-sol`), which is the
 * id the gateway dispatches to.
 *
 * Data discipline mirrors `routing-observations.ts`:
 * - read-only, never creates or writes the file; any failure degrades to
 *   `available=false` with a note;
 * - aggregates only numbers, never prompt or response content;
 * - only rows inside `[now - windowMs, now]`; future timestamps are dropped;
 * - success = HTTP 200..399; error = HTTP >= 400, except 499 (client cancel),
 *   which is neither;
 * - speed = Σout × 1000 ÷ Σ(ms − ttft_ms) over successes with out >= 64 tokens and
 *   ms > ttft_ms > 0; shorter completions remain usable for reliability and TTFT.
 * - the file is append-only and large (~28 MB), so only its tail is read.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { LONG_PROMPT_TOKENS, MIN_SPEED_COMPLETION_TOKENS, type RoutingObservation, type RoutingObservationsSnapshot } from "./routing-observations.js";

/** Accounts are not exposed per line in a stable way; one bucket per model. */
export const MAGPIE_OBSERVATION_ACCOUNT = "magpie";
/** Upper bound on bytes read from the end of `usage.jsonl`. */
const TAIL_BYTES = 16 * 1024 * 1024;
const AVAILABILITY_STATUSES = new Set([401, 402, 403, 404, 408, 429]);

function unavailable(note: string): RoutingObservationsSnapshot {
  return { available: false, rows: [], note: note.slice(0, 240) };
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readTail(path: string): string {
  const size = statSync(path).size;
  const length = Math.min(size, TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try {
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, size - length + offset);
      if (read <= 0) break;
      offset += read;
    }
    const text = buffer.subarray(0, offset).toString("utf8");
    // A partial first line is expected when the tail starts mid-record.
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

export function readMagpieObservations(usagePath: string, windowMs: number, now = Date.now()): RoutingObservationsSnapshot {
  if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isFinite(now)) return unavailable("Magpie 观测窗口无效");
  if (!usagePath || !existsSync(usagePath)) return unavailable("Magpie usage.jsonl 不存在，Magpie 测速不可用");
  let text: string;
  try {
    text = readTail(usagePath);
  } catch (error) {
    return unavailable(`Magpie usage.jsonl 读取失败：${(error as Error).message}`);
  }
  const since = now - windowMs;
  const groups = new Map<string, {
    requests: number; successes: number; errors: number; credentialErrors: number; capacityErrors: number; availabilityErrors: number;
    firstSum: number; firstCount: number; speedSamples: number; tokens: number; generatedMs: number;
    longPrompt: number; cachedPrompt: number; lastUsedAt: number | null;
  }>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = typeof row.t === "string" ? Date.parse(row.t) : Number.NaN;
    if (!Number.isFinite(ts) || ts < since || ts > now) continue;
    const model = typeof row.req === "string" ? row.req.trim().toLowerCase() : "";
    if (!model) continue;
    const group = groups.get(model) ?? {
      requests: 0, successes: 0, errors: 0, credentialErrors: 0, capacityErrors: 0, availabilityErrors: 0,
      firstSum: 0, firstCount: 0, speedSamples: 0, tokens: 0, generatedMs: 0,
      longPrompt: 0, cachedPrompt: 0, lastUsedAt: null,
    };
    groups.set(model, group);
    group.requests += 1;
    const status = finite(row.status);
    const success = status !== null && status >= 200 && status < 400;
    const error = status !== null && status >= 400 && status !== 499;
    if (error) {
      group.errors += 1;
      if (status !== null && (status >= 500 || AVAILABILITY_STATUSES.has(status))) {
        group.availabilityErrors += 1;
      }
      if (status === 401 || status === 402 || status === 403) group.credentialErrors += 1;
      if (status === 429 || status === 502 || status === 503) group.capacityErrors += 1;
    }
    if (success || error) group.lastUsedAt = group.lastUsedAt === null ? ts : Math.max(group.lastUsedAt, ts);
    if (!success) continue;
    group.successes += 1;
    const ms = finite(row.ms);
    const ttft = finite(row.ttft_ms);
    const out = finite(row.out);
    if (ttft !== null && ttft > 0) {
      group.firstSum += ttft;
      group.firstCount += 1;
    }
    if (ttft !== null && ttft > 0 && ms !== null && ms > ttft && out !== null && out >= MIN_SPEED_COMPLETION_TOKENS) {
      group.speedSamples += 1;
      group.tokens += out;
      group.generatedMs += ms - ttft;
    }
    // Magpie reports `in` without the cached part (Anthropic convention).
    const cacheRead = finite(row.cache_read) ?? 0;
    const prompt = (finite(row.in) ?? 0) + cacheRead + (finite(row.cache_write) ?? 0);
    if (prompt >= LONG_PROMPT_TOKENS) {
      group.longPrompt += 1;
      if (cacheRead > 0) group.cachedPrompt += 1;
    }
  }
  const rows: RoutingObservation[] = [...groups].map(([model, group]) => ({
    accountId: MAGPIE_OBSERVATION_ACCOUNT,
    model,
    requests: group.requests,
    successes: group.successes,
    errors: group.errors,
    credentialErrors: group.credentialErrors,
    capacityErrors: group.capacityErrors,
    availabilityErrors: group.availabilityErrors,
    firstResponseSamples: group.firstCount,
    speedSamples: group.speedSamples,
    avgFirstResponseMs: group.firstCount > 0 ? group.firstSum / group.firstCount : null,
    tokensPerSecond: group.speedSamples > 0 && group.generatedMs > 0 ? (group.tokens * 1000) / group.generatedMs : null,
    lastUsedAt: group.lastUsedAt,
    longPromptSamples: group.longPrompt,
    cachedPromptSamples: group.cachedPrompt,
  })).sort((left, right) => (left.model < right.model ? -1 : left.model > right.model ? 1 : 0));
  return { available: true, rows, note: null };
}
