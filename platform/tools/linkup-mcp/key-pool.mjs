import { createHash, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SecretBox } from "../../packages/core/src/crypto.ts";

export const defaultKeyDir = () => process.env.LINKUP_KEY_DIR || join(homedir(), ".zcode", "secrets", "linkup");

export function loadKeys(dir = defaultKeyDir()) {
  const file = join(dir, "keys.enc");
  if (!existsSync(file)) throw new Error("Linkup key pool is not configured");
  const keys = JSON.parse(SecretBox.load(dir, {}).decrypt(readFileSync(file, "utf8").trim()));
  return validateKeys(keys);
}

function validateKeys(keys) {
  if (!Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== "string" || !/^lk_[A-Za-z0-9]+$/.test(key))) {
    throw new Error("Expected one or more Linkup API keys");
  }
  return [...new Set(keys)];
}

export function importKeys(keys, dir = defaultKeyDir()) {
  const incoming = validateKeys(keys);
  const previous = existsSync(join(dir, "keys.enc")) ? loadKeys(dir) : [];
  const merged = validateKeys([...previous, ...incoming]);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const box = SecretBox.load(dir, {});
  const temporary = join(dir, `keys.${process.pid}.tmp`);
  writeFileSync(temporary, box.encrypt(JSON.stringify(merged)), { mode: 0o600, flag: "wx" });
  renameSync(temporary, join(dir, "keys.enc"));
  return { total: merged.length, added: merged.length - previous.length };
}

export class LinkupError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "LinkupError";
    this.status = status;
  }
}

export class KeyPool {
  #entries;
  #cursor;

  constructor(keys, { startIndex, now = Date.now } = {}) {
    this.#entries = validateKeys(keys).map(key => ({
      key,
      id: createHash("sha256").update(key).digest("hex").slice(0, 10),
      requests: 0,
      successes: 0,
      cooldownUntil: 0,
      lastStatus: null,
    }));
    this.#cursor = startIndex ?? randomInt(this.#entries.length);
    this.now = now;
  }

  redact(text) {
    return this.#entries.reduce((value, entry) => value.replaceAll(entry.key, "[REDACTED]"), text);
  }

  status() {
    const now = this.now();
    return {
      total: this.#entries.length,
      available: this.#entries.filter(entry => entry.cooldownUntil <= now).length,
      scope: "Counters and cooldowns apply to this MCP process; keys are persisted encrypted.",
      keys: this.#entries.map(({ key, cooldownUntil, ...entry }) => ({
        ...entry,
        cooldownSeconds: Math.max(0, Math.ceil((cooldownUntil - now) / 1000)),
      })),
    };
  }

  async request(endpoint, body, { fetchImpl = globalThis.fetch, signal, timeoutMs = 60_000 } = {}) {
    const budget = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, budget]) : budget;
    let lastError;
    const attempted = new Set();
    for (let count = 0; count < this.#entries.length; count++) {
      requestSignal.throwIfAborted();
      let entry;
      for (let step = 0; step < this.#entries.length; step++) {
        const candidate = this.#entries[this.#cursor++ % this.#entries.length];
        if (!attempted.has(candidate.id) && candidate.cooldownUntil <= this.now()) {
          entry = candidate;
          break;
        }
      }
      if (!entry) break;
      attempted.add(entry.id);
      entry.requests++;
      let response;
      try {
        response = await fetchImpl(`https://api.linkup.so/v1/${endpoint}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${entry.key}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: requestSignal,
          redirect: "error",
        });
      } catch {
        // A transport failure may already have been billed. Do not replay it on another key.
        throw new LinkupError(requestSignal.aborted ? "Linkup request cancelled or timed out; not retried" : "Linkup network failure; not retried");
      }
      entry.lastStatus = response.status;
      if (response.ok) {
        let result;
        try {
          result = await response.json();
        } catch {
          throw new LinkupError("Linkup returned an invalid JSON response; not retried", response.status);
        }
        entry.successes++;
        return JSON.parse(this.redact(JSON.stringify(result)));
      }
      await response.body?.cancel().catch(() => {});
      const retryable = [401, 402, 403, 429].includes(response.status) || response.status >= 500;
      lastError = new LinkupError(`Linkup request failed (HTTP ${response.status})`, response.status);
      if (!retryable) throw lastError;
      const after = response.headers.get("retry-after");
      const seconds = after === null ? NaN : Number(after);
      const until = Number.isFinite(seconds) ? this.now() + seconds * 1000 : Date.parse(after ?? "");
      const fallback = response.status === 429 ? 60_000 : response.status >= 500 ? 15_000 : 3_600_000;
      entry.cooldownUntil = Math.max(this.now() + fallback, Number.isFinite(until) ? until : 0);
    }
    throw lastError ?? new LinkupError("All Linkup keys are cooling down; wait before retrying", 429);
  }
}
