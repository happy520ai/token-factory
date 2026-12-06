import { useEffect, useState } from "react";
import type { WorkBoardEngine, WorkBoardRequest, WorkBoardSnapshot, WorkBoardStatusFilter } from "./api.js";

export interface LiveGatewayUpdate {
  sequence: number;
  kind: "started" | "updated" | "finished";
  at: number;
  request: WorkBoardRequest;
}

export interface LiveStreamFilters {
  engine: "all" | WorkBoardEngine;
  model: string;
  accountId: string;
  status: WorkBoardStatusFilter;
}

function scoped(request: WorkBoardRequest, filters: LiveStreamFilters): boolean {
  return (filters.engine === "all" || request.engine === filters.engine)
    && (!filters.model || request.model === filters.model)
    && (!filters.accountId || request.accountId === filters.accountId);
}

function matches(request: WorkBoardRequest, filters: LiveStreamFilters): boolean {
  return scoped(request, filters) && (filters.status === "all" || request.state === filters.status);
}

/** Local UI merge only; never infer token usage, account ownership or request speed. */
export function mergeLiveGatewayUpdate(
  snapshot: WorkBoardSnapshot | null,
  update: LiveGatewayUpdate,
  filters: LiveStreamFilters,
  previousOverride?: WorkBoardRequest | null,
): WorkBoardSnapshot | null {
  if (!snapshot) return null;
  const incoming = update.request;
  const items = [...snapshot.requests.items];
  const index = items.findIndex((request) => request.source === incoming.source && request.id === incoming.id);
  const previous = index < 0 ? previousOverride ?? null : items[index];
  const included = matches(incoming, filters);
  const previousIncluded = previous ? matches(previous, filters) : false;
  const incomingTerminal = update.kind === "finished";
  const incomingScoped = scoped(incoming, filters);
  const contributes = incomingScoped && incomingTerminal;
  const previousCounted = previous !== null && previous !== undefined && scoped(previous, filters);
  if (index < 0) {
    if (included) items.unshift(incoming);
  } else if (included) {
    items[index] = incoming;
  } else {
    items.splice(index, 1);
  }
  const activeDelta = previous
    ? (previousIncluded && previous.state === "active" && incoming.state !== "active" ? -1 : 0)
      + (included && previous.state !== "active" && incoming.state === "active" ? 1 : 0)
    : (included && incoming.state === "active" ? 1 : 0);
  const requestDelta = (incomingScoped && incomingTerminal && !previousCounted ? 1 : 0)
    - (previousCounted && !incomingScoped ? 1 : 0);
  const errorDelta = contributes && incoming.state === "error" && previous?.state !== "error" ? 1 : 0;
  const successDelta = contributes && incoming.state === "success" && previous?.state !== "success" ? 1 : 0;
  const previousTokens = previous?.totalTokens;
  const nextTokens = incoming.totalTokens;
  const tokenDelta = incomingScoped && nextTokens !== null && nextTokens !== undefined
    ? nextTokens - (previous && scoped(previous, filters) ? previousTokens ?? 0 : 0)
    : 0;
  const outputDelta = incomingScoped && incoming.outputTokens !== null && incoming.outputTokens !== undefined
    ? incoming.outputTokens - (previous && scoped(previous, filters) ? previous.outputTokens ?? 0 : 0)
    : 0;
  const cacheDelta = incomingScoped && incoming.cacheReadTokens !== null && incoming.cacheReadTokens !== undefined
    ? incoming.cacheReadTokens - (previous && scoped(previous, filters) ? previous.cacheReadTokens ?? 0 : 0)
    : 0;
  const inputDelta = incomingScoped && incoming.inputTokens !== null && incoming.inputTokens !== undefined
    ? incoming.inputTokens - (previous && scoped(previous, filters) ? previous.inputTokens ?? 0 : 0)
    : 0;
  return {
    ...snapshot,
    generatedAt: Math.max(snapshot.generatedAt, update.at),
    summary: {
      ...snapshot.summary,
      active: Math.max(0, snapshot.summary.active + activeDelta),
      requests: Math.max(0, snapshot.summary.requests + requestDelta),
      errors: Math.max(0, snapshot.summary.errors + errorDelta),
      successes: Math.max(0, (snapshot.summary.successes ?? 0) + successDelta),
      successRate: (() => {
        const successes = Math.max(0, (snapshot.summary.successes ?? 0) + successDelta);
        const errors = Math.max(0, snapshot.summary.errors + errorDelta);
        return successes + errors > 0 ? successes / (successes + errors) : null;
      })(),
      inputTokens: snapshot.summary.inputTokens === null || snapshot.summary.inputTokens === undefined
        ? incoming.inputTokens === null ? null : inputDelta
        : snapshot.summary.inputTokens + inputDelta,
      cacheReadTokens: snapshot.summary.cacheReadTokens === null || snapshot.summary.cacheReadTokens === undefined
        ? incoming.cacheReadTokens === null ? null : cacheDelta
        : snapshot.summary.cacheReadTokens + cacheDelta,
      outputTokens: snapshot.summary.outputTokens === null || snapshot.summary.outputTokens === undefined
        ? incoming.outputTokens === null ? null : outputDelta
        : snapshot.summary.outputTokens + outputDelta,
      totalTokens: snapshot.summary.totalTokens === null || snapshot.summary.totalTokens === undefined
        ? nextTokens === null || nextTokens === undefined ? null : tokenDelta
        : snapshot.summary.totalTokens + tokenDelta,
      measuredUsageRequests: Math.max(0, (snapshot.summary.measuredUsageRequests ?? 0)
        + (contributes && nextTokens !== null && nextTokens !== undefined && (!previous || !scoped(previous, filters) || previousTokens === null || previousTokens === undefined) ? 1 : 0)),
      missingUsageRequests: Math.max(0, (snapshot.summary.missingUsageRequests ?? 0)
        + (contributes && (nextTokens === null || nextTokens === undefined) ? 1 : 0)),

    },
    requests: { ...snapshot.requests, items },
  };
}

export function useWorkBoardLiveStream(
  setSnapshot: (update: (current: WorkBoardSnapshot | null) => WorkBoardSnapshot | null) => void,
  filters: LiveStreamFilters,
  enabled: boolean,
  onFinished?: () => void,
): "connecting" | "live" | "fallback" {
  const [state, setState] = useState<"connecting" | "live" | "fallback">("connecting");
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") { setState("fallback"); return; }
    let latest = 0;
    let closed = false;
    const known = new Map<string, WorkBoardRequest>();
    const rowKey = (request: WorkBoardRequest) => `${request.source}:${request.id}`;
    setState("connecting");
    const source = new EventSource("/api/workboard/live/stream");
    const receive = (event: MessageEvent<string>) => {
      if (closed) return;
      const update = JSON.parse(event.data) as LiveGatewayUpdate;
      if (update.sequence <= latest) return;
      latest = update.sequence;
      const key = rowKey(update.request);
      const previous = known.get(key) ?? null;
      known.set(key, update.request);
      if (known.size > 2_000) known.delete(known.keys().next().value as string);
      setSnapshot((current) => mergeLiveGatewayUpdate(current, update, filters, previous));
      if (update.kind === "finished") onFinished?.();
    };
    source.onopen = () => { if (!closed) setState("live"); };
    source.onerror = () => { if (!closed) setState("fallback"); };
    source.addEventListener("started", receive);
    source.addEventListener("updated", receive);
    source.addEventListener("finished", receive);
    return () => { closed = true; source.close(); };
  }, [setSnapshot, filters.engine, filters.model, filters.accountId, filters.status, enabled, onFinished]);
  return state;
}
