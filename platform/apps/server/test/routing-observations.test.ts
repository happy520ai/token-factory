import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readRoutingObservations,
  LONG_PROMPT_TOKENS,
  type RoutingObservation,
} from "../src/routing-observations.js";

const NOW = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/** 列类型与真实 Agent2API 明细表一致（ts/status/时长等是 INTEGER）。 */
const COLUMN_TYPES: Record<string, string> = {
  account_id: "TEXT",
  model: "TEXT",
  status: "INTEGER",
  ts: "INTEGER",
  error: "TEXT",
  is_test: "INTEGER",
  duration_ms: "INTEGER",
  first_response_ms: "INTEGER",
  completion_tokens: "INTEGER",
  prompt_tokens: "INTEGER",
  cache_read_tokens: "INTEGER",
};

/** 建一张贴近真实 Agent2API 明细表的库。 */
function makeDb(rows: Array<Record<string, unknown>>, columns?: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "hub-routing-obs-"));
  const path = join(dir, "requests.db");
  const db = new DatabaseSync(path);
  const cols = columns ?? Object.keys(COLUMN_TYPES);
  db.exec(`CREATE TABLE requests (${cols.map((name) => `${name} ${COLUMN_TYPES[name] ?? "TEXT"}`).join(", ")});`);
  const insert = db.prepare(
    `INSERT INTO requests (${cols.map((name) => `"${name}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
  );
  for (const row of rows) {
    insert.run(...cols.map((name) => (row[name] === undefined ? null : row[name])));
  }
  db.close();
  return path;
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    account_id: "acc-1",
    model: "gpt-5",
    status: 200,
    ts: NOW - 1000,
    error: null,
    is_test: 0,
    duration_ms: 2000,
    first_response_ms: 500,
    completion_tokens: 3000,
    prompt_tokens: 1000,
    cache_read_tokens: 0,
    ...overrides,
  };
}

function withDb<T>(path: string, fn: (path: string) => T): T {
  try {
    return fn(path);
  } finally {
    rmSync(path.replace(/requests\.db$/, ""), { recursive: true, force: true });
  }
}

test("readRoutingObservations: 成功行聚合出速度与首响应", () => {
  const path = makeDb([row(), row({ ts: NOW - 2000 })]);
  withDb(path, (dbPath) => {
    const snapshot = readRoutingObservations(dbPath, DAY, NOW);
    assert.equal(snapshot.available, true);
    assert.equal(snapshot.rows.length, 1);
    const observation = snapshot.rows[0] as RoutingObservation;
    assert.equal(observation.accountId, "acc-1");
    assert.equal(observation.model, "gpt-5");
    assert.equal(observation.requests, 2);
    assert.equal(observation.successes, 2);
    assert.equal(observation.errors, 0);
    assert.equal(observation.speedSamples, 2);
    // 3000 token / (2000-500) ms × 1000 = 2000 token/s
    assert.equal(Math.round(observation.tokensPerSecond ?? 0), 2000);
    assert.equal(observation.avgFirstResponseMs, 500);
  });
});

test("readRoutingObservations: 200 但带错误文本仍算失败", () => {
  const path = makeDb([row({ error: "upstream said no" })]);
  withDb(path, (dbPath) => {
    const observation = readRoutingObservations(dbPath, DAY, NOW).rows[0];
    assert.equal(observation?.successes, 0);
    assert.equal(observation?.errors, 1);
    assert.equal(observation?.requests, 1);
  });
});

test("readRoutingObservations: 401/402/403 记为凭据错误，429/502/503 记为容量错误", () => {
  const path = makeDb([
    row({ status: "401" }),
    row({ status: "403" }),
    row({ status: "429" }),
    row({ status: "503" }),
  ]);
  withDb(path, (dbPath) => {
    const observation = readRoutingObservations(dbPath, DAY, NOW).rows[0];
    assert.equal(observation?.credentialErrors, 2);
    assert.equal(observation?.capacityErrors, 2);
    assert.equal(observation?.availabilityErrors, 4);
    assert.equal(observation?.errors, 4);
  });
});

test("readRoutingObservations: availability failures exclude client-shaped errors and cancellations", () => {
  const path = makeDb([
    row({ status: 400 }), row({ status: 413 }), row({ status: 499 }),
    row({ status: 404 }), row({ status: 408 }), row({ status: 500 }), row({ status: 504 }),
  ]);
  withDb(path, (dbPath) => {
    const observation = readRoutingObservations(dbPath, DAY, NOW).rows[0];
    assert.equal(observation?.errors, 7);
    assert.equal(observation?.availabilityErrors, 4);
  });
});

