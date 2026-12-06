import { randomUUID } from "node:crypto";
import type { SecretBox, Store } from "@coding-hub/core";
import { MaiaClient, MaiaSessionStore, type MaiaClientOptions, type MaiaSession } from "@coding-hub/engines";

const SETTINGS_KEY = "maia:accounts:v1";
const REFRESH_MARGIN_MS = 60_000;
const TOKEN_REFRESH_TIMEOUT_MS = 15_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface StoredAccount {
  id: string;
  label: string;
  workspaceId: string;
  userId: string;
  encryptedRefreshToken: string;
  baseUrl: string;
  expiresAt: number;
}

type PersistedAccount = StoredAccount & { accessToken: string };

interface PersistedSettings {
  anonKey: string;
  accounts: StoredAccount[];
}

interface AuthResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  expires_at?: unknown;
  user?: { id?: unknown; email?: unknown };
}

export interface MaiaAccountSummary {
  id: string;
  label: string;
  workspaceId: string;
  userId: string;
  email?: string;
  connected: boolean;
  expiresAt: number;
  lastError?: string;
}

export interface MaiaAuthOptions {
  settingsUrl?: string;
  authUrl?: string;
  coreUrl?: string;
  fetch?: typeof globalThis.fetch;
  clientOptions?: MaiaClientOptions;
}

/**
 * Admin-owned MAIA account manager. Supabase email credentials are used only
 * for the ordinary GoTrue password grant; refresh tokens are AES-GCM encrypted
 * with the platform SecretBox, access tokens remain in memory, and the model
 * gateway clients never see either upstream credential. This is password-login
 * automation for the account owner, not an OAuth/API-key bypass.
 */
