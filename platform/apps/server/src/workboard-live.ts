import type { EngineId } from "./engine-catalog.js";
import type { GatewayTokenUsage } from "./gateway-usage.js";

export interface LiveGatewayRequest {
  id: string;
  source: "live";
  ts: number;
  engine: EngineId | "unknown";
  provider: null;
  accountId: null;
  accountName: null;
  model: string;
  upstreamModel: string | null;
  status: number | null;
  state: "active" | "success" | "error" | "unknown";
  ms: number;
  ttftMs: null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheReadTokens: number | null;
  tokensPerSecond: null;
  attempts: null;
  error: null;
  stream: boolean;
}

interface ResponseEvents {
  statusCode?: number;
  once(event: "finish" | "close", listener: () => void): unknown;
  off(event: "finish" | "close", listener: () => void): unknown;
}

const MAX_LIVE_REQUESTS = 1_000;
const MAX_LIVE_LISTENERS = 64;
const liveByOwner = new WeakMap<object, Map<string, LiveGatewayRequest>>();
const listenersByOwner = new WeakMap<object, Set<(update: LiveGatewayUpdate) => void>>();
let sequence = 0;
let eventSequence = 0;

export interface LiveGatewayUpdate {
  sequence: number;
  kind: "started" | "updated" | "finished";
  at: number;
  request: LiveGatewayRequest;
}

function publish(owner: object, kind: LiveGatewayUpdate["kind"], request: LiveGatewayRequest): void {
  const listeners = listenersByOwner.get(owner);
  if (!listeners?.size) return;
  const update = { sequence: ++eventSequence, kind, at: Date.now(), request: { ...request } };
  for (const listener of listeners) listener(update);
}

/** Metadata only. The stream is bounded per dashboard subscriber and never replays payloads. */
export function subscribeGatewayLive(owner: object, listener: (update: LiveGatewayUpdate) => void): () => void {
  let listeners = listenersByOwner.get(owner);
  if (!listeners) {
    listeners = new Set();
    listenersByOwner.set(owner, listeners);
  }
  if (listeners.size >= MAX_LIVE_LISTENERS) throw new Error("live subscriber limit reached");
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Metadata only: never retain request bodies, headers, tokens or generated text. */
export function beginLiveGatewayRequest(
  owner: object,
  response: ResponseEvents,
  input: { model: string; stream: boolean; ts?: number },
): { update(engine: EngineId, upstreamModel: string): void; usage(value: GatewayTokenUsage): void } {
  let live = liveByOwner.get(owner);
  if (!live) {
    live = new Map();
    liveByOwner.set(owner, live);
  }
  const id = `live:${++sequence}`;
  const row: LiveGatewayRequest = {
    id,
    source: "live",
    ts: input.ts ?? Date.now(),
    engine: "unknown",
    provider: null,
    accountId: null,
    accountName: null,
    model: input.model.slice(0, 256),
    upstreamModel: null,
    status: null,
    state: "active",
    ms: 0,
    ttftMs: null,
    inputTokens: null,
    cacheReadTokens: null,
    outputTokens: null,
    totalTokens: null,
    tokensPerSecond: null,
    attempts: null,
    error: null,
    stream: input.stream,
  };
  // Keep memory bounded even if clients leave long-lived streams open.
  if (live.size >= MAX_LIVE_REQUESTS) return { update() {}, usage() {} };
  live.set(id, row);
  publish(owner, "started", row);
  let completed = false;
  const done = (): void => {
    if (completed) return;
    completed = true;
    row.ms = Math.max(0, Date.now() - row.ts);
    row.status = typeof response.statusCode === "number" ? response.statusCode : null;
    row.state = row.status === null ? "unknown" : row.status >= 400 ? "error" : "success";
    publish(owner, "finished", row);
    live.delete(id);
    response.off("finish", done);
    response.off("close", done);
  };
  response.once("finish", done);
  response.once("close", done);
  return {
    update(engine, upstreamModel) {
      row.engine = engine;
      row.upstreamModel = upstreamModel.slice(0, 256);
      publish(owner, "updated", row);
    },
    usage(value) {
      row.inputTokens = value.inputTokens;
      row.cacheReadTokens = value.cacheReadTokens;
      row.outputTokens = value.outputTokens;
      row.totalTokens = value.totalTokens;
      publish(owner, "updated", row);
    },
  };
}

export function liveGatewayRequests(owner: object, now = Date.now()): LiveGatewayRequest[] {
  const live = liveByOwner.get(owner);
  if (!live) return [];
  return [...live.values()].map((row) => ({ ...row, ms: Math.max(0, now - row.ts) }));
}

export const liveGatewayRequestLimit = MAX_LIVE_REQUESTS;