test("readRoutingObservations: 窗口外与未来时间戳被丢弃", () => {
  const path = makeDb([
    row({ ts: NOW - 2 * DAY }),
    row({ ts: NOW + 60_000 }),
    row({ ts: NOW - 1000 }),
  ]);
  withDb(path, (dbPath) => {
    const observation = readRoutingObservations(dbPath, DAY, NOW).rows[0];
    assert.equal(observation?.requests, 1);
  });
});

test("readRoutingObservations: 探测行不计入统计", () => {
  const path = makeDb([row({ is_test: "1" }), row()]);
  withDb(path, (dbPath) => {
    const observation = readRoutingObservations(dbPath, DAY, NOW).rows[0];
    assert.equal(observation?.requests, 1);
  });
});

test("readRoutingObservations: 未知状态行只计请求数，不刷新 lastUsedAt", () => {
  const path = makeDb([
    row({ status: "0", ts: NOW - 60_000 }),
    row({ status: "200", ts: NOW - 120_000 }),
  ]);
  withDb(path, (dbPath) => {
    const observation = readRoutingObservations(dbPath, DAY, NOW).rows[0];
    assert.equal(observation?.requests, 2);
    assert.equal(observation?.successes, 1);
    // 未知状态的新行不刷新最近使用时间。
    assert.equal(observation?.lastUsedAt, NOW - 120_000);
  });
});

test("readRoutingObservations: 缺列时降级为缺测而非 0", () => {
  const path = makeDb(
    [row()],
    ["account_id", "model", "status", "ts"],
  );
  withDb(path, (dbPath) => {
    const observation = readRoutingObservations(dbPath, DAY, NOW).rows[0];
    assert.equal(observation?.requests, 1);
    assert.equal(observation?.successes, 1);
    assert.equal(observation?.tokensPerSecond, null);
    assert.equal(observation?.avgFirstResponseMs, null);
  });
});

test("readRoutingObservations: 缺必要列则整体不可用", () => {
  const path = makeDb([row()], ["model", "status", "ts"]);
  withDb(path, (dbPath) => {
    const snapshot = readRoutingObservations(dbPath, DAY, NOW);
    assert.equal(snapshot.available, false);
    assert.equal(snapshot.rows.length, 0);
    assert.match(snapshot.note ?? "", /缺少必要列/);
  });
});

test("readRoutingObservations: 长提示且命中缓存读数才计入缓存证据", () => {
  const path = makeDb([
    row({ prompt_tokens: String(LONG_PROMPT_TOKENS), cache_read_tokens: "900" }),
    row({ prompt_tokens: String(LONG_PROMPT_TOKENS), cache_read_tokens: "0" }),
    row({ prompt_tokens: "100", cache_read_tokens: "0" }),
  ]);
  withDb(path, (dbPath) => {
    const observation = readRoutingObservations(dbPath, DAY, NOW).rows[0];
    assert.equal(observation?.longPromptSamples, 2);
    assert.equal(observation?.cachedPromptSamples, 1);
  });
});

test("readRoutingObservations: 文件不存在与窗口非法都降级为不可用", () => {
  const missing = readRoutingObservations(join(tmpdir(), "definitely-missing-obs.db"), DAY, NOW);
  assert.equal(missing.available, false);
  assert.match(missing.note ?? "", /不存在/);

  const path = makeDb([row()]);
  withDb(path, (dbPath) => {
    const badWindow = readRoutingObservations(dbPath, 0, NOW);
    assert.equal(badWindow.available, false);
    assert.match(badWindow.note ?? "", /窗口无效/);
  });
});

test("readRoutingObservations: 模型名归一为小写去空白，账号精确匹配", () => {
  const path = makeDb([
    row({ model: "  GPT-5  " }),
    row({ model: "gpt-5", account_id: "ACC-2" }),
  ]);
  withDb(path, (dbPath) => {
    const rows = readRoutingObservations(dbPath, DAY, NOW).rows;
    assert.equal(rows.length, 2);
    // 账号原样保留（精确匹配，不改大小写），按账号 id 排序。
    assert.equal(rows[0]?.accountId, "ACC-2");
    assert.equal(rows[0]?.model, "gpt-5");
    assert.equal(rows[1]?.accountId, "acc-1");
    assert.equal(rows[1]?.model, "gpt-5");
  });
});
