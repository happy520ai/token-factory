import assert from "node:assert/strict";
import { readFileSync as readSource } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import vm from "node:vm";

const { join, resolve } = posix;

const source = readSource(new URL("./sample-routing-models.mjs", import.meta.url), "utf8")
  .replace(/^import .*;\r?\n/gm, "")
  .replaceAll("import.meta.url", '"file:///mock/platform/scripts/sample-routing-models.mjs"');

function harness({ args = [], initialRows = [], catalog = ["pool/new-model"], engineRow = null, content = "visible" } = {}) {
  const files = new Map([
    ["/mock/platform/data/admin-token.txt", "test-token"],
    ["/mock/platform/data/routing-reference/model-samples.jsonl", initialRows.map((row) => JSON.stringify(row)).join("\n") + (initialRows.length ? "\n" : "")],
  ]);
  const directories = new Set();
  const writes = [];
  const posts = [];
  const logs = [];
  let dbClosed = false;
  const fs = {
    existsSync(path) { return files.has(path); },
    readFileSync(path) {
      if (!files.has(path)) throw new Error(`Unexpected read: ${path}`);
      return files.get(path);
    },
    mkdirSync(path, options = {}) {
      if (directories.has(path) && !options.recursive) {
        const error = new Error("EEXIST");
        error.code = "EEXIST";
        throw error;
      }
      directories.add(path);
    },
    appendFileSync(path, value) {
      files.set(path, (files.get(path) ?? "") + value);
      writes.push({ kind: "append", path, value });
    },
    writeFileSync(path, value) {
      files.set(path, value);
      writes.push({ kind: "write", path, value });
    },
  };
  class MockDatabaseSync {
    constructor() {}
    prepare(sql) {
      if (sql.includes("SUM(CASE WHEN status")) return { all: () => [] };
      if (sql.includes("COALESCE(MAX(row_id)")) return { get: () => ({ id: 0 }) };
      if (sql.includes("SELECT row_id, model, account_id")) return { get: () => engineRow };
      throw new Error(`Unexpected SQL: ${sql}`);
    }
    close() { dbClosed = true; }
  }
  const eventPayload = content === null ? "data: [DONE]\n\n" :
    `data: ${JSON.stringify({ choices: [{ delta: { content } }], usage: { completion_tokens: 40 } })}\n\ndata: [DONE]\n\n`;
  const fetch = async (url, options = {}) => {
    if (options.method === "POST") {
      posts.push({ url, options });
      const bytes = new TextEncoder().encode(eventPayload);
      let read = false;
      return {
        ok: true, status: 200,
        headers: { get: () => "text/event-stream" },
        body: { getReader: () => ({
          async read() {
            if (read) return { done: true };
            read = true;
            return { done: false, value: bytes };
          },
          async cancel() {},
        }) },
      };
    }
    return { ok: true, status: 200, json: async () => ({ data: catalog.map((id) => ({ id, kind: "chat" })) }) };
  };
  const context = {
    mocks: { fs, path: { join, resolve }, url: { fileURLToPath: (url) => url.pathname }, sqlite: { DatabaseSync: MockDatabaseSync } },
    process: { argv: ["node", "sample-routing-models.mjs", ...args] },
    fetch,
    AbortSignal: { timeout: () => ({}) },
    TextDecoder,
    TextEncoder,
    URL,
    Date,
    JSON,
    Set,
    Map,
    Number,
    String,
    Math,
    Error,
    Promise,
    console: { log: (line) => logs.push(line) },
    setTimeout: (callback) => { queueMicrotask(callback); return 0; },
  };
  const wrapped = `(async () => {\nconst { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = mocks.fs;\nconst { join, resolve } = mocks.path;\nconst { fileURLToPath } = mocks.url;\nconst { DatabaseSync } = mocks.sqlite;\n${source}\n})()`;
  return {
    async execute() { return vm.runInNewContext(wrapped, context); },
    files, directories, writes, posts, logs,
    wasDbClosed: () => dbClosed,
  };
}

const eligibleEngineRow = {
  row_id: 1, model: "new-model", account_id: "acct-1", provider: "test",
  status: 200, duration_ms: 2_000, first_response_ms: 1_000,
  completion_tokens: 40, error: null, is_test: 0, attempts: 1,
};

test("default dry-run and --report never POST or append dispatch records", async () => {
  for (const args of [[], ["--report"]]) {
    const run = harness({ args });
    await run.execute();
    assert.equal(run.posts.length, 0);
    assert.equal(run.writes.some((write) => write.kind === "append"), false);
    assert.equal(run.wasDbClosed(), true);
  }
});

test("--run and --report together fail before any network request", async () => {
  const run = harness({ args: ["--run", "--report"] });
  await assert.rejects(run.execute(), /mutually exclusive/);
  assert.equal(run.posts.length, 0);
});

