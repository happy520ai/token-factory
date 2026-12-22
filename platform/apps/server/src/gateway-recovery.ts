import type { EngineId } from "./engine-catalog.js";

interface RecoveryState {
  until: number;
  failures: number;
  recovered: number;
  probeUntil: number;
}

/** In-memory circuit breaker with bounded exponential cooldown and gradual reclaim. */
export class EngineRecoveryTracker {
  private readonly states = new Map<string, RecoveryState>();

  constructor(
    private readonly cooldownMs = 60_000,
    private readonly maxCooldownMs = 10 * 60_000,
    private readonly successSteps = 3,
    private readonly maxEntries = 2048,
    private readonly probeTimeoutMs = 15 * 60_000,
  ) {}

  private identity(key: string, engine: EngineId): string {
    return `${key}|${engine}`;
  }

  noteFailure(key: string, engine: EngineId, now = Date.now()): void {
    const identity = this.identity(key, engine);
    const previous = this.states.get(identity);
    const failures = Math.min(8, (previous?.failures ?? 0) + 1);
    const cooldown = Math.min(this.cooldownMs * 2 ** (failures - 1), this.maxCooldownMs);
    this.states.set(identity, { until: now + cooldown, failures, recovered: 0, probeUntil: 0 });
    if (this.states.size > this.maxEntries) this.states.delete(this.states.keys().next().value!);
  }

  penalized(key: string, engine: EngineId, now = Date.now()): boolean {
    const state = this.states.get(this.identity(key, engine));
    return Boolean(state && (state.until > now || state.probeUntil > now));
  }

  /** Only one half-open probe per pair may be dispatched after cooldown. */
  beginProbe(key: string, engine: EngineId, now = Date.now()): boolean {
    const state = this.states.get(this.identity(key, engine));
    if (!state) return true;
    if (state.until > now || state.probeUntil > now) return false;
    state.probeUntil = now + this.probeTimeoutMs;
    return true;
  }

  releaseProbe(key: string, engine: EngineId): void {
    const state = this.states.get(this.identity(key, engine));
    if (state) state.probeUntil = 0;
  }

  /** 1 immediately after cooldown; each successful request lowers the penalty. */
  penalty(key: string, engine: EngineId, now = Date.now()): number {
    const state = this.states.get(this.identity(key, engine));
    if (!state) return 0;
    if (state.until > now || state.probeUntil > now) return 1;
    return Math.max(0, (this.successSteps - state.recovered) / this.successSteps);
  }

  noteSuccess(key: string, engine: EngineId, now = Date.now()): void {
    const identity = this.identity(key, engine);
    const state = this.states.get(identity);
    if (!state || state.until > now) return;
    const recovered = state.recovered + 1;
    if (recovered >= this.successSteps) this.states.delete(identity);
    else this.states.set(identity, { ...state, recovered, probeUntil: 0 });
  }
}
