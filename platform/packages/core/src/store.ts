import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type EngineId = "magpie" | "agent2api";
export type TokenKind = "admin" | "client";

export interface TokenRecord {
  id: string;
  name: string;
  kind: TokenKind;
  masked: string;
  createdAt: number;
  disabled: boolean;
  lastUsedAt: number | null;
}

export interface RouteRecord {
  id: string;
  pattern: string;
  engine: EngineId;
  targetModel: string | null;
  priority: number;
  enabled: boolean;
}

/** 免费额度/福利监控的一条记录（来自公开数据源的每日快照）。 */
export interface BenefitRecord {
  slug: string;
  provider: string;
  status: string;
  freeModels: number;
  maxContext: number | null;
  protocols: string[];
  tagline: string;
  baseUrl: string;
  apiKeyUrl: string;
  fetchedAt: number;
}

/** AIHOT「Token 羊毛」条目（指向具体免费额度活动）。 */
export interface AihotDealRecord {
  id: string;
  kind: string;
  title: string;
  provider: string;
  detail: string;
  url: string;
  evidence: string;
  validity: string;
  label: string;
  face: string;
  yuan: number | null;
  models: string[];
  endsAt: string | null;
  clientOnly: boolean;
  desktopOnly: boolean;
  realName: boolean;
  studentOnly: boolean;
  autoRenews: boolean;
  verifiedAt: string | null;
  tags: string[];
  /** 归一后的工厂 provider id（认不出来是空串） */
  providerId: string;
  fetchedAt: number;
}

/** 多源聚合后的统一条目（AIHOT 活动 / freellm provider / 新闻挖掘共用）。 */
export interface DealFeedRow {
  id: string;
  source: string;
  sourceName: string;
  provider: string;
  title: string;
  detail: string;
  url: string;
  yuan: number | null;
  endsAt: string | null;
  kind: string;
  baseUrl: string;
  apiKeyUrl: string;
  /** 活动价值（原价/折算金额），null 表示源未提供。 */
  worth: number | null;
  /** 兑换码/优惠码（源里显式给出时）。 */
  code: string;
  firstSeenAt?: number;
  fetchedAt: number;
}


export interface ResolvedRoute {
  engine: EngineId;
  model: string;
  ruleId: string | null;
}

/**
 * 直连语音提供商（Rime 是第一家）。
 *
 * 与 `accounts` 的区别：引擎账号由 Magpie / Agent2API 自己持有并加密，控制面
 * 只存一份展示用快照；而直连提供商的密钥没有引擎可托管，控制面必须自己保管，
 * 所以 `voice_keys.envelope` 是 SecretBox 密文，明文只在写入那一刻存在。
 */
export interface VoiceProviderRecord {
  id: string;
  name: string;
  /** 协议 id，决定用哪套端点与请求翻译（见 server 的 voice 注册表）。 */
  protocol: string;
  enabled: boolean;
  createdAt: number;
}

export interface VoiceKeyRecord {
  id: string;
  providerId: string;
  label: string;
  /** 展示用掩码（如 `rpUH…pCHo`），永不解密显示。 */
  masked: string;
  /** SecretBox 密文信封。 */
  envelope: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  lastFailureAt: number | null;
  uses: number;
  failures: number;
}

/** Bivia decision API credentials, encrypted by the control plane. */
export interface BiviaKeyRecord {
  id: string;
  label: string;
  masked: string;
  envelope: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  lastFailureAt: number | null;
  uses: number;
  failures: number;
}

export interface AccountRecord {
  engine: EngineId;
  engineId: string;
  provider: string;
  name: string;
  enabled: boolean;
  payload: Record<string, unknown>;
  updatedAt: number;
}

export interface UsageDailyRecord {
  date: string;
  engine: EngineId;
  requests: number;
  successes: number;
  tokens: number;
  cacheHitTokens: number;
}

export interface EngineStateRecord {
  id: EngineId;
  status: "stopped" | "starting" | "running" | "unhealthy" | "failed";
  pid: number | null;
  startedAt: number | null;
  lastHealth: number | null;
  detail: string;
}

/**
 * 网关请求的归属方。`direct` 是直连语音提供商（Rime）——它不是引擎进程，
 * 没有账号池与用量快照，但同样走 `/gw/*`，用量要记进同一张表才能在一个
 * 控制台里看全。
 */
export type GatewayEngine = EngineId | "direct";

export interface GatewayRequestRecord {
  ts: number;
  tokenId: string | null;
  engine: GatewayEngine;
  model: string;
  status: number;
  ms: number;
  stream: boolean;
  inputTokens?: number | null;
  cacheReadTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
}

export interface GatewayDebugSettings {
  enabled: boolean;
  retentionDays: number;
  /** Per-body capture limit; longer bodies are truncated with a marker. */
  maxBytes: number;
}

export interface GatewayDebugInput extends GatewayRequestRecord {
  requestId: string;
  requestBody: string;
  responseBody: string;
  truncated: boolean;
}

export interface GatewayDebugListItem {
  id: number;
  ts: number;
  tokenId: string | null;
  engine: GatewayEngine;
  model: string;
  status: number;
  ms: number;
  stream: boolean;
  truncated: boolean;
  requestBytes: number;
  responseBytes: number;
}

export interface GatewayDebugEntry extends GatewayDebugListItem {
  requestId: string | null;
  requestBody: string;
  responseBody: string;
}

const DEBUG_DEFAULTS: GatewayDebugSettings = { enabled: false, retentionDays: 7, maxBytes: 64 * 1024 };

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const newId = (): string => randomBytes(9).toString("base64url");

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
-- 等待写锁而不是立刻抛 SQLITE_BUSY。健康巡检和聚合器在 5s 周期上并发写
-- 同一个库，没有这个等待窗口时偶发冲突会直接冒泡成未捕获异常、带走整个进程。
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('admin','client')),
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS routes (
  id TEXT PRIMARY KEY,
  pattern TEXT NOT NULL UNIQUE,
  engine TEXT NOT NULL CHECK (engine IN ('magpie','agent2api')),
  target_model TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS gateway_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  token_id TEXT,
  engine TEXT NOT NULL,
  model TEXT NOT NULL,
  status INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  stream INTEGER NOT NULL,
  input_tokens INTEGER,
  cache_read_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER
);
CREATE INDEX IF NOT EXISTS idx_gateway_requests_ts ON gateway_requests(ts);

