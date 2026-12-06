import type { SnowCheckinStatusRecord } from "./snow-checkin-managed.js";

export interface SnowCheckinRunnerOptions {
  dataDir: string;
  statusOnly?: boolean;
  onStatus?: (status: SnowCheckinStatusRecord) => void;
  onLog?: (message: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  requestIntervalMs?: number;
  databasePath?: string;
  masterKeyPath?: string;
  configOverride?: { baseUrl: string; accounts: Array<{ userId: number; label: string; accessToken: string; providerId?: string; engineAccountId?: string }> };
  persistStatuses?: boolean;
  baseUrlOverride?: string;
}

export function acquireSnowAccountMutationLock(dataDir: string): () => void;
export function acquireSnowCheckinLock(dataDir: string): () => void;
export function runSnowCheckinFromDatabase(options: SnowCheckinRunnerOptions): Promise<{ total: number; processed: number; failed: number; pending: number }>;
