import type { EngineAdapter } from "@coding-hub/engines";
import type { Logger } from "./logger.js";
import { normalizeAccounts } from "@coding-hub/engines";
import type { Store } from "./store.js";

/** Polls both engines and writes a display-only merged snapshot into SQLite. */
export class Aggregator {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly store: Store,
    private readonly adapters: EngineAdapter[],
    private readonly logger: Logger,
    private readonly intervalMs = 15_000,
  ) {}

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await Promise.all(this.adapters.map((adapter) => this.syncEngine(adapter)));
    } finally {
      this.running = false;
    }
  }

  private async syncEngine(adapter: EngineAdapter): Promise<void> {
    const [accounts, usage, quotas] = await Promise.allSettled([
      adapter.accounts(),
      adapter.usage(),
      adapter.quotas(),
    ]);
    if (accounts.status === "fulfilled") {
      // An engine that answered with an empty list really has no accounts:
      // replacing the snapshot clears accounts removed in its native panel.
      this.store.replaceAccounts(adapter.id, normalizeAccounts(adapter.id, accounts.value));
    } else {
      this.logger.warn("aggregator", `${adapter.id} accounts: ${(accounts.reason as Error).message}`);
    }
    if (quotas.status === "fulfilled") {
      // An engine that answered with an empty list really has no quota cards:
      // replacing the snapshot clears accounts removed in its native panel.
      this.store.kvSetJson(`quotas:${adapter.id}`, {
        updatedAt: Date.now(),
        items: quotas.value.map((quota) => ({ ...quota, engine: adapter.id })),
      });
    } else {
      this.logger.warn("aggregator", `${adapter.id} quotas: ${(quotas.reason as Error).message}`);
    }
    if (usage.status === "fulfilled" && usage.value) {
      const value = usage.value;
      for (const day of value.daily) this.store.upsertUsageDaily(day);
      this.store.kvSetJson(`summary:${adapter.id}`, {
        requests: value.requests,
        successes: value.successes,
        tokens: value.tokens,
        cacheHitTokens: value.cacheHitTokens,
        updatedAt: Date.now(),
      });
    } else if (usage.status === "rejected") {
      this.logger.warn("aggregator", `${adapter.id} usage: ${(usage.reason as Error).message}`);
    }
  }
}