CREATE TABLE IF NOT EXISTS gateway_debug (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  request_id TEXT,
  token_id TEXT,
  engine TEXT NOT NULL,
  model TEXT NOT NULL,
  status INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  stream INTEGER NOT NULL,
  request_body TEXT NOT NULL DEFAULT '',
  response_body TEXT NOT NULL DEFAULT '',
  truncated INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_debug_ts ON gateway_debug(ts);
CREATE INDEX IF NOT EXISTS idx_gateway_debug_expires ON gateway_debug(expires_at);

CREATE TABLE IF NOT EXISTS accounts (
  engine TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (engine, engine_id)
);

CREATE TABLE IF NOT EXISTS usage_daily (
  date TEXT NOT NULL,
  engine TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  successes INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, engine)
);

CREATE TABLE IF NOT EXISTS engine_state (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  pid INTEGER,
  started_at INTEGER,
  last_health INTEGER,
  detail TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL,
  scope TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

-- 免费额度/福利监控：来自公开数据源（awesome-free-llm-apis 的 status.json）的每日快照
CREATE TABLE IF NOT EXISTS benefits (
  slug TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,  free_models INTEGER,
  max_context INTEGER,
  protocols TEXT NOT NULL DEFAULT '[]',
  tagline TEXT NOT NULL DEFAULT '',
  base_url TEXT NOT NULL DEFAULT '',
  api_key_url TEXT NOT NULL DEFAULT '',
  fetched_at INTEGER NOT NULL,
  raw TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_benefits_status ON benefits(status);

-- 福利接入后的真实调用探测结果（每次探测覆盖）
CREATE TABLE IF NOT EXISTS benefit_probes (
  slug TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  probed_at INTEGER NOT NULL
);

-- 用户主动清掉的福利条目：每日同步后不再恢复
CREATE TABLE IF NOT EXISTS benefit_dismissed (
  slug TEXT PRIMARY KEY,
  dismissed_at INTEGER NOT NULL
);

-- AIHOT「Token 羊毛」条目：指向具体免费额度活动
CREATE TABLE IF NOT EXISTS aihot_deals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  provider TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  validity TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  face TEXT NOT NULL DEFAULT '',
  yuan REAL,
  models TEXT NOT NULL DEFAULT '[]',
  ends_at TEXT,
  client_only INTEGER NOT NULL DEFAULT 0,
  desktop_only INTEGER NOT NULL DEFAULT 0,
  real_name INTEGER NOT NULL DEFAULT 0,
  student_only INTEGER NOT NULL DEFAULT 0,
  auto_renews INTEGER NOT NULL DEFAULT 0,
  verified_at TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  provider_id TEXT NOT NULL DEFAULT '',
  fetched_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_aihot_deals_provider ON aihot_deals(provider);

-- 多源聚合：把 AIHOT 活动、freellm provider 清单、新闻挖掘等归一化到一张表，
-- 每个源各自全量替换（源内的下架条目会被清掉），源之间用 id 去重。
CREATE TABLE IF NOT EXISTS deal_feed (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_name TEXT NOT NULL,
  provider TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  yuan REAL,
  ends_at TEXT,
  kind TEXT NOT NULL DEFAULT '',
  base_url TEXT NOT NULL DEFAULT '',
  api_key_url TEXT NOT NULL DEFAULT '',
  worth REAL,
  code TEXT NOT NULL DEFAULT '',
  first_seen_at INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deal_feed_source ON deal_feed(source);
CREATE INDEX IF NOT EXISTS idx_deal_feed_provider ON deal_feed(provider);

-- 直连语音提供商与密钥池：网关直接把 OpenAI 音频请求翻译成上游协议
-- （Rime TTS/STT）。密钥由控制面用 SecretBox 加密保管，不经过任何引擎。
CREATE TABLE IF NOT EXISTS voice_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS voice_keys (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES voice_providers(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  masked TEXT NOT NULL,
  envelope TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_failure_at INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_voice_keys_provider ON voice_keys(provider_id);

-- Bivia is a typed decision API (not a chat-completions provider). Its API keys
-- are held by the control plane and encrypted with SecretBox.
CREATE TABLE IF NOT EXISTS bivia_keys (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  masked TEXT NOT NULL,
  envelope TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_failure_at INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bivia_keys_pool ON bivia_keys(enabled, uses, last_used_at);
`;

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    this.ensureGatewayUsageColumns();
    this.ensureDealFeedColumns();
  }

  private ensureGatewayUsageColumns(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(gateway_requests)").all() as Array<{ name: string }>).map((row) => row.name),
    );
    for (const [name, type] of [
      ["input_tokens", "INTEGER"],
      ["cache_read_tokens", "INTEGER"],
      ["output_tokens", "INTEGER"],
      ["total_tokens", "INTEGER"],
    ] as const) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE gateway_requests ADD COLUMN ${name} ${type}`);
    }
  }

  private ensureDealFeedColumns(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(deal_feed)").all() as Array<{ name: string }>).map((row) => row.name),
    );
    if (!columns.has("first_seen_at")) {
      this.db.exec("ALTER TABLE deal_feed ADD COLUMN first_seen_at INTEGER NOT NULL DEFAULT 0");
      this.db.exec("UPDATE deal_feed SET first_seen_at = fetched_at WHERE first_seen_at = 0");
    }
    if (!columns.has("worth")) this.db.exec("ALTER TABLE deal_feed ADD COLUMN worth REAL");
    if (!columns.has("code")) this.db.exec("ALTER TABLE deal_feed ADD COLUMN code TEXT NOT NULL DEFAULT ''");
  }

  /**
   * Wraps a synchronous write that can still lose the lock race despite
   * `busy_timeout`. node:sqlite has no async driver, so a BUSY that slips
   * through surfaces as a thrown error; retrying briefly is what keeps a
   * transient lock from killing the process. Non-BUSY errors rethrow at once.
   */
  private write<T>(operation: () => T, attempts = 5): T {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return operation();
      } catch (error) {
        const code = (error as { errcode?: number }).errcode;
        const busy = code === 5 /* SQLITE_BUSY */ || code === 6 /* SQLITE_LOCKED */;
        if (!busy) throw error;
        lastError = error;
        const until = Date.now() + 20 * (attempt + 1);
        while (Date.now() < until) { /* brief spin; the lock is held by another write */ }
      }
    }
    throw lastError;
  }

  close(): void {
    this.db.close();
  }

  kvGet(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  kvSet(key: string, value: string): void {
    this.db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  kvDelete(key: string): void {
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  }

  kvGetJson<T>(key: string, fallback: T): T {
    const raw = this.kvGet(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  kvSetJson(key: string, value: unknown): void {
    this.kvSet(key, JSON.stringify(value));
  }

  // ── tokens ────────────────────────────────────────────────────────────

  ensureAdminToken(): { token: string; created: boolean } {
    // The plaintext is returned once and written to <data>/admin-token.txt by
    // the service; only its hash is kept in SQLite.
    const token = `cp_admin_${randomBytes(24).toString("base64url")}`;
    const id = "admin";
    this.insertToken(token, "admin", "admin", id);
    return { token, created: true };
  }

  hasToken(id: string): boolean {
    return this.db.prepare("SELECT 1 AS ok FROM tokens WHERE id = ?").get(id) != null;
  }

  /** Replace the single admin token (used for env-provided or recovered tokens). */
  setAdminToken(token: string): void {
    this.deleteToken("admin");
    this.insertToken(token, "admin", "admin", "admin");
  }

  private insertToken(token: string, kind: TokenKind, name: string, id: string): TokenRecord {
    const now = Date.now();
    this.db
      .prepare("INSERT INTO tokens(id, name, kind, token_hash, created_at, disabled) VALUES (?, ?, ?, ?, ?, 0)")
      .run(id, name, kind, sha256(token), now);
    return { id, name, kind, masked: maskToken(token), createdAt: now, disabled: false, lastUsedAt: null };
  }

  createToken(name: string, kind: TokenKind = "client"): { record: TokenRecord; token: string } {
    const token = kind === "admin" ? `cp_admin_${randomBytes(24).toString("base64url")}` : `cp_${randomBytes(24).toString("base64url")}`;
    const id = newId();
    return { token, record: this.insertToken(token, kind, name, id) };
  }

  listTokens(): TokenRecord[] {
    const rows = this.db
      .prepare("SELECT id, name, kind, token_hash, created_at, disabled, last_used_at FROM tokens ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      kind: String(row.kind) as TokenKind,
      masked: maskToken(String(row.token_hash ?? "")),
      createdAt: Number(row.created_at),
      disabled: Number(row.disabled) === 1,
      lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
    }));
  }

  setTokenDisabled(id: string, disabled: boolean): void {
    this.db.prepare("UPDATE tokens SET disabled = ? WHERE id = ?").run(disabled ? 1 : 0, id);
  }

  deleteToken(id: string): void {
    this.db.prepare("DELETE FROM tokens WHERE id = ?").run(id);
  }

  /** Validate a plaintext token and return its id/kind, updating last-used. */
  authenticate(token: string): { id: string; kind: TokenKind } | null {
    const row = this.db
      .prepare("SELECT id, kind FROM tokens WHERE token_hash = ? AND disabled = 0")
      .get(sha256(token)) as { id: string; kind: TokenKind } | undefined;
    if (!row) return null;
    this.db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").run(Date.now(), row.id);
    return row;
  }

  // ── routing rules ─────────────────────────────────────────────────────

  listRoutes(): RouteRecord[] {
    const rows = this.db.prepare("SELECT * FROM routes ORDER BY priority DESC, pattern ASC").all() as Array<Record<string, unknown>>;
    return rows.map(rowToRoute);
  }

  upsertRoute(input: Omit<RouteRecord, "id"> & { id?: string }): RouteRecord {
    const id = input.id ?? newId();
    this.db
      .prepare(
        "INSERT INTO routes(id, pattern, engine, target_model, priority, enabled) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(pattern) DO UPDATE SET engine=excluded.engine, target_model=excluded.target_model, " +
          "priority=excluded.priority, enabled=excluded.enabled",
      )
      .run(id, input.pattern, input.engine, input.targetModel, input.priority, input.enabled ? 1 : 0);
    const row = this.db.prepare("SELECT * FROM routes WHERE pattern = ?").get(input.pattern) as Record<string, unknown>;
    return rowToRoute(row);
  }

  deleteRoute(id: string): void {
    this.db.prepare("DELETE FROM routes WHERE id = ?").run(id);
  }

  defaultEngine(): EngineId {
    const value = this.kvGet("default_engine");
    return value === "agent2api" ? "agent2api" : "magpie";
  }

  setDefaultEngine(engine: EngineId): void {
    this.kvSet("default_engine", engine);
  }

  resolveRoute(model: string): ResolvedRoute {
    const rules = this.listRoutes().filter((rule) => rule.enabled);
    for (const rule of rules) {
      const matched = matchPattern(rule.pattern, model);
      if (!matched) continue;
      const target = rule.targetModel ?? (rule.pattern.endsWith("/*") ? matched.prefixless : model);
      return { engine: rule.engine, model: target, ruleId: rule.id };
    }
    if (model.startsWith("pool/")) {
      return { engine: "agent2api", model: model.slice("pool/".length), ruleId: null };
    }
    if (model.startsWith("magpie/")) {
      return { engine: "magpie", model: model.slice("magpie/".length), ruleId: null };
    }
    return { engine: this.defaultEngine(), model, ruleId: null };
  }

  // ── accounts / usage ──────────────────────────────────────────────────

  replaceAccounts(engine: EngineId, items: Array<Omit<AccountRecord, "engine" | "updatedAt">>): void {
    const now = Date.now();
    const tx = this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM accounts WHERE engine = ?").run(engine);
      const insert = this.db.prepare(
        "INSERT INTO accounts(engine, engine_id, provider, name, enabled, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const item of items) {
        insert.run(engine, item.engineId, item.provider, item.name, item.enabled ? 1 : 0, JSON.stringify(item.payload), now);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listAccounts(): AccountRecord[] {
    const rows = this.db.prepare("SELECT * FROM accounts ORDER BY engine, provider, name").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      engine: String(row.engine) as EngineId,
      engineId: String(row.engine_id),
      provider: String(row.provider),
      name: String(row.name),
      enabled: Number(row.enabled) === 1,
      payload: safeJson(String(row.payload)),
      updatedAt: Number(row.updated_at),
    }));
  }

  upsertUsageDaily(record: UsageDailyRecord): void {
    this.db
      .prepare(
        "INSERT INTO usage_daily(date, engine, requests, successes, tokens, cache_hit_tokens) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(date, engine) DO UPDATE SET requests=excluded.requests, successes=excluded.successes, " +
          "tokens=excluded.tokens, cache_hit_tokens=excluded.cache_hit_tokens",
      )
      .run(record.date, record.engine, record.requests, record.successes, record.tokens, record.cacheHitTokens);
  }

  listUsageDaily(engine?: EngineId, limit = 30): UsageDailyRecord[] {
    const rows = engine
      ? (this.db.prepare("SELECT * FROM usage_daily WHERE engine = ? ORDER BY date DESC LIMIT ?").all(engine, limit) as Array<Record<string, unknown>>)
      : (this.db.prepare("SELECT * FROM usage_daily ORDER BY date DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>);
    return rows.map((row) => ({
      date: String(row.date),
      engine: String(row.engine) as EngineId,
      requests: Number(row.requests),
      successes: Number(row.successes),
      tokens: Number(row.tokens),
      cacheHitTokens: Number(row.cache_hit_tokens),
    }));
  }

  // ── engine state / events / gateway log ───────────────────────────────

  setEngineState(state: EngineStateRecord): void {
    this.write(() =>
      this.db
        .prepare(
          "INSERT INTO engine_state(id, status, pid, started_at, last_health, detail) VALUES (?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(id) DO UPDATE SET status=excluded.status, pid=excluded.pid, started_at=excluded.started_at, " +
            "last_health=excluded.last_health, detail=excluded.detail",
        )
        .run(state.id, state.status, state.pid, state.startedAt, state.lastHealth, state.detail),
    );
  }

  listEngineStates(): EngineStateRecord[] {
    const rows = this.db.prepare("SELECT * FROM engine_state ORDER BY id").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id) as EngineId,
      status: String(row.status) as EngineStateRecord["status"],
      pid: row.pid == null ? null : Number(row.pid),
      startedAt: row.started_at == null ? null : Number(row.started_at),
      lastHealth: row.last_health == null ? null : Number(row.last_health),
      detail: String(row.detail ?? ""),
    }));
  }

  addEvent(level: string, scope: string, message: string): void {
    this.write(() =>
      this.db.prepare("INSERT INTO events(ts, level, scope, message) VALUES (?, ?, ?, ?)").run(Date.now(), level, scope, message),
    );
  }

  listEvents(limit = 100): Array<{ ts: number; level: string; scope: string; message: string }> {
    const rows = this.db.prepare("SELECT ts, level, scope, message FROM events ORDER BY ts DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      ts: Number(row.ts),
      level: String(row.level),
      scope: String(row.scope),
      message: String(row.message),
    }));
  }

  recordGatewayRequest(record: GatewayRequestRecord): void {
    this.write(() =>
      this.db
        .prepare(
          "INSERT INTO gateway_requests(ts, token_id, engine, model, status, ms, stream, input_tokens, cache_read_tokens, output_tokens, total_tokens) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          record.ts,
          record.tokenId,
          record.engine,
          record.model,
          record.status,
          record.ms,
          record.stream ? 1 : 0,
          record.inputTokens ?? null,
          record.cacheReadTokens ?? null,
          record.outputTokens ?? null,
          record.totalTokens ?? null,
        ),
    );
  }

  gatewaySummary(): { requests: number; errors: number; avgMs: number } {
    const row = this.db
      .prepare("SELECT COUNT(*) AS requests, COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors, COALESCE(AVG(ms), 0) AS avg_ms FROM gateway_requests WHERE ts >= ?")
      .get(Date.now() - 24 * 60 * 60 * 1000) as { requests: number; errors: number; avg_ms: number };
    return { requests: Number(row.requests), errors: Number(row.errors), avgMs: Number(row.avg_ms) };
  }

  /**
   * Models actually requested through the gateway inside the window.
   *
   * The routing policy needs a bound on how many models it manages: the engine
   * accepts only 500 per-model profiles, while it advertises ~880 models. Using
   * live traffic instead of a hardcoded allowlist means the policy follows what
   * the client really calls, and cold models never occupy a profile slot.
   */
  modelsWithTraffic(engine: EngineId, withinMs: number, limit = 400): string[] {
    const rows = this.db
      .prepare(
        "SELECT model, COUNT(*) AS hits FROM gateway_requests " +
          "WHERE engine = ? AND ts >= ? AND model <> '' " +
          "GROUP BY model ORDER BY hits DESC, MAX(ts) DESC LIMIT ?",
      )
      .all(engine, Date.now() - withinMs, limit) as Array<{ model: string }>;
    return rows.map((row) => String(row.model));
  }

  // ── 免费额度/福利监控 ──────────────────────────────────────────────────

  /** 用一份快照整体替换福利表（数据源每次给全量），并记录同步时间。 */
  replaceBenefits(rows: Array<Omit<BenefitRecord, "fetchedAt">>): number {
    const now = Date.now();
    const insert = this.db.prepare(
      "INSERT INTO benefits(slug, provider, status, free_models, max_context, protocols, tagline, base_url, api_key_url, fetched_at, raw) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(slug) DO UPDATE SET provider=excluded.provider, status=excluded.status, " +
        "free_models=excluded.free_models, max_context=excluded.max_context, protocols=excluded.protocols, " +
        "tagline=excluded.tagline, base_url=excluded.base_url, api_key_url=excluded.api_key_url, " +
        "fetched_at=excluded.fetched_at, raw=excluded.raw",
    );
    // 源里已下架的 provider 同样要删，否则面板会一直显示已经不存在的项目。
    const keep = new Set(rows.map((row) => row.slug));
    const deleteStmt = this.db.prepare("DELETE FROM benefits WHERE slug = ?");
    for (const existing of this.db.prepare("SELECT slug FROM benefits").all() as Array<Record<string, unknown>>) {
      const slug = String(existing.slug);
      if (!keep.has(slug)) deleteStmt.run(slug);
    }
    for (const row of rows) {
      insert.run(
        row.slug,
        row.provider,
        row.status,
        row.freeModels,
        row.maxContext,
        JSON.stringify(row.protocols),
        row.tagline,
        row.baseUrl,
        row.apiKeyUrl,
        now,
        JSON.stringify(row),
      );
    }
    this.kvSet("benefits_synced_at", String(now));
    return rows.length;
  }

  listBenefits(): BenefitRecord[] {
    const rows = this.db.prepare("SELECT * FROM benefits ORDER BY provider").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      slug: String(row.slug),
      provider: String(row.provider),
      status: String(row.status),
      freeModels: Number(row.free_models ?? 0),
      maxContext: row.max_context == null ? null : Number(row.max_context),
      protocols: JSON.parse(String(row.protocols || "[]")) as string[],
      tagline: String(row.tagline || ""),
      baseUrl: String(row.base_url || ""),
      apiKeyUrl: String(row.api_key_url || ""),
      fetchedAt: Number(row.fetched_at),
    }));
  }

  benefitsSyncedAt(): number | null {
    const raw = this.kvGet("benefits_synced_at");
    return raw ? Number(raw) : null;
  }

  setBenefitProbe(slug: string, status: "ok" | "failed", model: string, error: string): void {    this.db.prepare(
      "INSERT INTO benefit_probes(slug, status, model, error, probed_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(slug) DO UPDATE SET status=excluded.status, model=excluded.model, " +
        "error=excluded.error, probed_at=excluded.probed_at",
    ).run(slug, status, model, error, Date.now());
  }

  listBenefitProbes(): Array<{ slug: string; status: string; model: string; error: string; probedAt: number }> {
    const rows = this.db.prepare("SELECT * FROM benefit_probes").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      slug: String(row.slug),
      status: String(row.status),
      model: String(row.model ?? ""),
      error: String(row.error ?? ""),
      probedAt: Number(row.probed_at),
    }));
  }

  /** 清掉一条福利记录（加入忽略名单，每日同步后不再恢复）。 */
  dismissBenefit(slug: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO benefit_dismissed(slug, dismissed_at) VALUES (?, ?)")
      .run(slug, Date.now());
    this.removeBenefit(slug);
    this.db.prepare("DELETE FROM benefit_probes WHERE slug = ?").run(slug);
  }

  /** 仅从快照表移除（不记忽略名单）。 */
  removeBenefit(slug: string): void {
    this.db.prepare("DELETE FROM benefits WHERE slug = ?").run(slug);
  }

  listDismissedBenefits(): string[] {
    return (this.db.prepare("SELECT slug FROM benefit_dismissed").all() as Array<{ slug: string }>).map(
      (row) => row.slug,
    );
  }

  // ── AIHOT Token 羊毛 ──────────────────────────────────────────────────

  /** 用一份快照整体替换 AIHOT 条目（数据源每次给全量）。 */
  replaceAihotDeals(rows: Array<Omit<AihotDealRecord, "fetchedAt">>): number {
    const now = Date.now();
    const insert = this.db.prepare(
      "INSERT INTO aihot_deals(id, kind, title, provider, detail, url, evidence, validity, label, face, yuan, " +
        "models, ends_at, client_only, desktop_only, real_name, student_only, auto_renews, verified_at, tags, " +
        "provider_id, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, title=excluded.title, provider=excluded.provider, " +
        "detail=excluded.detail, url=excluded.url, evidence=excluded.evidence, validity=excluded.validity, " +
        "label=excluded.label, face=excluded.face, yuan=excluded.yuan, models=excluded.models, " +
        "ends_at=excluded.ends_at, client_only=excluded.client_only, desktop_only=excluded.desktop_only, " +
        "real_name=excluded.real_name, student_only=excluded.student_only, auto_renews=excluded.auto_renews, " +
        "verified_at=excluded.verified_at, tags=excluded.tags, provider_id=excluded.provider_id, " +
        "fetched_at=excluded.fetched_at",
    );
    // 源里已下架的条目必须删掉，否则旧活动会永久堆积（「整体替换」的语义）。
    const keep = new Set(rows.map((row) => row.id));
    const deleteStmt = this.db.prepare("DELETE FROM aihot_deals WHERE id = ?");
    for (const existing of this.db.prepare("SELECT id FROM aihot_deals").all() as Array<Record<string, unknown>>) {
      const id = String(existing.id);
      if (!keep.has(id)) deleteStmt.run(id);
    }
    for (const row of rows) {
      insert.run(
        row.id,
        row.kind,
        row.title,
        row.provider,
        row.detail,
        row.url,
        row.evidence,
        row.validity,
        row.label,
        row.face,
        row.yuan,
        JSON.stringify(row.models),
        row.endsAt,
        row.clientOnly ? 1 : 0,
        row.desktopOnly ? 1 : 0,
        row.realName ? 1 : 0,
        row.studentOnly ? 1 : 0,
        row.autoRenews ? 1 : 0,
        row.verifiedAt,
        JSON.stringify(row.tags),
        row.providerId,
        now,
      );
    }
    this.kvSet("aihot_synced_at", String(now));
    return rows.length;
  }

  listAihotDeals(): AihotDealRecord[] {
    // 高价值优先：有金额的按金额降序，无金额的排后；同类按到期日升序。
    const rows = this.db.prepare(
      "SELECT * FROM aihot_deals ORDER BY (yuan IS NULL), yuan DESC, ends_at ASC, provider, id",
    ).all() as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      id: String(row.id),
      kind: String(row.kind),
      title: String(row.title),
      provider: String(row.provider),
      detail: String(row.detail),
      url: String(row.url),
      evidence: String(row.evidence),
      validity: String(row.validity),
      label: String(row.label),
      face: String(row.face),
      yuan: row.yuan == null ? null : Number(row.yuan),
      models: JSON.parse(String(row.models || "[]")) as string[],
      endsAt: row.ends_at ? String(row.ends_at) : null,
      clientOnly: Number(row.client_only) === 1,
      desktopOnly: Number(row.desktop_only) === 1,
      realName: Number(row.real_name) === 1,
      studentOnly: Number(row.student_only) === 1,
      autoRenews: Number(row.auto_renews) === 1,
      verifiedAt: row.verified_at ? String(row.verified_at) : null,
      tags: JSON.parse(String(row.tags || "[]")) as string[],
      providerId: String(row.provider_id || ""),
      fetchedAt: Number(row.fetched_at),
    }));
  }

  aihotSyncedAt(): number | null {
    const raw = this.kvGet("aihot_synced_at");
    return raw ? Number(raw) : null;
  }

  // ── 多源聚合 deal feed ───────────────────────────────────────────────

  /** 每个源各自全量替换：源内下架条目被清掉，其它源不受影响。 */
  replaceDealFeed(source: string, rows: Array<Omit<DealFeedRow, "fetchedAt">>): number {
    const now = Date.now();
    const keep = new Set(rows.map((row) => row.id));
    const deleteStmt = this.db.prepare("DELETE FROM deal_feed WHERE source = ? AND id = ?");
    for (const existing of this.db.prepare("SELECT id FROM deal_feed WHERE source = ?").all(source) as Array<
      Record<string, unknown>
    >) {
      const id = String(existing.id);
      if (!keep.has(id)) deleteStmt.run(source, id);
    }
    const insert = this.db.prepare(
      "INSERT INTO deal_feed(id, source, source_name, provider, title, detail, url, yuan, ends_at, kind, base_url, api_key_url, worth, code, first_seen_at, fetched_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET source_name=excluded.source_name, provider=excluded.provider, " +
        "title=excluded.title, detail=excluded.detail, url=excluded.url, yuan=excluded.yuan, " +
        "ends_at=excluded.ends_at, kind=excluded.kind, base_url=excluded.base_url, " +
        "api_key_url=excluded.api_key_url, worth=excluded.worth, code=excluded.code, " +
        "first_seen_at=CASE WHEN deal_feed.first_seen_at > 0 THEN deal_feed.first_seen_at ELSE excluded.first_seen_at END, " +
        "fetched_at=excluded.fetched_at",
    );
    for (const row of rows) {
      insert.run(
        row.id,
        source,
        row.sourceName,
        row.provider,
        row.title,
        row.detail,
        row.url,
        row.yuan ?? null,
        row.endsAt ?? null,
        row.kind,
        row.baseUrl ?? "",
        row.apiKeyUrl ?? "",
        row.worth ?? null,
        row.code ?? "",
        Number(row.firstSeenAt || now),
        now,
      );
    }
    return rows.length;
  }

  listDealFeed(source?: string): DealFeedRow[] {
    const rows = (
      source
        ? this.db
            .prepare("SELECT * FROM deal_feed WHERE source = ? ORDER BY (yuan IS NULL), yuan DESC, ends_at ASC, provider, id")
            .all(source)
        : this.db
            .prepare("SELECT * FROM deal_feed ORDER BY (yuan IS NULL), yuan DESC, ends_at ASC, provider, id")
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      source: String(row.source),
      sourceName: String(row.source_name),
      provider: String(row.provider),
      title: String(row.title),
      detail: String(row.detail ?? ""),
      url: String(row.url ?? ""),
      yuan: row.yuan == null ? null : Number(row.yuan),
      endsAt: row.ends_at ? String(row.ends_at) : null,
      kind: String(row.kind ?? ""),
      baseUrl: String(row.base_url ?? ""),
      apiKeyUrl: String(row.api_key_url ?? ""),
      worth: row.worth == null ? null : Number(row.worth),
      code: String(row.code ?? ""),
      firstSeenAt: Number(row.first_seen_at || row.fetched_at),
      fetchedAt: Number(row.fetched_at),
    }));
  }

  // ── optional gateway body capture ─────────────────────────────────────

  gatewayDebugSettings(): GatewayDebugSettings {
    const stored = this.kvGetJson<Partial<GatewayDebugSettings>>("gateway_debug_settings", {});
    return normalizeDebugSettings(stored);
  }

  setGatewayDebugSettings(patch: Partial<GatewayDebugSettings>): GatewayDebugSettings {
    const next = normalizeDebugSettings({ ...this.gatewayDebugSettings(), ...patch });
    this.kvSetJson("gateway_debug_settings", next);
    this.pruneGatewayDebug();
    return next;
  }

  recordGatewayDebug(record: GatewayDebugInput): number {
    const expiresAt = record.ts + this.gatewayDebugSettings().retentionDays * 86_400_000;
    const result = this.db
      .prepare(
        "INSERT INTO gateway_debug(ts, request_id, token_id, engine, model, status, ms, stream, request_body, response_body, truncated, expires_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        record.ts,
        record.requestId,
        record.tokenId,
        record.engine,
        record.model,
        record.status,
        record.ms,
        record.stream ? 1 : 0,
        record.requestBody,
        record.responseBody,
        record.truncated ? 1 : 0,
        expiresAt,
      );
    return Number(result.lastInsertRowid);
  }

  listGatewayDebug(limit = 50): GatewayDebugListItem[] {
    const rows = this.db
      .prepare(
        "SELECT id, ts, token_id, engine, model, status, ms, stream, truncated, " +
          "LENGTH(request_body) AS request_bytes, LENGTH(response_body) AS response_bytes " +
          "FROM gateway_debug WHERE expires_at >= ? ORDER BY ts DESC LIMIT ?",
      )
      .all(Date.now(), Math.max(1, Math.min(limit, 200))) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      ts: Number(row.ts),
      tokenId: row.token_id == null ? null : String(row.token_id),
      engine: String(row.engine) as GatewayEngine,
      model: String(row.model),
      status: Number(row.status),
      ms: Number(row.ms),
      stream: Number(row.stream) === 1,
      truncated: Number(row.truncated) === 1,
      requestBytes: Number(row.request_bytes ?? 0),
      responseBytes: Number(row.response_bytes ?? 0),
    }));
  }

  getGatewayDebug(id: number): GatewayDebugEntry | null {
    const row = this.db
      .prepare("SELECT * FROM gateway_debug WHERE id = ? AND expires_at >= ?")
      .get(id, Date.now()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: Number(row.id),
      ts: Number(row.ts),
      tokenId: row.token_id == null ? null : String(row.token_id),
      engine: String(row.engine) as GatewayEngine,
      model: String(row.model),
      status: Number(row.status),
      ms: Number(row.ms),
      stream: Number(row.stream) === 1,
      truncated: Number(row.truncated) === 1,
      requestBytes: String(row.request_body ?? "").length,
      responseBytes: String(row.response_body ?? "").length,
      requestId: row.request_id == null ? null : String(row.request_id),
      requestBody: String(row.request_body ?? ""),
      responseBody: String(row.response_body ?? ""),
    };
  }

  pruneGatewayDebug(): void {
    const now = Date.now();
    this.db.prepare("DELETE FROM gateway_debug WHERE expires_at < ?").run(now);
    this.db
      .prepare("DELETE FROM gateway_debug WHERE id NOT IN (SELECT id FROM gateway_debug ORDER BY ts DESC LIMIT 2000)")
      .run();
  }

  clearGatewayDebug(): void {
    this.db.prepare("DELETE FROM gateway_debug").run();
  }

  // ── 直连语音提供商 / 密钥池 ───────────────────────────────────────────

  listVoiceProviders(): VoiceProviderRecord[] {
    const rows = this.db.prepare("SELECT * FROM voice_providers ORDER BY created_at ASC").all() as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      protocol: String(row.protocol),
      enabled: Number(row.enabled) === 1,
      createdAt: Number(row.created_at),
    }));
  }

  getVoiceProvider(id: string): VoiceProviderRecord | null {
    const row = this.db.prepare("SELECT * FROM voice_providers WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? {
      id: String(row.id),
      name: String(row.name),
      protocol: String(row.protocol),
      enabled: Number(row.enabled) === 1,
      createdAt: Number(row.created_at),
    } : null;
  }

  /** 同名同协议重复创建时返回既有记录，避免界面重复点击造出两个空分组。 */
  createVoiceProvider(input: { name: string; protocol: string }): VoiceProviderRecord {
    const existing = this.db
      .prepare("SELECT * FROM voice_providers WHERE protocol = ? AND name = ?")
      .get(input.protocol, input.name) as Record<string, unknown> | undefined;
    if (existing) {
      return {
        id: String(existing.id),
        name: String(existing.name),
        protocol: String(existing.protocol),
        enabled: Number(existing.enabled) === 1,
        createdAt: Number(existing.created_at),
      };
    }
    const id = `voice_${newId()}`;
    this.write(() =>
      this.db
        .prepare("INSERT INTO voice_providers(id, name, protocol, enabled, created_at) VALUES (?, ?, ?, 1, ?)")
        .run(id, input.name, input.protocol, Date.now()),
    );
    return { id, name: input.name, protocol: input.protocol, enabled: true, createdAt: Date.now() };
  }

  setVoiceProviderEnabled(id: string, enabled: boolean): void {
    this.write(() => this.db.prepare("UPDATE voice_providers SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id));
  }

  /** 删除提供商并级联删掉名下全部密钥。 */
  removeVoiceProvider(id: string): void {
    this.write(() => {
      this.db.prepare("DELETE FROM voice_keys WHERE provider_id = ?").run(id);
      this.db.prepare("DELETE FROM voice_providers WHERE id = ?").run(id);
    });
  }

  listVoiceKeys(providerId?: string): VoiceKeyRecord[] {
    const rows = providerId
      ? (this.db.prepare("SELECT * FROM voice_keys WHERE provider_id = ? ORDER BY created_at ASC").all(providerId) as Array<
          Record<string, unknown>
        >)
      : (this.db.prepare("SELECT * FROM voice_keys ORDER BY created_at ASC").all() as Array<Record<string, unknown>>);
    return rows.map((row) => ({
      id: String(row.id),
      providerId: String(row.provider_id),
      label: String(row.label),
      masked: String(row.masked),
      envelope: String(row.envelope),
      enabled: Number(row.enabled) === 1,
      createdAt: Number(row.created_at),
      lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
      lastFailureAt: row.last_failure_at == null ? null : Number(row.last_failure_at),
      uses: Number(row.uses ?? 0),
      failures: Number(row.failures ?? 0),
    }));
  }

  /**
   * 追加一把密钥。`envelope` 必须是调用方用 SecretBox 加密后的结果 ——
   * Store 不认识主密钥，明文不经过这一层。
   */
  addVoiceKey(input: { providerId: string; label: string; masked: string; envelope: string }): VoiceKeyRecord {
    const id = `vk_${newId()}`;
    this.write(() =>
      this.db
        .prepare(
          "INSERT INTO voice_keys(id, provider_id, label, masked, envelope, enabled, created_at, uses, failures) " +
            "VALUES (?, ?, ?, ?, ?, 1, ?, 0, 0)",
        )
        .run(id, input.providerId, input.label, input.masked, input.envelope, Date.now()),
    );
    return {
      id,
      providerId: input.providerId,
      label: input.label,
      masked: input.masked,
      envelope: input.envelope,
      enabled: true,
      createdAt: Date.now(),
      lastUsedAt: null,
      lastFailureAt: null,
      uses: 0,
      failures: 0,
    };
  }

  setVoiceKeyEnabled(id: string, enabled: boolean): void {
    this.write(() => this.db.prepare("UPDATE voice_keys SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id));
  }

  removeVoiceKey(id: string): void {
    this.write(() => this.db.prepare("DELETE FROM voice_keys WHERE id = ?").run(id));
  }

  /**
   * 轮换依据：用得最少的排前面，并列时最久没用的优先。
   *
   * 失败也计入 `uses`（见 `noteVoiceKeyUse`），所以持续失败的 key 会自然沉底，
   * 不需要额外的熔断状态；重启后顺序仍然稳定，不依赖内存游标。
   */
  pickVoiceKey(providerId: string): VoiceKeyRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM voice_keys WHERE provider_id = ? AND enabled = 1 " +
          "ORDER BY uses ASC, last_used_at ASC LIMIT 1",
      )
      .get(providerId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      providerId: String(row.provider_id),
      label: String(row.label),
      masked: String(row.masked),
      envelope: String(row.envelope),
      enabled: true,
      createdAt: Number(row.created_at),
      lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
      lastFailureAt: row.last_failure_at == null ? null : Number(row.last_failure_at),
      uses: Number(row.uses ?? 0),
      failures: Number(row.failures ?? 0),
    };
  }

  /** 每次调用都加 `uses`；失败的再加 `failures` 与 `last_failure_at`。 */
  noteVoiceKeyUse(id: string, ok: boolean): void {
    this.write(() =>
      this.db
        .prepare(
          "UPDATE voice_keys SET uses = uses + 1, failures = failures + ?, last_failure_at = CASE WHEN ? THEN ? ELSE last_failure_at END, " +
            "last_used_at = ? WHERE id = ?",
        )
        .run(ok ? 0 : 1, ok ? 0 : 1, Date.now(), Date.now(), id),
    );
  }

  // ── Bivia decision API key pool ─────────────────────────────────────────

  listBiviaKeys(): BiviaKeyRecord[] {
    const rows = this.db.prepare("SELECT * FROM bivia_keys ORDER BY created_at ASC").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      label: String(row.label),
      masked: String(row.masked),
      envelope: String(row.envelope),
      enabled: Number(row.enabled) === 1,
      createdAt: Number(row.created_at),
      lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
      lastFailureAt: row.last_failure_at == null ? null : Number(row.last_failure_at),
      uses: Number(row.uses ?? 0),
      failures: Number(row.failures ?? 0),
    }));
  }

  addBiviaKey(input: { label: string; masked: string; envelope: string }): BiviaKeyRecord {
    const id = `bivia_${newId()}`;
    const createdAt = Date.now();
    this.write(() => this.db.prepare(
      "INSERT INTO bivia_keys(id, label, masked, envelope, enabled, created_at, uses, failures) VALUES (?, ?, ?, ?, 1, ?, 0, 0)",
    ).run(id, input.label, input.masked, input.envelope, createdAt));
    return { id, ...input, enabled: true, createdAt, lastUsedAt: null, lastFailureAt: null, uses: 0, failures: 0 };
  }

  pickBiviaKey(exclude: string[] = []): BiviaKeyRecord | null {
    const excluded = new Set(exclude);
    const key = this.listBiviaKeys()
      .filter((item) => item.enabled && !excluded.has(item.id))
      .sort((left, right) => left.uses - right.uses || (left.lastUsedAt ?? 0) - (right.lastUsedAt ?? 0))[0];
    return key ?? null;
  }

  setBiviaKeyEnabled(id: string, enabled: boolean): void {
    this.write(() => this.db.prepare("UPDATE bivia_keys SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id));
  }

  removeBiviaKey(id: string): void {
    this.write(() => this.db.prepare("DELETE FROM bivia_keys WHERE id = ?").run(id));
  }

  noteBiviaKeyUse(id: string, ok: boolean): void {
    const now = Date.now();
    this.write(() => this.db.prepare(
      "UPDATE bivia_keys SET uses = uses + 1, failures = failures + ?, " +
        "last_failure_at = CASE WHEN ? THEN ? ELSE last_failure_at END, last_used_at = ? WHERE id = ?",
    ).run(ok ? 0 : 1, ok ? 0 : 1, now, now, id));
  }
}

function maskToken(value: string): string {
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function safeJson(value: string): Record<string, unknown> {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function rowToRoute(row: Record<string, unknown>): RouteRecord {
  return {
    id: String(row.id),
    pattern: String(row.pattern),
    engine: String(row.engine) as EngineId,
    targetModel: row.target_model == null ? null : String(row.target_model),
    priority: Number(row.priority),
    enabled: Number(row.enabled) === 1,
  };
}

function normalizeDebugSettings(value: Partial<GatewayDebugSettings>): GatewayDebugSettings {
  return {
    enabled: value.enabled === true,
    retentionDays: clampInt(value.retentionDays, 1, 30, DEBUG_DEFAULTS.retentionDays),
    maxBytes: clampInt(value.maxBytes, 4096, 1024 * 1024, DEBUG_DEFAULTS.maxBytes),
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

/**
 * `pool/*` namespace prefixes strip their prefix by default; ordinary
 * `claude*` globs keep the full model name. Exact patterns match only themselves.
 */
function matchPattern(pattern: string, model: string): { prefixless: string } | null {
  if (pattern === model) return { prefixless: model };
  if (!pattern.endsWith("*")) return null;
  const prefix = pattern.slice(0, -1);
  if (!model.startsWith(prefix)) return null;
  return { prefixless: model.slice(prefix.length) };
}
