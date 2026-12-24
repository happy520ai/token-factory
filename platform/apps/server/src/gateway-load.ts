import type { EngineCandidate, EngineId } from "./engine-catalog.js";

interface ResponseEvents {
  destroyed?: boolean;
  once(event: "finish" | "close", listener: () => void): unknown;
  off(event: "finish" | "close", listener: () => void): unknown;
}

export interface GatewayLoadLease {
  /** Register the current upstream engine and, when supplied, exact model. */
  update(engine: EngineId | null, model?: string): void;
  release(): void;
}

interface LoadState {
  engines: Map<EngineId, number>;
  candidates: Map<string, number>;
}

const loadsByOwner = new WeakMap<object, LoadState>();

/** Exact engine counters, independent of the bounded workboard and free of request data. */
export function gatewayEngineLoad(owner: object, engine: EngineId): number {
  return loadsByOwner.get(owner)?.engines.get(engine) ?? 0;
}

/** Exact engine/model counters used by smart-route scoring. */
export function gatewayCandidateLoad(owner: object, candidate: EngineCandidate): number {
  return loadsByOwner.get(owner)?.candidates.get(candidateKey(candidate)) ?? 0;
}

function candidateKey(candidate: EngineCandidate): string {
  return `${candidate.engine}/${candidate.model}`;
}

export function beginGatewayLoad(owner: object, response: ResponseEvents): GatewayLoadLease {
  let active: EngineId | null = null;
  let activeModel: string | null = null;
  let released = false;
  const update = (engine: EngineId | null, model?: string): void => {
    const normalizedModel = model?.trim() || null;
    if (released || (active === engine && activeModel === normalizedModel)) return;
    let state = loadsByOwner.get(owner);
    if (!state) {
      state = { engines: new Map(), candidates: new Map() };
      loadsByOwner.set(owner, state);
    }
    if (active) {
      const remaining = (state.engines.get(active) ?? 1) - 1;
      if (remaining > 0) state.engines.set(active, remaining);
      else state.engines.delete(active);
    }
    if (active && activeModel) {
      const key = `${active}/${activeModel}`;
      const remaining = (state.candidates.get(key) ?? 1) - 1;
      if (remaining > 0) state.candidates.set(key, remaining);
      else state.candidates.delete(key);
    }
    active = engine;
    activeModel = engine ? normalizedModel : null;
    if (engine) state.engines.set(engine, (state.engines.get(engine) ?? 0) + 1);
    if (engine && activeModel) {
      const key = `${engine}/${activeModel}`;
      state.candidates.set(key, (state.candidates.get(key) ?? 0) + 1);
    }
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
    update(engine, model) {
      if (response.destroyed) release();
      else update(engine, model);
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
