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

function matches(request: WorkBoardRequest, filters: LiveStreamFilters): boolean {
  return (filters.engine === "all" || request.engine === filters.engine)
    && (!filters.model || request.model === filters.model)
    && (!filters.accountId || request.accountId === filters.accountId)
    && (filters.status === "all" || request.state === filters.status);
}

/** Local UI merge only; never infer token usage, account ownership or request speed. */
export function mergeLiveGatewayUpdate(
  snapshot: WorkBoardSnapshot | null,
  update: LiveGatewayUpdate,
  filters: LiveStreamFilters,
): WorkBoardSnapshot | null {
  if (!snapshot) return null;
  const incoming = update.request;
  const items = [...snapshot.requests.items];
  const index = items.findIndex((request) => request.source === incoming.source && request.id === incoming.id);
  const previous = index < 0 ? null : items[index];
  const included = matches(incoming, filters);
  if (index < 0) {
    if (included) items.unshift(incoming);
  } else if (included) {
    items[index] = incoming;
  } else {
    items.splice(index, 1);
  }
  const activeDelta = previous?.state === "active" && incoming.state !== "active"
    ? -1
    : previous ? 0 : included && incoming.state === "active" ? 1 : 0;
  return {
    ...snapshot,
    generatedAt: Math.max(snapshot.generatedAt, update.at),
    summary: { ...snapshot.summary, active: Math.max(0, snapshot.summary.active + activeDelta) },
    requests: { ...snapshot.requests, items },
  };
}

export function useWorkBoardLiveStream(
  setSnapshot: (update: (current: WorkBoardSnapshot | null) => WorkBoardSnapshot | null) => void,
  filters: LiveStreamFilters,
  enabled: boolean,
): "connecting" | "live" | "fallback" {
  const [state, setState] = useState<"connecting" | "live" | "fallback">("connecting");
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") { setState("fallback"); return; }
    let latest = 0;
    let closed = false;
    setState("connecting");
    const source = new EventSource("/api/workboard/live/stream");
    const receive = (event: MessageEvent<string>) => {
      if (closed) return;
      const update = JSON.parse(event.data) as LiveGatewayUpdate;
      if (update.sequence <= latest) return;
      latest = update.sequence;
      setSnapshot((current) => mergeLiveGatewayUpdate(current, update, filters));
    };
    source.onopen = () => { if (!closed) setState("live"); };
    source.onerror = () => { if (!closed) setState("fallback"); };
    source.addEventListener("started", receive);
    source.addEventListener("updated", receive);
    source.addEventListener("finished", receive);
    return () => { closed = true; source.close(); };
  }, [setSnapshot, filters.engine, filters.model, filters.accountId, filters.status, enabled]);
  return state;
}