export class MaiaAuthManager {
  private readonly request: typeof globalThis.fetch;
  private readonly settingsUrl: string;
  private readonly authUrl: string;
  private readonly coreUrl: string;
  private readonly accounts = new Map<string, PersistedAccount>();
  private readonly clients = new Map<string, MaiaClient>();
  private readonly refreshTimers = new Map<string, NodeJS.Timeout>();
  private readonly failures = new Map<string, string>();
  private clientOptions: MaiaClientOptions = {};
  private anonKey = "";
  private disposed = false;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly secrets: SecretBox,
    private readonly sessions: MaiaSessionStore,
    options: MaiaAuthOptions = {},
  ) {
    this.settingsUrl = options.settingsUrl ?? "https://app.getmaia.ai/";
    this.authUrl = options.authUrl ?? "https://sb.getmaia.ai";
    this.coreUrl = options.coreUrl ?? "https://core.getmaia.ai";
    this.request = options.fetch ?? globalThis.fetch;
    this.clientOptions = options.clientOptions ?? {};
    this.loadPersisted();
  }

  private initialized = false;

  setClientOptions(options: MaiaClientOptions): void {
    this.clientOptions = options;
    for (const account of this.accounts.values()) {
      if (account.accessToken) this.installClient(account);
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.restoreAccounts();
  }

  async discoverAnonKey(signal?: AbortSignal): Promise<string> {
    if (this.anonKey) return this.anonKey;
    const response = await this.request(this.settingsUrl, {
      headers: { accept: "text/html" },
      signal: signal ?? AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`MAIA app config returned HTTP ${response.status}`);
    const html = await response.text();
    const match = /ANON_KEY\\?":\\?"([^"\\]+)\\?"/.exec(html);
    if (!match?.[1]) throw new Error("Could not discover MAIA Supabase anon key from the app configuration");
    this.anonKey = match[1];
    await this.persist();
    return this.anonKey;
  }

  async login(input: { id?: string; label?: string; email: string; password: string; workspaceId: string; signal?: AbortSignal }): Promise<MaiaAccountSummary> {
    if (this.disposed) throw new Error("MAIA account manager is closed");
    if (!input.email.trim() || !input.password) throw new Error("MAIA email and password are required");
    const anonKey = await this.discoverAnonKey(input.signal);
    const response = await this.request(`${this.authUrl.replace(/\/$/, "")}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: anonKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ email: input.email.trim(), password: input.password }),
      signal: input.signal ?? AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS),
    });
    const auth = await response.json().catch(() => ({})) as AuthResponse & { msg?: unknown; message?: unknown };
    if (!response.ok) {
      const message = typeof auth.msg === "string" ? auth.msg : typeof auth.message === "string" ? auth.message : `HTTP ${response.status}`;
      throw new Error(`MAIA login rejected credentials: ${message}`);
    }
    const token = this.readTokens(auth);
    const userId = typeof auth.user?.id === "string" ? auth.user.id : "";
    if (!UUID.test(userId)) throw new Error("MAIA login response did not contain a valid user id");

    const workspaceId = input.workspaceId;
    if (!UUID.test(workspaceId)) throw new Error("A valid MAIA workspace id is required");
    await this.validateWorkspace(workspaceId, token.accessToken, input.signal);

    const id = input.id?.trim() || userId;
    const label = input.label?.trim() || (typeof auth.user?.email === "string" ? auth.user.email : input.email.trim());
    const record: PersistedAccount = {
      id,
      label,
      workspaceId,
      userId,
      encryptedRefreshToken: this.secrets.encrypt(token.refreshToken),
      baseUrl: this.clientOptions.baseUrl ?? "https://core.getmaia.ai",
      expiresAt: token.expiresAt,
      accessToken: token.accessToken,
    };
    this.accounts.set(id, record);
    this.failures.delete(id);
    this.installClient(record);
    await this.persist();
    this.scheduleRefresh(record);
    return this.summary(record);
  }

  async refresh(id: string, signal?: AbortSignal): Promise<MaiaAccountSummary> {
    const account = this.accounts.get(id);
    if (!account) throw new Error(`No MAIA account registered as ${id}`);
    const refreshToken = this.secrets.decrypt(account.encryptedRefreshToken);
    const response = await this.request(`${this.authUrl.replace(/\/$/, "")}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: await this.discoverAnonKey(signal), "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: signal ?? AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS),
    });
    const auth = await response.json().catch(() => ({})) as AuthResponse & { msg?: unknown; message?: unknown };
    if (!response.ok) {
      const message = typeof auth.msg === "string" ? auth.msg : typeof auth.message === "string" ? auth.message : `HTTP ${response.status}`;
      this.failures.set(id, `MAIA refresh failed: ${message}`);
      throw new Error(`MAIA refresh failed: ${message}`);
    }
    const token = this.readTokens(auth);
    const updated: PersistedAccount = {
      ...account,
      encryptedRefreshToken: this.secrets.encrypt(token.refreshToken),
      expiresAt: token.expiresAt,
      accessToken: token.accessToken,
    };
    this.accounts.set(id, updated);
    this.failures.delete(id);
    this.installClient(updated);
    await this.persist();
    this.scheduleRefresh(updated);
    return this.summary(updated);
  }

  list(): MaiaAccountSummary[] {
    return [...this.accounts.values()].map((account) => this.summary(account));
  }

  async delete(id: string): Promise<boolean> {
    const existed = this.accounts.delete(id);
    this.clients.delete(id);
    this.sessions.delete(id);
    const timer = this.refreshTimers.get(id);
    if (timer) clearTimeout(timer);
    this.refreshTimers.delete(id);
    this.failures.delete(id);
    if (existed) await this.persist();
    return existed;
  }

  /** Retry accounts whose automatic refresh previously failed. */
  async refreshDue(signal?: AbortSignal): Promise<void> {
    for (const account of this.accounts.values()) {
      if (account.expiresAt <= Date.now() + REFRESH_MARGIN_MS) {
        await this.refresh(account.id, signal).catch(() => undefined);
      }
    }
  }

  close(): void {
    this.disposed = true;
    for (const timer of this.refreshTimers.values()) clearTimeout(timer);
    this.refreshTimers.clear();
    this.clients.clear();
    for (const account of this.accounts.values()) this.sessions.delete(account.id);
  }

  private async validateWorkspace(workspaceId: string, accessToken: string, signal?: AbortSignal): Promise<void> {
    const response = await this.request(`${this.coreUrl.replace(/\/$/, "")}/workspaces/${encodeURIComponent(workspaceId)}/me`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: signal ?? AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`MAIA workspace validation failed (HTTP ${response.status})`);
    const body = await response.json().catch(() => null) as unknown;
    if (!isRecord(body)) throw new Error("MAIA workspace validation returned an invalid response");
  }

  private readTokens(auth: AuthResponse): { accessToken: string; refreshToken: string; expiresAt: number } {
    const accessToken = typeof auth.access_token === "string" ? auth.access_token : "";
    const refreshToken = typeof auth.refresh_token === "string" ? auth.refresh_token : "";
    const expiresIn = typeof auth.expires_in === "number" ? auth.expires_in : 3600;
    const expiresAt = typeof auth.expires_at === "number" ? auth.expires_at * 1000 : Date.now() + expiresIn * 1000;
    if (!accessToken || !refreshToken || !Number.isFinite(expiresAt)) throw new Error("MAIA auth response did not include access_token, refresh_token and expiry");
    return { accessToken, refreshToken, expiresAt };
  }

  private installClient(account: PersistedAccount): void {
    const session: MaiaSession = { accessToken: account.accessToken, workspaceId: account.workspaceId, userId: account.userId };
    this.sessions.set(account.id, session, {
      ...this.clientOptions,
      baseUrl: account.baseUrl,
      label: account.label,
    });
    this.clients.set(account.id, this.sessions.get(account.id)!);
  }

  private scheduleRefresh(account: PersistedAccount): void {
    const old = this.refreshTimers.get(account.id);
    if (old) clearTimeout(old);
    const delay = Math.max(1000, account.expiresAt - Date.now() - REFRESH_MARGIN_MS);
    const timer = setTimeout(() => {
      void this.refresh(account.id).catch(() => {
        const current = this.accounts.get(account.id);
        if (current) this.scheduleRetry(current);
      });
    }, Math.min(delay, 2_147_000_000));
    timer.unref?.();
    this.refreshTimers.set(account.id, timer);
  }

  private scheduleRetry(account: PersistedAccount): void {
    const old = this.refreshTimers.get(account.id);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      void this.refresh(account.id).catch(() => {
        const current = this.accounts.get(account.id);
        if (current) this.scheduleRetry(current);
      });
    }, 30_000);
    timer.unref?.();
    this.refreshTimers.set(account.id, timer);
  }

  private summary(account: PersistedAccount): MaiaAccountSummary {
    return {
      id: account.id,
      label: account.label,
      workspaceId: account.workspaceId,
      userId: account.userId,
      connected: account.expiresAt > Date.now(),
      expiresAt: account.expiresAt,
      ...(this.failures.has(account.id) ? { lastError: this.failures.get(account.id)! } : {}),
    };
  }

  private loadPersisted(): void {
    const raw = this.store.kvGet(SETTINGS_KEY);
    if (!raw) return;
    let parsed: PersistedSettings;
    try { parsed = JSON.parse(this.secrets.decrypt(raw)) as PersistedSettings; }
    catch { this.store.kvSet(SETTINGS_KEY, ""); return; }
    this.anonKey = typeof parsed.anonKey === "string" ? parsed.anonKey : "";
    for (const account of Array.isArray(parsed.accounts) ? parsed.accounts : []) {
      if (!account || !UUID.test(account.workspaceId) || !UUID.test(account.userId) || !account.id || !account.encryptedRefreshToken) continue;
      this.accounts.set(account.id, { ...account, accessToken: "" });
    }
  }

  private async restoreAccounts(): Promise<void> {
    for (const account of [...this.accounts.values()]) {
      try {
        await this.refresh(account.id);
      } catch (error) {
        this.failures.set(account.id, (error as Error).message);
      }
    }
  }

  private async persist(): Promise<void> {
    const snapshot: PersistedSettings = {
      anonKey: this.anonKey,
      accounts: [...this.accounts.values()].map(({ accessToken: _accessToken, ...account }) => account),
    };
    const envelope = this.secrets.encrypt(JSON.stringify(snapshot));
    this.saveChain = this.saveChain.then(() => { this.store.kvSet(SETTINGS_KEY, envelope); });
    await this.saveChain;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
