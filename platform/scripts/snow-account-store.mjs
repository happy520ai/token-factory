import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLATFORM_ROOT = dirname(HERE);
export const DEFAULT_CONFIG = process.env.SNOW_CHECKIN_CONFIG || "D:/密钥/snow-checkin/accounts.enc";
export const LEGACY_CONFIG = process.env.SNOW_CHECKIN_LEGACY_CONFIG || "D:/密钥/snow-checkin/accounts.json";
export const MASTER_KEY_PATH = process.env.SNOW_CHECKIN_MASTER_KEY_PATH || join(PLATFORM_ROOT, "data", "master.key");
const ENVELOPE_PREFIX = "v1";

function masterKey() {
  const value = process.env.SNOW_CHECKIN_TEST_MASTER_KEY ?? readFileSync(MASTER_KEY_PATH, "utf8").trim();
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error("Coding Hub master key is unavailable or invalid");
  return Buffer.from(value, "hex");
}

function encrypt(plain, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [ENVELOPE_PREFIX, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(":");
}

function decrypt(envelope, key) {
  const [prefix, iv, tag, ciphertext] = envelope.split(":");
  if (prefix !== ENVELOPE_PREFIX || !iv || !tag || !ciphertext) throw new Error("Invalid encrypted Snow account envelope");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

export function normalizeSnowConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Snow credential config must be a JSON object");
  const baseUrl = config.baseUrl ?? "https://snow-router.com";
  if (baseUrl !== "https://snow-router.com") throw new Error("Snow service URL must be https://snow-router.com");
  const source = Array.isArray(config.accounts)
    ? config.accounts
    : (config.accessToken ? [{ id: String(config.userId ?? ""), label: "Snow account 1", userId: config.userId, accessToken: config.accessToken }] : []);
  if (!source.length) throw new Error("Snow credential config contains no accounts");
  const seen = new Set();
  const accounts = source.map((account, index) => {
    if (!account || typeof account !== "object" || Array.isArray(account) || !Number.isSafeInteger(account.userId) ||
        account.userId <= 0 || typeof account.accessToken !== "string" || !account.accessToken.trim()) {
      throw new Error(`Snow account #${index + 1} requires a userId and accessToken`);
    }
    const id = String(account.userId);
    if (seen.has(id)) throw new Error(`Snow account userId ${id} is duplicated`);
    seen.add(id);
    const label = (typeof account.label === "string" && account.label.trim() ? account.label.trim() : `Snow account ${index + 1}`)
      .replace(/[\r\n\t]/g, " ").slice(0, 48);
    return {
      id,
      label,
      userId: account.userId,
      accessToken: account.accessToken,
      ...(typeof account.providerId === "string" && account.providerId ? { providerId: account.providerId } : {}),
      ...(typeof account.engineAccountId === "string" && account.engineAccountId ? { engineAccountId: account.engineAccountId } : {}),
    };
  });
  return { baseUrl, accounts };
}

export function acquireSnowConfigLock(configPath = DEFAULT_CONFIG) {
  const path = `${configPath}.edit.guard`;
  mkdirSync(dirname(path), { recursive: true });
  let fd;
  try { fd = openSync(path, "wx", 0o600); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("Snow credentials are being used by another operation; retry later.");
    throw error;
  }
  writeFileSync(fd, `${process.pid}\n`);
  closeSync(fd);
  return () => {
    try { unlinkSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
  };
}

function writeEncrypted(configPath, config, key) {
  const normalized = normalizeSnowConfig(config);
  const tempPath = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, `${encrypt(`${JSON.stringify(normalized)}\n`, key)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    const checked = normalizeSnowConfig(JSON.parse(decrypt(readFileSync(tempPath, "utf8").trim(), key)));
    if (checked.accounts.length !== normalized.accounts.length) throw new Error("Snow credential write verification failed");
    renameSync(tempPath, configPath);
  } finally {
    try { unlinkSync(tempPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

export function readSnowConfig(configPath = DEFAULT_CONFIG, legacyPath = LEGACY_CONFIG) {
  const key = masterKey();
  if (existsSync(configPath)) {
    try { return normalizeSnowConfig(JSON.parse(decrypt(readFileSync(configPath, "utf8").trim(), key))); }
    catch { throw new Error("Snow encrypted credential file could not be authenticated or parsed"); }
  }
  if (!legacyPath || !existsSync(legacyPath)) throw new Error("Snow encrypted credential file not found");
  let legacy;
  try { legacy = normalizeSnowConfig(JSON.parse(readFileSync(legacyPath, "utf8"))); }
  catch { throw new Error("Legacy Snow credential file is invalid; it was not deleted"); }
  writeEncrypted(configPath, legacy, key);
  const verified = normalizeSnowConfig(JSON.parse(decrypt(readFileSync(configPath, "utf8").trim(), key)));
  if (JSON.stringify(verified) !== JSON.stringify(legacy)) throw new Error("Snow encrypted migration verification failed; legacy file was retained");
  unlinkSync(legacyPath);
  return verified;
}

export function saveSnowConfig(configPath, config) {
  writeEncrypted(configPath, config, masterKey());
}

export function addSnowAccount(configPath, account, legacyPath = LEGACY_CONFIG) {
  const release = acquireSnowConfigLock(configPath);
  try {
    if (existsSync(`${configPath}.lock`)) throw new Error("Snow check-in is running; account list was not changed.");
    const current = readSnowConfig(configPath, legacyPath);
    const next = normalizeSnowConfig({ ...current, accounts: [...current.accounts, account] });
    writeEncrypted(configPath, next, masterKey());
    return { count: next.accounts.length };
  } finally {
    release();
  }
}

export function updateSnowAccountLink(configPath, userId, link, legacyPath = LEGACY_CONFIG) {
  const release = acquireSnowConfigLock(configPath);
  try {
    if (existsSync(`${configPath}.lock`)) throw new Error("Snow check-in is running; account link was not changed.");
    const current = readSnowConfig(configPath, legacyPath);
    const accounts = current.accounts.map((account) => account.userId === userId
      ? { ...account, providerId: link.providerId, engineAccountId: link.engineAccountId }
      : account);
    if (accounts.every((account, index) => account === current.accounts[index])) {
      throw new Error("Snow userId was not found in the local check-in account list");
    }
    saveSnowConfig(configPath, { ...current, accounts });
    return { linked: true };
  } finally {
    release();
  }
}

export function removeSnowAccount(configPath, userId, legacyPath = LEGACY_CONFIG) {
  const release = acquireSnowConfigLock(configPath);
  try {
    if (existsSync(`${configPath}.lock`)) throw new Error("Snow check-in is running; account list was not changed.");
    const current = readSnowConfig(configPath, legacyPath);
    const accounts = current.accounts.filter((account) => account.userId !== userId);
    if (accounts.length === current.accounts.length) return { removed: false, count: accounts.length };
    if (!accounts.length) throw new Error("Refusing to remove the last Snow check-in account");
    writeEncrypted(configPath, { ...current, accounts }, masterKey());
    return { removed: true, count: accounts.length };
  } finally {
    release();
  }
}