test("a previously dispatched logical key is not selected or retried", async () => {
  const run = harness({
    args: ["--run"],
    initialRows: [{ key: "oldmodel", id: "pool/old-model", phase: "dispatched", ts: 1 }],
    catalog: ["pool/old-model", "pool/new-model"],
    engineRow: eligibleEngineRow,
  });
  await run.execute();
  assert.equal(run.posts.length, 1);
  assert.match(run.posts[0].options.body, /pool\/new-model/);
  const records = run.files.get("/mock/platform/data/routing-reference/model-samples.jsonl").trim().split("\n").map(JSON.parse);
  assert.equal(records.filter((row) => row.key === "oldmodel" && row.phase === "dispatched").length, 1);
});

test("two concurrent runs share an atomic per-key lock and dispatch only once", async () => {
  const run = harness({ args: ["--run"], engineRow: eligibleEngineRow });
  await Promise.all([run.execute(), run.execute()]);
  assert.equal(run.posts.length, 1);
  assert.equal(run.directories.has("/mock/platform/data/routing-reference/dispatch-locks/newmodel"), true);
});

test("only visible successful output with at least one second engine timing is measured", async () => {
  const eligible = harness({ args: ["--run"], engineRow: eligibleEngineRow });
  await eligible.execute();
  const resultLine = eligible.files.get("/mock/platform/data/routing-reference/model-samples.jsonl")
    .trim().split("\n").map(JSON.parse).find((row) => row.phase === "completed");
  assert.equal(resultLine.tokensPerSecond, 40);
  assert.equal(resultLine.speedSource, "engine-request-log");

  const invisible = harness({ args: ["--run"], engineRow: eligibleEngineRow, content: null });
  await invisible.execute();
  const invisibleResult = invisible.files.get("/mock/platform/data/routing-reference/model-samples.jsonl")
    .trim().split("\n").map(JSON.parse).find((row) => row.phase === "completed");
  assert.equal(invisibleResult.outcome, "error");
  assert.equal(invisibleResult.tokensPerSecond, null);

  const shortWindow = harness({
    args: ["--run"],
    engineRow: { ...eligibleEngineRow, duration_ms: 1_999, first_response_ms: 1_000 },
  });
  await shortWindow.execute();
  const shortResult = shortWindow.files.get("/mock/platform/data/routing-reference/model-samples.jsonl")
    .trim().split("\n").map(JSON.parse).find((row) => row.phase === "completed");
  assert.equal(shortResult.tokensPerSecond, null);
  assert.equal(shortResult.speedSource, null);
});

test("report preserves duplicate audit records but counts each target once", async () => {
  const row = {
    key: "oldmodel", id: "pool/old-model", phase: "completed", outcome: "error",
    completionTokens: 0, tokensPerSecond: null, speedSource: null, engineSample: null,
  };
  const interrupted = { ...row, key: "interrupted", outcome: "interrupted" };
  const run = harness({
    args: ["--report"],
    initialRows: [
      { key: "oldmodel", phase: "dispatched" }, row,
      { key: "oldmodel", phase: "dispatched" }, row,
      { key: "interrupted", phase: "dispatched" }, interrupted,
    ],
  });
  await run.execute();
  const report = JSON.parse(run.files.get("/mock/platform/data/routing-reference/all-summary.json"));
  assert.equal(report.completed, 3);
  assert.equal(report.uniqueCompletedTargets, 2);
  assert.equal(report.duplicateDispatches, 1);
  assert.equal(report.interrupted, 1);
  assert.equal(report.pendingCompletions, 0);
  assert.equal(report.uniqueStats.error, 1);
  assert.equal(report.uniqueStats.interrupted, 1);
  assert.equal(report.results.length, 3);
  assert.equal(run.posts.length, 0);
});

test("report does not promote historical client-arrival or short-window rates", async () => {
  const common = {
    phase: "completed", outcome: "success", completionTokens: 40,
    reasoningChars: 0, elapsedMs: 2_000, firstContentMs: 1_000,
  };
  const run = harness({
    args: ["--report"],
    initialRows: [
      { ...common, key: "client", tokensPerSecond: 100, speedSource: "client-arrival", engineSample: null },
      { ...common, key: "short", tokensPerSecond: 400, speedSource: "engine-request-log",
        engineSample: { ...eligibleEngineRow, duration_ms: 1_999 } },
    ],
  });
  await run.execute();
  const report = JSON.parse(run.files.get("/mock/platform/data/routing-reference/all-summary.json"));
  assert.equal(report.measuredSpeed, 0);
  assert.equal(report.uniqueStats.measuredSpeed, 0);
  assert.equal(report.results[0].tokensPerSecond, null);
  assert.equal(report.results[1].tokensPerSecond, null);
  assert.equal(run.posts.length, 0);
});
