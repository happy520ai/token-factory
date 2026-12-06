import { existsSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { Store, SecretBox } from "@coding-hub/core";
import { acquireSnowAccountMutationLock } from "./snow-checkin-storage.mjs";

export const SNOW_ACCOUNT_KEY = "snow_checkin_accounts";
export const SNOW_STATUS_KEY = "snow_checkin_status";
const ACCOUNT_LIMIT = 50;
const ACCESS_TOKEN_MAX = 4096;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export interface SnowCheckinRecord {
  id: string;
  userId: number;
  label: string;
  envelope: string;
  providerId: string;
  engineAccountId: string;
  createdAt: number;
}
export interface SnowCheckinStatusRecord {
  userId: number;
  status: "pending" | "checked_in" | "claimed" | "error";
  checkinDate: string;
  checkedAt: number;
  lastError: string | null;
}

export class SnowCheckinManaged {
  constructor(
    private readonly store: Store,
    private readonly secrets: SecretBox,
    private readonly runnerLockPath: string,
    private readonly now: () => number = Date.now,
  ) {}

  private mutate<T>(operation: () => T): T {
    const release = acquireSnowAccountMutationLock(dirname(this.runnerLockPath));
    try { return operation(); } finally { release(); }
  }

  private async mutateAsync<T>(operation: () => Promise<T>): Promise<T> {
    const release = acquireSnowAccountMutationLock(dirname(this.runnerLockPath));
    try { return await operation(); } finally { release(); }
  }

  private parseRows(value: unknown): SnowCheckinRecord[] {
    if (!Array.isArray(value) || value.length > ACCOUNT_LIMIT || value.some((row) => {
      if (!isObject(row)) return true;
      return typeof row.userId !== "number" || !Number.isSafeInteger(row.userId) || row.userId <= 0 ||
        typeof row.id !== "string" || typeof row.label !== "string" || typeof row.envelope !== "string" ||
        typeof row.providerId !== "string" || typeof row.engineAccountId !== "string" ||
        typeof row.createdAt !== "number" || !Number.isFinite(row.createdAt);
    })) throw new Error("Snow managed account records are malformed");

    const seen = new Set<number>();
    for (const row of value as SnowCheckinRecord[]) {
      if (seen.has(row.userId)) throw new Error("Snow managed account IDs are duplicated");
      seen.add(row.userId);
      this.secrets.decrypt(row.envelope);
    }
    return value as SnowCheckinRecord[];
  }

  private writeRows(rows: SnowCheckinRecord[]): void {
    this.store.kvSet(SNOW_ACCOUNT_KEY, this.secrets.encrypt(JSON.stringify(this.parseRows(rows))));
  }

  private rows(): SnowCheckinRecord[] {
    const raw = this.store.kvGet(SNOW_ACCOUNT_KEY);
    if (!raw) return [];
    let decoded: unknown;
    try { decoded = JSON.parse(this.secrets.decrypt(raw)); }
    catch { throw new Error("Snow account database could not decrypt the credential list"); }
    return this.parseRows(decoded);
  }

  private statuses(): SnowCheckinStatusRecord[] {
    const raw = this.store.kvGet(SNOW_STATUS_KEY);
    if (!raw) return [];
    try {
      const rows: unknown = JSON.parse(this.secrets.decrypt(raw));
      if (!Array.isArray(rows) || rows.some((row) => !isObject(row) || !Number.isSafeInteger(row.userId) ||
          !["pending", "checked_in", "claimed", "error"].includes(String(row.status)) ||
          typeof row.checkinDate !== "string" || typeof row.checkedAt !== "number" ||
          (row.lastError !== null && typeof row.lastError !== "string"))) throw new Error();
      return rows as SnowCheckinStatusRecord[];
    } catch { throw new Error("Snow check-in status database could not be decrypted"); }
  }

  list() {
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(this.now()));
    const states = new Map(this.statuses().map((row) => [row.userId, row]));
    return this.rows().map((row) => {
      const status = states.get(row.userId);
      return {
        userId: row.userId,
        label: row.label,
        hasAccessToken: true as const,
        providerId: row.providerId,
        engineAccountId: row.engineAccountId,
        checkinStatus: status?.status ?? "pending" as const,
        checkedInToday: status?.checkinDate === today && (status.status === "checked_in" || status.status === "claimed"),
        checkinDate: status?.checkinDate ?? null,
        checkedAt: status?.checkedAt ?? null,
        lastError: status?.lastError ?? null,
        createdAt: row.createdAt,
      };
    });
  }

  credentials() {
    return this.rows().map((row) => ({
      userId: row.userId,
      label: row.label,
      accessToken: this.secrets.decrypt(row.envelope),
      providerId: row.providerId,
      engineAccountId: row.engineAccountId,
    }));
  }

  recordStatus(record: SnowCheckinStatusRecord): void {
    const rows = this.statuses().filter((row) => row.userId !== record.userId);
    this.store.kvSet(SNOW_STATUS_KEY, this.secrets.encrypt(JSON.stringify([...rows, record])));
  }

  add(input: {
    userId: number;
    label: string;
    accessToken: string;
    providerId: string;
    engineAccountId: string;
    allowExistingUnlinked?: boolean;
  }) {
    return this.mutate(() => {
    if (!Number.isSafeInteger(input.userId) || input.userId <= 0) throw new Error("Snow userId must be a positive integer");
    const label = input.label.trim().replace(/[\r\n\t]/g, " ");
    if (!label || label.length > 48) throw new Error("Snow account label must contain 1 to 48 characters");
    if (typeof input.accessToken !== "string" || !input.accessToken.trim() || input.accessToken.length > ACCESS_TOKEN_MAX) {
      throw new Error("Snow access token is invalid");
    }
    if ((!input.providerId.startsWith("custom-") && input.providerId !== "unlinked") || !input.engineAccountId) {
      throw new Error("Snow inference provider/account link is invalid");
    }

    const rows = this.rows();
    const existing = rows.find((row) => row.userId === input.userId);
    if (existing) {
      if (!input.allowExistingUnlinked || existing.providerId !== "unlinked" || existing.engineAccountId !== "unlinked") {
        throw new Error("Snow userId is already managed");
      }
      if (this.secrets.decrypt(existing.envelope) !== input.accessToken) {
        throw new Error("Supplied token differs from saved token; refusing to replace it");
      }
      existing.label = label;
      existing.providerId = input.providerId;
      existing.engineAccountId = input.engineAccountId;
      this.writeRows(rows);
      return this.list().find((row) => row.userId === input.userId)!;
    }
    if (rows.length >= ACCOUNT_LIMIT) throw new Error(`Snow account limit reached (${ACCOUNT_LIMIT})`);

    rows.push({
      id: String(input.userId),
      userId: input.userId,
      label,
      envelope: this.secrets.encrypt(input.accessToken),
      providerId: input.providerId,
      engineAccountId: input.engineAccountId,
      createdAt: this.now(),
    });
    this.writeRows(rows);
    return this.list().find((row) => row.userId === input.userId)!;
    });
  }

  remove(userId: number): boolean {
    return this.mutate(() => this.removeUnlocked(userId));
  }

  async removeWith(userId: number, beforeRemove: (account: ReturnType<SnowCheckinManaged["list"]>[number]) => Promise<void>): Promise<boolean> {
    return this.mutateAsync(async () => {
      const account = this.list().find((row) => row.userId === userId);
      if (!account) return false;
      if (this.rows().length <= 1) throw new Error("Cannot remove the last Snow check-in account");
      await beforeRemove(account);
      return this.removeUnlocked(userId);
    });
  }

  private removeUnlocked(userId: number): boolean {
    const rows = this.rows();
    const next = rows.filter((row) => row.userId !== userId);
    if (next.length === rows.length) return false;
    if (!next.length) throw new Error("Cannot remove the last Snow check-in account");
    const statuses = this.statuses().filter((row) => row.userId !== userId);
    this.writeRows(next);
    this.store.kvSet(SNOW_STATUS_KEY, this.secrets.encrypt(JSON.stringify(statuses)));
    return true;
  }

  migrateOldRows(): boolean {
    return this.mutate(() => {
    if (this.store.kvGet(SNOW_ACCOUNT_KEY) !== null) return false;
    const candidates = ["secret:snow_checkin_accounts", "secret:snow_checkin_accounts_legacy_v0", "snow_checkin_accounts_encrypted_v1"];
    const key = candidates.find((candidate) => this.store.kvGet(candidate) !== null);
    if (!key) return false;

    const legacyRaw = this.store.kvGet(key)!;
    let legacyRows: unknown;
    try { legacyRows = JSON.parse(this.secrets.decrypt(legacyRaw)); }
    catch { throw new Error("Older Hub Snow credentials could not be decrypted; preserved"); }
    if (!Array.isArray(legacyRows) || legacyRows.length > ACCOUNT_LIMIT) {
      throw new Error("Older Hub Snow credential list is malformed; preserved");
    }

    const rows = legacyRows.map((value, index): SnowCheckinRecord => {
      if (!isObject(value) || !Number.isSafeInteger(value.userId) || Number(value.userId) <= 0 ||
          typeof value.envelope !== "string") throw new Error(`Older Hub Snow account #${index + 1} is malformed; preserved`);
      const token = this.secrets.decrypt(value.envelope);
      return {
        id: String(value.userId),
        userId: Number(value.userId),
        label: String(value.label || `Snow account ${value.userId}`).replace(/[\r\n\t]/g, " ").slice(0, 48),
        envelope: this.secrets.encrypt(token),
        providerId: String(value.providerId || "unlinked"),
        engineAccountId: String(value.engineAccountId || "unlinked"),
        createdAt: Number(value.createdAt) || this.now(),
      };
    });

    this.writeRows(rows);
    try {
      const verified = this.credentials();
      if (verified.length !== rows.length || verified.some((row, index) => {
        const expected = rows[index];
        return !expected || row.userId !== expected.userId || row.accessToken !== this.secrets.decrypt(expected.envelope);
      })) throw new Error();
    } catch {
      this.store.kvDelete(SNOW_ACCOUNT_KEY);
      throw new Error("Older Hub Snow migration verification failed; source preserved");
    }
    this.store.kvDelete(key);
    return true;
    });
  }

  async migrateLegacyFile(
    path: string,
    verify: (userId: number, token: string) => Promise<boolean>,
    { removeSource = false }: { removeSource?: boolean } = {},
  ): Promise<{ migrated: number; backupPath: string; sourceRemoved: boolean }> {
    return this.mutateAsync(async () => {
    const fs = await import("node:fs");
    if (!fs.existsSync(path)) throw new Error("Legacy Snow credential file not found");
    const guard = `${path}.migration.lock`;
    let fd: number;
    try { fd = fs.openSync(guard, "wx", 0o600); }
    catch { throw new Error("Legacy Snow migration already running"); }

    try {
      const src: unknown = JSON.parse(fs.readFileSync(path, "utf8"));
      if (!isObject(src) || (src.baseUrl !== undefined && src.baseUrl !== "https://snow-router.com")) {
        throw new Error("Legacy Snow credential file is invalid; source retained");
      }
      const list: unknown[] = Array.isArray(src.accounts)
        ? src.accounts
        : [{ userId: src.userId, label: "Snow account 1", accessToken: src.accessToken }];
      if (!list.length || list.length > ACCOUNT_LIMIT) throw new Error("Legacy Snow list invalid; source retained");
      const seen = new Set<number>();
      const incoming = list.map((account: unknown, index: number) => {
        if (!isObject(account) || typeof account.userId !== "number" || !Number.isSafeInteger(account.userId) || account.userId <= 0 ||
            typeof account.accessToken !== "string" || !account.accessToken || account.accessToken.length > ACCESS_TOKEN_MAX) {
          throw new Error(`Legacy Snow account #${index + 1} invalid; source retained`);
        }
        if (seen.has(account.userId)) throw new Error("Duplicate legacy Snow userId; source retained");
        seen.add(account.userId);
        return {
          userId: account.userId,
          label: String(account.label || `Snow account ${index + 1}`).replace(/[\r\n\t]/g, " ").slice(0, 48),
          accessToken: account.accessToken,
        };
      });
      for (const account of incoming) {
        if (!await verify(account.userId, account.accessToken)) throw new Error("Legacy Snow token/userId verification failed; source retained");
      }

      const backupPath = `${path}.encrypted-source`;
      if (fs.existsSync(backupPath)) throw new Error("Encrypted legacy backup already exists; source retained");
      fs.writeFileSync(backupPath, this.secrets.encrypt(JSON.stringify(incoming)), { encoding: "utf8", mode: 0o600, flag: "wx" });

      const priorRaw = this.store.kvGet(SNOW_ACCOUNT_KEY);
      const rows = this.rows();
      for (const account of incoming) {
        const prior = rows.find((row) => row.userId === account.userId);
        if (prior) {
          if (this.secrets.decrypt(prior.envelope) !== account.accessToken) throw new Error("Legacy Snow identity conflict; source retained");
          continue;
        }
        rows.push({
          id: String(account.userId),
          userId: account.userId,
          label: account.label,
          envelope: this.secrets.encrypt(account.accessToken),
          providerId: "unlinked",
          engineAccountId: "unlinked",
          createdAt: this.now(),
        });
      }
      if (rows.length > ACCOUNT_LIMIT) throw new Error("Snow account limit exceeded; source retained");

      try {
        this.writeRows(rows);
        for (const account of incoming) {
          const stored = this.credentials().find((row) => row.userId === account.userId);
          if (!stored || stored.accessToken !== account.accessToken) throw new Error("Legacy Snow ciphertext verification failed");
        }
      } catch {
        if (priorRaw === null) this.store.kvDelete(SNOW_ACCOUNT_KEY);
        else this.store.kvSet(SNOW_ACCOUNT_KEY, priorRaw);
        throw new Error("Legacy Snow encrypted-store verification failed; plaintext source retained");
      }

      if (removeSource) fs.unlinkSync(path);
      return { migrated: incoming.length, backupPath, sourceRemoved: removeSource };
    } finally {
      try { fs.closeSync(fd); } catch { /* already closed */ }
      try { unlinkSync(guard); } catch { /* lock cleanup is best effort */ }
    }
    });
  }
}
