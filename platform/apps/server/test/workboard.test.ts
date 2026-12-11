import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  buildWorkBoardSnapshot,
  classifyRequest,
  parseWorkBoardQuery,
  parseWorkBoardHistoryQuery,
  redactErrorText,
  WORKBOARD_DEFAULT_LIMIT,
  WORKBOARD_MAX_LIMIT,
  WorkBoardQueryError,
  type WorkBoardDeps,
  type WorkBoardRequest,
} from "../src/workboard.js";
import type { MeshSnapshot } from "../src/mesh.js";
import type { WorkBoardQuery } from "../src/workboard-types.js";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

interface RequestSeed {
  rowId?: number;
  id?: string;
  ts?: number;
  model?: string;
  clientModel?: string;
  upstreamModel?: string;
  accountId?: string;
  accountName?: string;
  provider?: string;
  status?: number;
  durationMs?: number;
  firstResponseMs?: number | null;
  attempts?: number;
  error?: string | null;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  isTest?: number;
}

function makeAgent2ApiDb(dir: string, seeds: RequestSeed[]): string {
  const file = join(dir, "agent2api.db");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE requests (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL,
      model TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT '',
      account_name TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      first_response_ms INTEGER,
      attempts INTEGER NOT NULL DEFAULT 1,
      error TEXT,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT '',
      client_model TEXT NOT NULL DEFAULT '',
      upstream_model TEXT NOT NULL DEFAULT '',
      is_test INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare(
    "INSERT INTO requests (row_id, id, ts, model, account_id, account_name, status, duration_ms, " +
      "first_response_ms, attempts, error, prompt_tokens, completion_tokens, total_tokens, provider, " +
      "client_model, upstream_model, is_test) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  seeds.forEach((seed, index) => {
    insert.run(
      seed.rowId ?? index + 1,
      seed.id ?? `req-${index + 1}`,
      seed.ts ?? NOW - 60_000,
      seed.model ?? "glm-5.3",
      seed.accountId ?? "acct-1",
      seed.accountName ?? "账号一",
      seed.status ?? 200,
      seed.durationMs ?? 1000,
      seed.firstResponseMs === undefined ? 200 : seed.firstResponseMs,
      seed.attempts ?? 1,
      seed.error ?? null,
      seed.promptTokens ?? 100,
      seed.completionTokens ?? 50,
      seed.totalTokens ?? 150,
      seed.provider ?? "workbuddy",
      seed.clientModel ?? seed.model ?? "glm-5.3",
      seed.upstreamModel ?? seed.model ?? "glm-5.3",
      seed.isTest ?? 0,
    );
  });
  db.close();
  return file;
}

interface GatewaySeed {
  id?: number;
  ts?: number;
  tokenId?: string;
  engine?: string;
  model?: string;
  status?: number;
  ms?: number;
  stream?: number;
}

