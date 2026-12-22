import type { EngineCandidate, EngineId } from "./engine-catalog.js";

interface ResponseEvents {
  destroyed?: boolean;
  once(event: "finish" | "close", listener: () => void): unknown;
  off(event: "finish" | "close", listener: () => void): unknown;
}

export interface GatewayLoadLease {
  update(engine: EngineId | null): void;
  release(): void;
}

const loadsByOwner = new WeakMap<object, Map<EngineId, number>>();

/** Exact counters, independent of the bounded workboard and free of request data. */
export function gatewayEngineLoad(owner: object, engine: EngineId): number {
  return loadsByOwner.get(owner)?.get(engine) ?? 0;
}

export function beginGatewayLoad(owner: object, response: ResponseEvents): GatewayLoadLease {
  let active: EngineId | null = null;
  let released = false;
  const update = (engine: EngineId | null): void => {
    if (released || active === engine) return;
    let loads = loadsByOwner.get(owner);
    if (!loads) {
      loads = new Map();
      loadsByOwner.set(owner, loads);
    }
    if (active) {
      const remaining = (loads.get(active) ?? 1) - 1;
      if (remaining > 0) loads.set(active, remaining);
      else loads.delete(active);
    }
    active = engine;
    if (engine) loads.set(engine, (loads.get(engine) ?? 0) + 1);
  };
  const release = (): void => {
    if (released) return;
    update(null);
    released = true;
    response.off("finish", release);
    response.off("close", release);
  };
  response.once("finish", release);
  response.once("close", release);
  if (response.destroyed) release();
  return {
    update(engine) {
      if (response.destroyed) release();
      else update(engine);
    },
    release,
  };
}

/** Rotate ties; prefer the least loaded eligible engine, including recovery debt. */
export function balanceGatewayCandidates(
  owner: object,
  candidates: EngineCandidate[],
  slot: number,
  loadAware: boolean,
  recoveryPenalty?: (candidate: EngineCandidate) => number,
): EngineCandidate[] {
  if (candidates.length === 0) return [];
  const start = slot % candidates.length;
  const ordered = [...candidates.slice(start), ...candidates.slice(0, start)];
  if (!loadAware) return ordered;
  const score = (candidate: EngineCandidate): number =>
    gatewayEngineLoad(owner, candidate.engine) + Math.max(0, Math.min(1, recoveryPenalty?.(candidate) ?? 0));
  let preferred = 0;
  for (let index = 1; index < ordered.length; index++) {
    if (score(ordered[index]!) < score(ordered[preferred]!)) preferred = index;
  }
  if (preferred === 0) return ordered;
  return [ordered[preferred]!, ...ordered.filter((_, index) => index !== preferred)];
}
