export interface QuworkEngineResponse {
  status: number;
  body: unknown;
}
export type QuworkEngine = (path: string, init?: RequestInit) => Promise<QuworkEngineResponse>;
export interface QuworkPoolResult {
  providerId: string;
  accountId: string;
  provider: Record<string, unknown>;
  created: boolean;
  accountCreated: boolean;
  tokenSynced: boolean;
  action: string;
}
export function identityHashFor(userId: number | string): string;
export function readQuWorkToken(path?: string): {
  llmToken: string;
  accessToken: string;
  expiresAt: number | string | null;
  userId: number | string;
};
export function syncQuWorkAccount(engine: QuworkEngine, input: {
  llmToken: string;
  identityHash: string;
  friendlyName?: string;
  adoptAccountId?: string | null;
  dryRun?: false;
}): Promise<QuworkPoolResult>;
export function syncModels(engine: QuworkEngine, provider: Record<string, unknown>): Promise<unknown>;