function makePlatformDb(dir: string, seeds: GatewaySeed[]): string {
  const file = join(dir, "platform.db");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE gateway_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      token_id TEXT,
      engine TEXT NOT NULL,
      model TEXT NOT NULL,
      status INTEGER NOT NULL,
      ms INTEGER NOT NULL,
      stream INTEGER NOT NULL
    );
  `);
  const insert = db.prepare(
    "INSERT INTO gateway_requests (id, ts, token_id, engine, model, status, ms, stream) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  seeds.forEach((seed, index) => {
    insert.run(
      seed.id ?? index + 1,
      seed.ts ?? NOW - 60_000,
      seed.tokenId ?? "tok",
      seed.engine ?? "magpie",
      seed.model ?? "xingchi/gpt-6.1-sol",
      seed.status ?? 200,
      seed.ms ?? 1000,
      seed.stream ?? 1,
    );
  });
  db.close();
  return file;
}

function emptyMesh(): MeshSnapshot {
  return {
    generatedAt: NOW,
    options: { usageDays: 30, expiryWarnDays: 7, idleDays: 14, maxModels: 10 },
    summary: {
      accounts: 0,
      enabled: 0,
      disabled: 0,
      expiring: 0,
      idle: 0,
      empty: 0,
      degraded: 0,
      models: 0,
      actions: 0,
    },
    accounts: [],
    models: [],
    actions: [],
    notes: [],
  };
}

function meshAccount(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    engine: "agent2api",
    provider: "workbuddy",
    name: id,
    enabled: true,
    priority: null,
    remaining: null,
    soonestExpiry: null,
    lastUsedAt: null,
    requests: 0,
    errors: 0,
    credentialErrors: 0,
    capacityErrors: 0,
    successRate: null,
    modelCount: 0,
    status: "ok",
    flags: [],
    ...over,
  };
}

function deps(over: Partial<WorkBoardDeps> = {}): WorkBoardDeps {
  return {
    agent2apiDbPath: null,
    platformDbPath: null,
    mesh: async () => emptyMesh(),
    live: () => [],
    now: () => NOW,
    ...over,
  };
}

function query(over: Partial<WorkBoardQuery> = {}): WorkBoardQuery {
  return {
    hours: 24,
    engine: "all",
    accountId: null,
    model: null,
    status: "all",
    limit: WORKBOARD_DEFAULT_LIMIT,
    offset: 0,
    ...over,
  };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "workboard-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

// ── 参数校验 ────────────────────────────────────────────────────────────────

test("parseWorkBoardQuery: 默认 24 小时 / all / limit 50", () => {
  const parsed = parseWorkBoardQuery({});
  assert.equal(parsed.hours, 24);
  assert.equal(parsed.engine, "all");
  assert.equal(parsed.status, "all");
  assert.equal(parsed.limit, WORKBOARD_DEFAULT_LIMIT);
  assert.equal(parsed.offset, 0);
  assert.equal(parsed.accountId, null);
  assert.equal(parsed.model, null);
});

test("parseWorkBoardQuery: 合法值原样保留", () => {
  const parsed = parseWorkBoardQuery({
    hours: "168",
    engine: "magpie",
    accountId: "acct-1",
    model: "glm-5.3",
    status: "error",
    limit: "10",
    offset: "20",
  });
  assert.equal(parsed.hours, 168);
  assert.equal(parsed.engine, "magpie");
  assert.equal(parsed.accountId, "acct-1");
  assert.equal(parsed.model, "glm-5.3");
  assert.equal(parsed.status, "error");
  assert.equal(parsed.limit, 10);
  assert.equal(parsed.offset, 20);
});

test("parseWorkBoardQuery: 非法参数一律报错（不静默兜底）", () => {
  for (const bad of [
    { hours: "2" },
    { hours: "abc" },
    { hours: "-24" },
    { engine: "other" },
    { status: "pending" },
    { limit: "0" },
    { limit: String(WORKBOARD_MAX_LIMIT + 1) },
    { limit: "1.5" },
    { offset: "-1" },
    { offset: "999999" },
    { accountId: "x".repeat(300) },
  ]) {
    assert.throws(
      () => parseWorkBoardQuery(bad as Record<string, unknown>),
      WorkBoardQueryError,
      `应该拒绝 ${JSON.stringify(bad)}`,
    );
  }
});

test("today uses calendar-day semantics and history queries validate local date grains", () => {
  assert.equal(parseWorkBoardQuery({ hours: "today" }).hours, "today");
  const now = new Date(2025, 2, 12, 15, 30).getTime();
  assert.deepEqual(parseWorkBoardHistoryQuery({ grain: "hour" }, now), {
    grain: "hour", from: "2025-03-12", to: "2025-03-12", engine: "all", model: null,
  });
  assert.throws(() => parseWorkBoardHistoryQuery({ grain: "fortnight" }, now), /grain 必须/);
  assert.throws(() => parseWorkBoardHistoryQuery({ from: "2025-02-30", to: "2025-03-01" }, now), /有效的/);
  assert.throws(() => parseWorkBoardHistoryQuery({ from: "2025-03-13", to: "2025-03-12" }, now), /不能晚于/);
});

test("parseWorkBoardQuery: SQL 注入串只是普通字符串，不会改变查询语义", () => {
  const parsed = parseWorkBoardQuery({
    accountId: "acct'; DROP TABLE requests; --",
    model: "a' OR 1=1 --",
  });
  assert.equal(parsed.accountId, "acct'; DROP TABLE requests; --");
  assert.equal(parsed.model, "a' OR 1=1 --");
});

// ── 状态与脱敏 ──────────────────────────────────────────────────────────────

test("classifyRequest: 2xx 成功、4xx/5xx 错误、200 带错误文本算错误、0 算未知", () => {
  assert.equal(classifyRequest(200, null), "success");
  assert.equal(classifyRequest(204, null), "success");
  assert.equal(classifyRequest(401, null), "error");
  assert.equal(classifyRequest(502, null), "error");
  assert.equal(classifyRequest(200, "响应流未完整下发"), "error");
  assert.equal(classifyRequest(0, null), "unknown");
  assert.equal(classifyRequest(null, null), "unknown");
});

test("redactErrorText: Bearer / sk- / api key / 长串凭证全部抹掉", () => {
  const redacted = redactErrorText(
    "上游凭证被拒绝（HTTP 401）: Bearer sk-abcdefghijklmnopqrstuvwxyz012345 api_key=abcd1234efgh5678",
  );
  assert.ok(redacted);
  assert.equal(redacted.includes("abcdefghijklmnopqrstuvwxyz012345"), false);
  assert.equal(redacted.includes("abcd1234efgh5678"), false);
  assert.match(redacted, /\*\*\*/);
});

test("redactErrorText: 上游原文正文被截断，不带响应正文", () => {
  const redacted = redactErrorText(
    '上游模型排队中（上游原文：{"code":"403","message":"secret upstream payload"}',
  );
  assert.ok(redacted);
  assert.equal(redacted.includes("secret upstream payload"), false);
  assert.equal(redacted.includes("上游原文"), false);
});

test("redactErrorText: 非字符串与空串返回 null", () => {
  assert.equal(redactErrorText(null), null);
  assert.equal(redactErrorText(undefined), null);
  assert.equal(redactErrorText(123), null);
  assert.equal(redactErrorText("   "), null);
});

test("redactErrorText: 正文标记在开头时整段正文被丢弃", () => {
  const redacted = redactErrorText('响应正文：{"secret":"value"}');
  // 整条都是正文，没有可保留的前缀：直接丢掉，不透出任何正文。
  assert.equal(redacted, null);
});

test("redactErrorText: AppId 形态的凭证被抹掉", () => {
  const redacted = redactErrorText("上游返回 402: AppId:**Kn2m Usage limit reached.");
  assert.ok(redacted);
  assert.equal(redacted.includes("Kn2m"), false);
  assert.match(redacted, /\*\*\*/);
});

test("redactErrorText: 错误文本没有请求/响应正文", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      {
        ts: NOW - 1000,
        status: 500,
        error: '上游模型排队中（上游原文：{"code":"403","message":"upstream payload here"}',
      },
    ]);
    const snapshot = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query());
    const item = snapshot.requests.items[0]!;
    assert.ok(item.error);
    assert.equal(item.error.includes("upstream payload here"), false);
    assert.equal(item.error.includes("upstream payload"), false);
  });
});

// ── SQL 统计 ────────────────────────────────────────────────────────────────

test("聚合：窗口级统计由 SQL 聚合得出，不受分页影响", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200, durationMs: 1000, firstResponseMs: 200, completionTokens: 80 },
      { ts: NOW - 2000, status: 200, durationMs: 2000, firstResponseMs: 400, completionTokens: 120 },
      { ts: NOW - 3000, status: 500, durationMs: 500, firstResponseMs: 100, completionTokens: 0 },
    ]);
    const snapshot = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query({ limit: 1 }));
    assert.equal(snapshot.summary.requests, 3);
    assert.equal(snapshot.summary.errors, 1);
    assert.equal(snapshot.requests.total, 3);
    // 分页只返回 1 条，但汇总仍是整窗口的 3 条。
    assert.equal(snapshot.requests.items.length, 1);
    // 成功 2 / (成功 2 + 错误 1)
    assert.equal(snapshot.summary.successRate, 2 / 3);
    // 速度：总 completion_tokens / 总生成时长 = (80+120) / ((1000-200)+(2000-400)) = 200/2400
    assert.ok(snapshot.summary.tokensPerSecond !== null);
    assert.ok(Math.abs((snapshot.summary.tokensPerSecond ?? 0) - (200 / 2400) * 1000) < 0.001);
    // 平均 TTFB = (200+400+100)/3（错误行也有首响应时间）
    assert.ok(Math.abs((snapshot.summary.avgTtftMs ?? 0) - 700 / 3) < 0.001);
  });
});

test("聚合：探测行 is_test=1 被排除", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200 },
      { ts: NOW - 2000, status: 200, isTest: 1 },
      { ts: NOW - 3000, status: 200, isTest: 1 },
    ]);
    const snapshot = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query());
    assert.equal(snapshot.summary.requests, 1);
    assert.equal(snapshot.requests.total, 1);
    assert.equal(snapshot.requests.items.length, 1);
  });
});

test("聚合：窗口之外的历史不计入", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200 },
      { ts: NOW - 30 * HOUR, status: 200 },
      { ts: NOW - 200 * HOUR, status: 200 },
    ]);
    const snapshot = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query({ hours: 24 }));
    assert.equal(snapshot.summary.requests, 1);
    const wide = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ hours: 168 }),
    );
    assert.equal(wide.summary.requests, 2);
  });
});

test("聚合：网关层只取 Magpie，Agent2API 网关行不重复计数", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ ts: NOW - 1000, status: 200 }]);
    const platform = makePlatformDb(dir, [
      { ts: NOW - 1000, engine: "agent2api", model: "glm-5.3" },
      { ts: NOW - 2000, engine: "magpie", model: "xingchi/gpt-6.1-sol" },
    ]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, platformDbPath: platform }),
      query(),
    );
    // 1 条引擎明细 + 1 条 Magpie 网关行，Agent2API 的网关行被丢弃。
    assert.equal(snapshot.summary.requests, 2);
    const sources = snapshot.requests.items.map((item) => item.source);
    assert.equal(sources.filter((source) => source === "gateway").length, 1);
  });
});

test("聚合：Magpie 供给关系带 provider 级身份，无账号 token 数据", async () => {
  await withTempDir(async (dir) => {
    const platform = makePlatformDb(dir, [
      { ts: NOW - 1000, engine: "magpie", model: "xingchi/gpt-6.1-sol", status: 200, ms: 2000 },
      { ts: NOW - 2000, engine: "magpie", model: "xingchi/gpt-6.1-sol", status: 500, ms: 100 },
    ]);
    const snapshot = await buildWorkBoardSnapshot(deps({ platformDbPath: platform }), query());
    const magpie = snapshot.supplies.find((row) => row.engine === "magpie");
    assert.ok(magpie);
    assert.equal(magpie.accountId, "magpie:xingchi");
    assert.equal(magpie.provider, "xingchi");
    assert.equal(magpie.state, "provider");
    assert.equal(magpie.requests, 2);
    assert.equal(magpie.errors, 1);
    assert.equal(magpie.avgTtftMs, null);
    assert.equal(magpie.tokensPerSecond, null);
    assert.equal(magpie.outputTokens, null);
  });
});

// ── 缺失数据降级 ────────────────────────────────────────────────────────────

test("降级：数据库文件缺失时给出 notes，不伪造数字", async () => {
  const snapshot = await buildWorkBoardSnapshot(
    deps({ agent2apiDbPath: "/nonexistent/agent2api.db", platformDbPath: "/nonexistent/platform.db" }),
    query(),
  );
  assert.equal(snapshot.summary.requests, 0);
  assert.equal(snapshot.summary.avgMs, null);
  assert.equal(snapshot.summary.avgTtftMs, null);
  assert.equal(snapshot.summary.tokensPerSecond, null);
  assert.equal(snapshot.summary.successRate, null);
  assert.equal(snapshot.supplies.length, 0);
  assert.ok(snapshot.notes.some((note) => note.includes("requests 数据文件不存在")));
  assert.ok(snapshot.notes.some((note) => note.includes("gateway_requests 数据文件不存在")));
});

test("降级：缺少 requests 表 / gateway_requests 表时降级而不是报错", async () => {
  await withTempDir(async (dir) => {
    const emptyA2a = join(dir, "empty-a2a.db");
    new DatabaseSync(emptyA2a).close();
    const emptyPlatform = join(dir, "empty-platform.db");
    new DatabaseSync(emptyPlatform).close();
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: emptyA2a, platformDbPath: emptyPlatform }),
      query(),
    );
    assert.equal(snapshot.summary.requests, 0);
    assert.ok(snapshot.notes.some((note) => note.includes("缺少 requests 表")));
    assert.ok(snapshot.notes.some((note) => note.includes("缺少 gateway_requests 表")));
  });
});

test("降级：缺少时延字段时为 null，不写 0", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200, durationMs: 0, firstResponseMs: null, completionTokens: 100 },
    ]);
    const snapshot = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query());
    const item = snapshot.requests.items[0]!;
    assert.equal(item.ms, null);
    assert.equal(item.ttftMs, null);
    assert.equal(item.tokensPerSecond, null);
    assert.equal(snapshot.summary.avgMs, null);
    assert.equal(snapshot.summary.avgTtftMs, null);
    assert.equal(snapshot.summary.tokensPerSecond, null);
  });
});

test("降级：账号清单读取失败时写 notes，看板仍然可用", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ ts: NOW - 1000, status: 200 }]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({
        agent2apiDbPath: a2a,
        mesh: async () => {
          throw new Error("调度网炸了");
        },
      }),
      query(),
    );
    assert.equal(snapshot.summary.requests, 1);
    assert.ok(snapshot.notes.some((note) => note.includes("账号清单读取失败") && note.includes("调度网炸了")));
  });
});

// ── 分页与筛选 ──────────────────────────────────────────────────────────────

test("分页：offset / limit 切片正确，total 是窗口总数", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200 },
      { ts: NOW - 2000, status: 200 },
      { ts: NOW - 3000, status: 200 },
      { ts: NOW - 4000, status: 200 },
    ]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ limit: 2, offset: 1 }),
    );
    assert.equal(snapshot.requests.total, 4);
    assert.equal(snapshot.requests.items.length, 2);
    assert.equal(snapshot.requests.limit, 2);
    assert.equal(snapshot.requests.offset, 1);
    // 时间倒序：第 2、3 条
    assert.deepEqual(
      snapshot.requests.items.map((item) => item.ts),
      [NOW - 2000, NOW - 3000],
    );
  });
});

test("分页：并列时间戳也有稳定顺序（不重复不丢失）", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { rowId: 1, id: "a", ts: NOW - 1000, status: 200 },
      { rowId: 2, id: "b", ts: NOW - 1000, status: 200 },
      { rowId: 3, id: "c", ts: NOW - 1000, status: 200 },
      { rowId: 4, id: "d", ts: NOW - 1000, status: 200 },
    ]);
    const first = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ limit: 2, offset: 0 }),
    );
    const second = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ limit: 2, offset: 2 }),
    );
    const ids = [...first.requests.items, ...second.requests.items].map((item) => String(item.id));
    assert.equal(new Set(ids).size, 4);
    // row_id 大的（更新）排前面
    assert.deepEqual(ids, ["d", "c", "b", "a"]);
  });
});

test("筛选：status=success / error / active 各自只给对应行", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200 },
      { ts: NOW - 2000, status: 500, error: "上游挂了" },
      { ts: NOW - 3000, status: 200, error: "响应流未完整下发" },
      { ts: NOW - 4000, status: 0 },
    ]);
    const ok = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ status: "success" }),
    );
    assert.equal(ok.requests.items.length, 1);
    assert.equal(ok.requests.items[0]!.state, "success");

    const failed = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ status: "error" }),
    );
    assert.equal(failed.requests.items.length, 2);
    assert.ok(failed.requests.items.every((item) => item.state === "error"));

    const active = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ status: "active" }),
    );
    assert.equal(active.requests.items.length, 0);
    // 汇总不受 status 筛选影响（窗口口径）。
    assert.equal(active.summary.requests, 4);
  });
});

test("筛选：200 但带错误文本的行不算成功", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200, error: "响应流未完整下发（客户端中断或服务退出）" },
    ]);
    const snapshot = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query());
    const item = snapshot.requests.items[0]!;
    assert.equal(item.state, "error");
    assert.equal(snapshot.summary.errors, 1);
    assert.equal(snapshot.summary.successRate, 0);
  });
});

test("筛选：model 与 accountId 过滤生效", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, model: "glm-5.3", accountId: "acct-1" },
      { ts: NOW - 2000, model: "kimi-k3", accountId: "acct-2" },
    ]);
    const byModel = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ model: "glm-5.3" }),
    );
    assert.equal(byModel.requests.total, 1);
    assert.equal(byModel.requests.items[0]!.model, "glm-5.3");

    const byAccount = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ accountId: "acct-2" }),
    );
    assert.equal(byAccount.requests.total, 1);
    assert.equal(byAccount.requests.items[0]!.accountId, "acct-2");
  });
});

test("筛选：SQL 注入串不会破坏查询或拖垮数据库", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ ts: NOW - 1000, status: 200 }]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ accountId: "'; DROP TABLE requests; --" }),
    );
    assert.equal(snapshot.requests.total, 0);
    // 表还在。
    const after = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query());
    assert.equal(after.requests.total, 1);
  });
});

test("筛选：engine=magpie 不读 Agent2API 明细", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ ts: NOW - 1000, status: 200 }]);
    const platform = makePlatformDb(dir, [
      { ts: NOW - 2000, engine: "magpie", model: "xingchi/gpt-6.1-sol" },
    ]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, platformDbPath: platform }),
      query({ engine: "magpie" }),
    );
    assert.equal(snapshot.summary.requests, 1);
    assert.equal(snapshot.requests.items[0]!.source, "gateway");
    assert.ok(snapshot.supplies.every((row) => row.engine === "magpie"));
  });
});

test("筛选：engine=agent2api 不读网关层", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ ts: NOW - 1000, status: 200 }]);
    const platform = makePlatformDb(dir, [
      { ts: NOW - 2000, engine: "magpie", model: "xingchi/gpt-6.1-sol" },
    ]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, platformDbPath: platform }),
      query({ engine: "agent2api" }),
    );
    assert.equal(snapshot.summary.requests, 1);
    assert.equal(snapshot.requests.items[0]!.source, "agent2api");
  });
});

test("回归：网关层的 status 筛选不引用 error 列（否则 SQL 报错）", async () => {
  await withTempDir(async (dir) => {
    const platform = makePlatformDb(dir, [
      { ts: NOW - 1000, engine: "magpie", model: "xingchi/gpt-6.1-sol", status: 200 },
      { ts: NOW - 2000, engine: "magpie", model: "xingchi/gpt-6.1-sol", status: 500 },
    ]);
    for (const status of ["success", "error", "all"] as const) {
      const snapshot = await buildWorkBoardSnapshot(
        deps({ platformDbPath: platform }),
        query({ status, engine: "magpie" }),
      );
      assert.equal(snapshot.requests.total, status === "success" ? 1 : status === "error" ? 1 : 2);
      assert.equal(snapshot.requests.items.length, snapshot.requests.total);
    }
  });
});

test("回归：网关层与引擎明细同时存在时，status 筛选两边都不报错", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200 },
      { ts: NOW - 2000, status: 500, error: "上游挂了" },
    ]);
    const platform = makePlatformDb(dir, [
      { ts: NOW - 3000, engine: "magpie", model: "xingchi/gpt-6.1-sol", status: 200 },
      { ts: NOW - 4000, engine: "magpie", model: "xingchi/gpt-6.1-sol", status: 500 },
    ]);
    const ok = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, platformDbPath: platform }),
      query({ status: "success" }),
    );
    assert.equal(ok.requests.total, 2);
    assert.ok(ok.requests.items.every((item) => item.state === "success"));
    const failed = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, platformDbPath: platform }),
      query({ status: "error" }),
    );
    assert.equal(failed.requests.total, 2);
    assert.ok(failed.requests.items.every((item) => item.state === "error"));
  });
});

test("回归：错误正文被完全脱敏后仍然判为失败", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ status: 200, error: "response body: private payload" }]);
    const snapshot = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query({ status: "error" }));
    assert.equal(snapshot.summary.errors, 1);
    assert.equal(snapshot.requests.total, 1);
    assert.equal(snapshot.requests.items[0]!.state, "error");
    assert.equal(snapshot.requests.items[0]!.error, null);
  });
});

test("回归：requests.total 与 status 筛选一致（不再用未过滤的总数）", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200 },
      { ts: NOW - 2000, status: 200 },
      { ts: NOW - 3000, status: 500, error: "上游挂了" },
    ]);
    const all = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query({ status: "all" }));
    assert.equal(all.requests.total, 3);
    const failed = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ status: "error" }),
    );
    assert.equal(failed.requests.total, 1);
    assert.equal(failed.requests.items.length, 1);
    // summary 仍是窗口口径，不受 status 影响。
    assert.equal(failed.summary.requests, 3);
    assert.equal(failed.summary.errors, 1);
  });
});

test("回归：按 accountId 筛选时 Magpie 与实时行被排除（网关层没有账号维度）", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200, accountId: "acct-1", accountName: "账号一" },
      { ts: NOW - 2000, status: 200, accountId: "acct-2", accountName: "账号二" },
    ]);
    const platform = makePlatformDb(dir, [
      { ts: NOW - 3000, engine: "magpie", model: "xingchi/gpt-6.1-sol", status: 200 },
    ]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({
        agent2apiDbPath: a2a,
        platformDbPath: platform,
        live: () => [liveRow({ id: "live:1" })],
      }),
      query({ accountId: "acct-1" }),
    );
    assert.equal(snapshot.requests.total, 1);
    assert.equal(snapshot.requests.items.length, 1);
    assert.equal(snapshot.requests.items[0]!.accountId, "acct-1");
    // Magpie 的供给关系不得挂到 acct-1 名下。
    assert.ok(snapshot.supplies.every((row) => row.accountId === "acct-1"));
    assert.ok(snapshot.supplies.every((row) => row.engine === "agent2api"));
    assert.ok(snapshot.notes.some((note) => note.includes("已排除 Magpie 与实时行")));
  });
});

test("回归：缺列的旧 schema 降级，不抛异常、不影响另一来源", async () => {
  await withTempDir(async (dir) => {
    // 旧 schema：requests 表缺 is_test / first_response_ms 等列。
    const legacy = join(dir, "legacy-a2a.db");
    const legacyDb = new DatabaseSync(legacy);
    legacyDb.exec(
      "CREATE TABLE requests (row_id INTEGER PRIMARY KEY, id TEXT, ts INTEGER, model TEXT, status INTEGER)",
    );
    legacyDb.close();
    const platform = makePlatformDb(dir, [
      { ts: NOW - 1000, engine: "magpie", model: "xingchi/gpt-6.1-sol", status: 200 },
    ]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: legacy, platformDbPath: platform }),
      query(),
    );
    // Agent2API 侧降级，平台网关侧照常出数。
    assert.ok(snapshot.notes.some((note) => note.includes("缺少列")));
    assert.equal(snapshot.summary.requests, 1);
    assert.equal(snapshot.requests.total, 1);
    assert.equal(snapshot.requests.items[0]!.source, "gateway");
  });
});

test("回归：平台库缺列时降级，Agent2API 侧照常出数", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ ts: NOW - 1000, status: 200 }]);
    const legacy = join(dir, "legacy-platform.db");
    const legacyDb = new DatabaseSync(legacy);
    legacyDb.exec("CREATE TABLE gateway_requests (id INTEGER PRIMARY KEY, ts INTEGER, engine TEXT)");
    legacyDb.close();
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, platformDbPath: legacy }),
      query(),
    );
    assert.ok(snapshot.notes.some((note) => note.includes("缺少列")));
    assert.equal(snapshot.summary.requests, 1);
    assert.equal(snapshot.requests.items[0]!.source, "agent2api");
  });
});

test("回归：数据库文件损坏时降级而不是 500", async () => {
  await withTempDir(async (dir) => {
    const broken = join(dir, "broken.db");
    writeFileSync(broken, "this is not a sqlite database");
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: broken }),
      query(),
    );
    assert.equal(snapshot.summary.requests, 0);
    assert.equal(snapshot.requests.total, 0);
    assert.ok(snapshot.notes.length > 0);
  });
});

// ── 实时行 ──────────────────────────────────────────────────────────────────

function liveRow(over: Partial<WorkBoardRequest> = {}): WorkBoardRequest {
  return {
    id: "live:1",
    source: "live",
    ts: NOW - 500,
    engine: "unknown",
    provider: null,
    accountId: null,
    accountName: null,
    model: "glm-5.3",
    upstreamModel: null,
    status: null,
    state: "active",
    ms: 500,
    ttftMs: null,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    tokensPerSecond: null,
    attempts: null,
    error: null,
    stream: false,
    ...over,
  };
}

test("实时：summary.active 真实计数，行进明细但不摊入账号统计", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, status: 200, accountId: "acct-1", accountName: "账号一" },
    ]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({
        agent2apiDbPath: a2a,
        live: () => [liveRow({ id: "live:1" }), liveRow({ id: "live:2", ts: NOW - 100 })],
      }),
      query(),
    );
    assert.equal(snapshot.summary.active, 2);
    assert.equal(snapshot.summary.requests, 3);
    const liveItems = snapshot.requests.items.filter((item) => item.source === "live");
    assert.equal(liveItems.length, 2);
    // 实时行没有账号归属，供给关系里不能出现它。
    assert.ok(snapshot.supplies.every((row) => row.requests > 0));
    assert.equal(snapshot.supplies.find((row) => row.accountId === "acct-1")?.requests, 1);
    assert.ok(snapshot.notes.some((note) => note.includes("实时请求只在网关层采集")));
  });
});

test("实时：status=active 只返回实时行", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ ts: NOW - 1000, status: 200 }]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, live: () => [liveRow()] }),
      query({ status: "active" }),
    );
    assert.equal(snapshot.requests.items.length, 1);
    assert.equal(snapshot.requests.items[0]!.source, "live");
    assert.equal(snapshot.requests.items[0]!.state, "active");
    assert.equal(snapshot.summary.active, 1);
  });
});

test("实时：engine / model 过滤生效，账号筛选下不出现", async () => {
  await withTempDir(async (dir) => {
    const snapshot = await buildWorkBoardSnapshot(
      deps({
        live: () => [
          liveRow({ id: "live:1", engine: "agent2api", model: "glm-5.3" }),
          liveRow({ id: "live:2", engine: "magpie", model: "kimi-k3" }),
        ],
      }),
      query({ engine: "magpie" }),
    );
    assert.equal(snapshot.requests.items.length, 1);
    assert.equal(snapshot.requests.items[0]!.id, "live:2");

    const byModel = await buildWorkBoardSnapshot(
      deps({
        live: () => [
          liveRow({ id: "live:1", engine: "agent2api", model: "glm-5.3" }),
          liveRow({ id: "live:2", engine: "magpie", model: "kimi-k3" }),
        ],
      }),
      query({ model: "kimi-k3" }),
    );
    assert.equal(byModel.requests.items.length, 1);
    assert.equal(byModel.requests.items[0]!.id, "live:2");

    const byAccount = await buildWorkBoardSnapshot(
      deps({ live: () => [liveRow()] }),
      query({ accountId: "acct-1" }),
    );
    assert.equal(byAccount.requests.items.length, 0);
  });
});

test("实时：来源异常时写 notes，不影响其它数据", async () => {
  const snapshot = await buildWorkBoardSnapshot(
    deps({
      live: () => {
        throw new Error("实时源挂了");
      },
    }),
    query(),
  );
  assert.equal(snapshot.summary.active, 0);
  assert.ok(snapshot.notes.some((note) => note.includes("实时请求读取失败")));
});

// ── 供给关系 ────────────────────────────────────────────────────────────────

test("调度网慢算时优先返回旧快照，不等待后台刷新", async () => {
  const stale = emptyMesh();
  stale.accounts = [meshAccount("cached-account") as never];
  let resolveRefresh!: (value: MeshSnapshot) => void;
  const pending = new Promise<MeshSnapshot>((resolve) => { resolveRefresh = resolve; });
  const snapshot = await buildWorkBoardSnapshot(
    deps({ mesh: () => pending, meshStale: () => stale }),
    query({ status: "active" }),
  );
  assert.equal(snapshot.summary.accounts, 1);
  assert.equal(snapshot.accounts[0]!.id, "cached-account");
  assert.deepEqual(snapshot.requests.items, []);
  resolveRefresh(emptyMesh());
});

test("调度网冷算超时后后台拒绝已被接住", async () => {
  let onUnhandled!: (reason: unknown) => void;
  const processError = new Promise<unknown>((resolve) => {
    onUnhandled = resolve;
    process.on("unhandledRejection", onUnhandled);
  });
  const snapshot = await buildWorkBoardSnapshot(
    deps({
      mesh: () => new Promise<MeshSnapshot>((_resolve, reject) => {
        setTimeout(() => reject(new Error("late mesh failure")), 800);
      }),
    }),
    query({ status: "active" }),
  );
  assert.ok(snapshot.notes.some((note) => note.includes("仍在后台刷新")));
  const unhandled = await Promise.race([
    processError,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
  ]);
  process.off("unhandledRejection", onUnhandled);
  assert.equal(unhandled, null, `后台 mesh rejection 未被处理：${String(unhandled)}`);
});

test("调度网首次冷算超时有上界并降级返回", async () => {
  const started = Date.now();
  const snapshot = await buildWorkBoardSnapshot(
    deps({ mesh: () => new Promise<MeshSnapshot>(() => undefined) }),
    query({ status: "active" }),
  );
  assert.ok(Date.now() - started < 2_000, `冷调度网等待超出上界：${Date.now() - started}ms`);
  assert.equal(snapshot.summary.accounts, 0);
  assert.ok(snapshot.notes.some((note) => note.includes("仍在后台刷新")));
});

test("供给：账号×模型关系带上 enabled/blocked/state 与统计量", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      {
        ts: NOW - 1000,
        status: 200,
        model: "glm-5.3",
        accountId: "acct-1",
        accountName: "账号一",
        provider: "workbuddy",
        durationMs: 1000,
        firstResponseMs: 200,
        completionTokens: 80,
      },
      {
        ts: NOW - 2000,
        status: 500,
        model: "glm-5.3",
        accountId: "acct-1",
        accountName: "账号一",
        provider: "workbuddy",
        error: "上游挂了",
      },
    ]);
    const mesh: MeshSnapshot = {
      ...emptyMesh(),
      accounts: [
        {
          id: "acct-1",
          engine: "agent2api",
          provider: "workbuddy",
          name: "账号一",
          enabled: true,
          priority: null,
          remaining: null,
          soonestExpiry: null,
          lastUsedAt: null,
          requests: 0,
          errors: 0,
          credentialErrors: 0,
          capacityErrors: 0,
          successRate: null,
          modelCount: 1,
          status: "ok",
          flags: [],
        },
      ],
      models: [
        {
          model: "glm-5.3",
          available: 1,
          blocked: 0,
          accounts: [
            {
              accountId: "acct-1",
              name: "账号一",
              provider: "workbuddy",
              state: "ready",
              blocked: false,
              remaining: null,
              expiry: null,
            },
          ],
        },
      ],
    };
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, mesh: async () => mesh }),
      query(),
    );
    const supply = snapshot.supplies.find((row) => row.accountId === "acct-1");
    assert.ok(supply);
    assert.equal(supply.engine, "agent2api");
    assert.equal(supply.model, "glm-5.3");
    assert.equal(supply.provider, "workbuddy");
    assert.equal(supply.enabled, true);
    assert.equal(supply.blocked, false);
    assert.equal(supply.state, "ready");
    assert.equal(supply.requests, 2);
    assert.equal(supply.errors, 1);
    assert.equal(supply.successRate, 0.5);
    assert.equal(supply.avgTtftMs, 200);
    assert.ok(supply.lastUsedAt !== null);
    // 账号清单被透传。
    assert.equal(snapshot.accounts.length, 1);
    assert.equal(snapshot.accounts[0]!.id, "acct-1");
  });
});

test("供给：summary.accounts / summary.models 按窗口内供给去重", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, model: "glm-5.3", accountId: "acct-1" },
      { ts: NOW - 2000, model: "glm-5.3", accountId: "acct-2" },
      { ts: NOW - 3000, model: "kimi-k3", accountId: "acct-1" },
    ]);
    const snapshot = await buildWorkBoardSnapshot(deps({ agent2apiDbPath: a2a }), query());
    assert.equal(snapshot.summary.accounts, 2);
    assert.equal(snapshot.summary.models, 2);
  });
});

test("供给：summary.accounts 报接入账号总数，trafficAccounts 才是窗口内账号数", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ ts: NOW - 1000, model: "glm-5.3", accountId: "acct-1" }]);
    const mesh = emptyMesh();
    mesh.accounts = ["acct-1", "acct-2", "acct-3"].map((id) => ({
      id,
      engine: "agent2api" as const,
      provider: "workbuddy",
      name: id,
      enabled: true,
      priority: null,
      remaining: null,
      soonestExpiry: null,
      lastUsedAt: null,
      requests: 0,
      errors: 0,
      credentialErrors: 0,
      capacityErrors: 0,
      successRate: null,
      modelCount: 0,
      status: "ok" as const,
      flags: [],
    }));
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, mesh: async () => mesh }),
      query(),
    );
    assert.equal(snapshot.summary.accounts, 3, "零流量账号也计入接入账号总数");
    assert.equal(snapshot.summary.trafficAccounts, 1, "窗口内只有 1 个账号跑过");
    assert.equal(snapshot.summary.models, 1);
  });
});

test("供给：engine 筛选同样作用于接入账号总数", async () => {
  await withTempDir(async (dir) => {
    const mesh = emptyMesh();
    const base = {
      provider: "p",
      name: "n",
      enabled: true,
      priority: null,
      remaining: null,
      soonestExpiry: null,
      lastUsedAt: null,
      requests: 0,
      errors: 0,
      credentialErrors: 0,
      capacityErrors: 0,
      successRate: null,
      modelCount: 0,
      status: "ok" as const,
      flags: [],
    };
    mesh.accounts = [
      { ...base, id: "acct-1", engine: "agent2api" as const },
      { ...base, id: "magpie:zcode", engine: "magpie" as const },
    ];
    const all = await buildWorkBoardSnapshot(deps({ mesh: async () => mesh }), query());
    assert.equal(all.summary.accounts, 2);
    const onlyMagpie = await buildWorkBoardSnapshot(
      deps({ mesh: async () => mesh }),
      query({ engine: "magpie" }),
    );
    assert.equal(onlyMagpie.summary.accounts, 1);
    assert.equal(onlyMagpie.summary.trafficAccounts, 0);
  });
});

test("供给：账号筛选只返回该账号的供给关系", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, model: "glm-5.3", accountId: "acct-1" },
      { ts: NOW - 2000, model: "glm-5.3", accountId: "acct-2" },
    ]);
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a }),
      query({ accountId: "acct-1" }),
    );
    assert.ok(snapshot.supplies.every((row) => row.accountId === "acct-1"));
  });
});

// ── 账号绝对最近使用事实 ────────────────────────────────────────────────────

test("账号最近使用：Agent2API 取全历史非 test 行的 MAX(ts)，不受窗口限制", async () => {
  await withTempDir(async (dir) => {
    // 最近一次使用在 45 天前——超出任何看板窗口，也超出 mesh 的 30 天窗口。
    const veryOld = NOW - 45 * 24 * HOUR;
    const recent = NOW - 1000;
    const a2a = makeAgent2ApiDb(dir, [
      { ts: veryOld, accountId: "acct-old", status: 200 },
      { ts: veryOld - HOUR, accountId: "acct-old", status: 200, isTest: 1 }, // 更晚的探测行必须排除
      { ts: recent, accountId: "acct-new", status: 200 },
    ]);
    const mesh = emptyMesh();
    mesh.accounts = [meshAccount("acct-old") as never, meshAccount("acct-new") as never];
    // 注入的 mesh 行 lastUsedAt 保留 null：证明看板补的是绝对事实，不是转发缓存值。
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, mesh: async () => mesh }),
      query({ hours: 24 }),
    );
    const old = snapshot.accounts.find((row) => row.id === "acct-old")!;
    assert.equal(old.lastUsedAt, veryOld, "超过 30 天的最近使用仍然被采集");
    assert.equal(old.lastUsedSource, "agent2api");
    assert.equal(old.requests, 0, "不修改 mesh 原行的窗口统计口径");
    const fresh = snapshot.accounts.find((row) => row.id === "acct-new")!;
    assert.equal(fresh.lastUsedAt, recent);
    assert.equal(fresh.lastUsedSource, "agent2api");
    // summary 的既有口径不回归。
    assert.equal(snapshot.summary.accounts, 2);
    assert.equal(snapshot.summary.trafficAccounts, 1, "只有 acct-new 在 24h 窗口内跑过");
  });
});

test("账号最近使用：全历史聚合在 TTL 内复用，过期后刷新", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 10_000, accountId: "acct-1", status: 200 },
    ]);
    const mesh = emptyMesh();
    mesh.accounts = [meshAccount("acct-1") as never];
    let now = NOW;
    const baseDeps = deps({ agent2apiDbPath: a2a, mesh: async () => mesh, now: () => now });
    const first = await buildWorkBoardSnapshot(baseDeps, query());
    assert.equal(first.accounts[0]!.lastUsedAt, NOW - 10_000);

    const db = new DatabaseSync(a2a);
    db.prepare("INSERT INTO requests (id, ts, model, account_id, account_name, status, duration_ms, first_response_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("newer-request", NOW - 100, "glm-5.3", "acct-1", "账号一", 200, 900, 100);
    db.close();

    now += 1_000;
    const cached = await buildWorkBoardSnapshot(baseDeps, query());
    assert.equal(cached.accounts[0]!.lastUsedAt, NOW - 10_000, "TTL 内保持已缓存的全历史结果");

    now += 5 * 60_000 + 1;
    const refreshed = await buildWorkBoardSnapshot(baseDeps, query());
    assert.equal(refreshed.accounts[0]!.lastUsedAt, NOW - 100, "5 分钟 TTL 过期后重新读取数据库");
  });
});

test("账号最近使用：探测行与无账号归属行不参与，probe-only 账号为 null", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 1000, accountId: "acct-probe", isTest: 1, status: 200 },
      { ts: NOW - 2000, accountId: "", status: 200 },
      { ts: NOW - 3000, accountId: "acct-real", status: 200 },
    ]);
    const mesh = emptyMesh();
    mesh.accounts = [
      meshAccount("acct-probe") as never,
      meshAccount("acct-real") as never,
      meshAccount("acct-absent") as never,
    ];
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, mesh: async () => mesh }),
      query(),
    );
    const probe = snapshot.accounts.find((row) => row.id === "acct-probe")!;
    assert.equal(probe.lastUsedAt, null, "只有探测行不算使用");
    assert.equal(probe.lastUsedSource, null);
    const real = snapshot.accounts.find((row) => row.id === "acct-real")!;
    assert.equal(real.lastUsedAt, NOW - 3000);
    const absent = snapshot.accounts.find((row) => row.id === "acct-absent")!;
    assert.equal(absent.lastUsedAt, null, "无任何记录时不伪造天数");
    assert.equal(absent.lastUsedSource, null);
  });
});

test("账号最近使用：Magpie 从网关按 provider MAX(ts)，只代表网关 provider 池", async () => {
  await withTempDir(async (dir) => {
    const platform = makePlatformDb(dir, [
      { ts: NOW - 60 * 24 * HOUR, engine: "magpie", model: "xingchi/gpt-6.1-sol" },
      { ts: NOW - 1000, engine: "magpie", model: "xingchi/another-model" }, // 同 provider 取最近
      { ts: NOW - 10, engine: "agent2api", model: "xingchi/should-be-ignored" }, // 非 magpie 引擎忽略
    ]);
    const mesh = emptyMesh();
    mesh.accounts = [
      meshAccount("magpie:xingchi", {
        engine: "magpie",
        provider: "magpie",
        name: "星池",
      }) as never,
    ];
    const snapshot = await buildWorkBoardSnapshot(
      deps({ platformDbPath: platform, mesh: async () => mesh }),
      query(),
    );
    const magpie = snapshot.accounts.find((row) => row.id === "magpie:xingchi")!;
    assert.equal(magpie.lastUsedAt, NOW - 1000);
    assert.equal(magpie.lastUsedSource, "gateway", "标注证据来自网关 provider 池");
    assert.equal(magpie.provider, "magpie", "不改 mesh 原行的 provider 口径");
    assert.equal(snapshot.summary.accounts, 1);
  });
});

test("账号最近使用：Agent2API 明细优先于网关 provider，且拷贝不污染 mesh 原行", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [
      { ts: NOW - 5 * 24 * HOUR, accountId: "acct-both", status: 200 },
    ]);
    const platform = makePlatformDb(dir, [
      { ts: NOW - 1000, engine: "magpie", model: "workbuddy/glm" },
    ]);
    const mesh = emptyMesh();
    const original = meshAccount("acct-both", { lastUsedAt: 12345 }) as never;
    mesh.accounts = [original];
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, platformDbPath: platform, mesh: async () => mesh }),
      query({ hours: 1 }),
    );
    const row = snapshot.accounts.find((item) => item.id === "acct-both")!;
    assert.equal(row.lastUsedAt, NOW - 5 * 24 * HOUR);
    assert.equal(row.lastUsedSource, "agent2api", "有明细事实时优先于网关");
    assert.equal((original as { lastUsedAt: number | null }).lastUsedAt, 12345, "mesh 原行未被修改");
    assert.notEqual(snapshot.accounts[0], original, "返回的是拷贝行");
  });
});

test("账号最近使用：无窗口/筛选记录时 lastUsedAt 为 null，且不影响 summary", async () => {
  await withTempDir(async (dir) => {
    const a2a = makeAgent2ApiDb(dir, [{ ts: NOW - 1000, accountId: "acct-1", status: 200 }]);
    const mesh = emptyMesh();
    mesh.accounts = [meshAccount("acct-1") as never, meshAccount("acct-2") as never];
    // accountId 命中但窗口 1h 外没有任何请求：最近使用事实仍来自全历史。
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: a2a, mesh: async () => mesh }),
      query({ hours: 1, accountId: "acct-2" }),
    );
    assert.equal(snapshot.accounts.length, 1);
    assert.equal(snapshot.accounts[0]!.lastUsedAt, null);
    assert.equal(snapshot.accounts[0]!.lastUsedSource, null);
    assert.equal(snapshot.summary.accounts, 1);
    assert.equal(snapshot.summary.trafficAccounts, 0);
  });
});

test("账号最近使用：读取异常时降级为 null 并写 notes，不影响其它数据", async () => {
  await withTempDir(async (dir) => {
    // 缺列的旧 schema：检测阶段 openSource 会判定该源不可用。
    const legacy = join(dir, "legacy-a2a.db");
    const legacyDb = new DatabaseSync(legacy);
    legacyDb.exec("CREATE TABLE requests (row_id INTEGER PRIMARY KEY, id TEXT, ts INTEGER, model TEXT, status INTEGER)");
    legacyDb.close();
    const mesh = emptyMesh();
    mesh.accounts = [meshAccount("acct-1") as never];
    const snapshot = await buildWorkBoardSnapshot(
      deps({ agent2apiDbPath: legacy, mesh: async () => mesh }),
      query(),
    );
    assert.equal(snapshot.accounts[0]!.lastUsedAt, null);
    assert.equal(snapshot.accounts[0]!.lastUsedSource, null);
    assert.ok(snapshot.notes.some((note) => note.includes("缺少列")));
    // 看板其余部分照常可用。
    assert.equal(snapshot.summary.accounts, 1);
  });
});
