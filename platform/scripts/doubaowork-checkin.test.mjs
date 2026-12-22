/**
 * doubaowork-checkin.mjs 的离线测试：假接口只用本地随机端口（127.0.0.1:0），
 * 不碰真实 8480/3065；不执行真实领取。
 */
import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyClaim,
  confirmFromRecords,
  doubaoAccountsFromCenter,
  readAdminToken,
  readState,
  requestJson,
  resolveBaseUrl,
  runCheckin,
  todayKey,
  writeState,
  logLine,
  acquireLock,
  PROVIDER,
  STATE_FILE,
} from "./doubaowork-checkin.mjs";

/** 起一个本地假控制面；routes: { path: { GET?, POST? } } 返回 JSON 或抛错。 */
async function startFakeServer(routes) {
  const server = createHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const handler = routes[request.url.split("?")[0]]?.[request.method];
      if (!handler) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not found" }));
        return;
      }
      try {
        const result = handler({ body: body ? JSON.parse(body) : {} });
        if (result instanceof Error) {
          response.writeHead(result.status ?? 500, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: result.message }));
          return;
        }
        response.writeHead(result.status ?? 200, { "content-type": "application/json" });
        response.end(JSON.stringify(result.body));
      } catch (error) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: String(error) }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(0, "127.0.0.1");
  });
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

const centerBody = (withDoubao, extra = {}) => ({
  daily: {
    providers: withDoubao
      ? [{ id: PROVIDER, label: "豆包工作", accounts: [{ id: "doubao-1", name: "豆包一号", checkedInToday: false, streakDays: 3 }], doneCount: 0, totalCount: 1 }]
      : [{ id: "workbuddy", label: "WorkBuddy", accounts: [], doneCount: 0, totalCount: 0 }],
    outOfScope: [],
    todayDone: 0,
    todayEligible: 0,
  },
  extras: {},
  auto: {},
  history: [],
  ...extra,
});

const claimSuccess = { results: [{ id: "doubao-1", claim: { success: true, outcome: "claimed" } }], succeeded: 1, total: 1, skipped: 0, failed: 0, failedCount: 0 };
const claimCaptcha = { results: [{ id: "doubao-1", claim: { success: false, outcome: "captcha", message: "需要验证码" } }] };
const recordsBody = (rows) => ({ records: rows, total: rows.length });

/** 2026-12-14 00:15 UTC → 北京时间 08:15，同日；16:00 UTC → 北京次日 00:00。 */
const NOW_UTC_0015 = () => new Date("2026-12-14T00:15:00Z").getTime();
const NOW_UTC_1600 = () => new Date("2026-12-14T16:00:00Z").getTime();

describe("doubaoAccountsFromCenter", () => {
  it("无 doubaowork 分组时返回 supported=false", () => {
    const parsed = doubaoAccountsFromCenter(centerBody(false));
    assert.equal(parsed.supported, false);
    assert.deepEqual(parsed.accounts, []);
  });
  it("有分组时返回账号与计数", () => {
    const parsed = doubaoAccountsFromCenter(centerBody(true));
    assert.equal(parsed.supported, true);
    assert.equal(parsed.accounts.length, 1);
    assert.equal(parsed.accounts[0].id, "doubao-1");
    assert.equal(parsed.doneCount, 0);
    assert.equal(parsed.totalCount, 1);
  });
  it("分组存在但 accounts 非数组时安全降级", () => {
    const parsed = doubaoAccountsFromCenter({ daily: { providers: [{ id: PROVIDER, accounts: null }] } });
    assert.equal(parsed.supported, true);
    assert.deepEqual(parsed.accounts, []);
  });
  it("daily 缺失或 providers 非数组时 invalid 失败关闭", () => {
    assert.equal(doubaoAccountsFromCenter({}).invalid, true);
    assert.equal(doubaoAccountsFromCenter({ daily: {} }).invalid, true);
    assert.equal(doubaoAccountsFromCenter({ daily: { providers: "x" } }).invalid, true);
  });
});

describe("classifyClaim", () => {
  it("claim.success=true 判 claimed", () => {
    assert.equal(classifyClaim({ status: 200, body: claimSuccess, accountId: "doubao-1" }).outcome, "claimed");
  });
  it("captcha 判 needs_login", () => {
    assert.equal(classifyClaim({ status: 200, body: claimCaptcha, accountId: "doubao-1" }).outcome, "needs_login");
  });
  it("401/403 判 needs_login", () => {
    assert.equal(classifyClaim({ status: 401, body: {}, accountId: "doubao-1" }).outcome, "needs_login");
  });
  it("claim 失败判 failed", () => {
    const outcome = classifyClaim({ status: 200, body: { results: [{ id: "x", claim: { success: false } }] }, accountId: "x" }).outcome;
    assert.equal(outcome, "failed");
  });
  it("响应里没有目标 accountId 的行判 no_matching_result", () => {
    const outcome = classifyClaim({ status: 200, body: { results: [{ id: "other-account", claim: { success: true } }] }, accountId: "doubao-1" }).outcome;
    assert.equal(outcome, "failed");
    assert.equal(classifyClaim({ status: 200, body: { results: [{ id: "doubao-1", claim: { success: true } }] }, accountId: "doubao-1" }).outcome, "claimed");
  });
  it("非 2xx HTTP 判 failed", () => {
    assert.equal(classifyClaim({ status: 500, body: {}, accountId: "doubao-1" }).outcome, "failed");
  });
});

describe("confirmFromRecords", () => {
  it("当天 success 行确认成功", () => {
    const confirm = confirmFromRecords({ records: [{ accountId: "doubao-1", date: "2026-12-14", outcome: "success", message: "领取 100" }], accountId: "doubao-1", today: "2026-12-14" });
    assert.equal(confirm.confirmed, true);
  });
  it("already 也算确认（今日已领取）", () => {
    const confirm = confirmFromRecords({ records: [{ accountId: "doubao-1", date: "2026-12-14", outcome: "already" }], accountId: "doubao-1", today: "2026-12-14" });
    assert.equal(confirm.confirmed, true);
  });
  it("pending 不确认", () => {
    const confirm = confirmFromRecords({ records: [{ accountId: "doubao-1", date: "2026-12-14", outcome: "pending" }], accountId: "doubao-1", today: "2026-12-14" });
    assert.equal(confirm.confirmed, false);
    assert.equal(confirm.reason, "pending");
  });
  it("无记录不确认", () => {
    const confirm = confirmFromRecords({ records: [], accountId: "doubao-1", today: "2026-12-14" });
    assert.equal(confirm.confirmed, false);
    assert.equal(confirm.reason, "no_record");
  });
});

describe("todayKey — Asia/Shanghai 日期", () => {
  it("UTC 00:15 → 北京 08:15 同日", () => {
    assert.equal(todayKey(NOW_UTC_0015), "2026-12-14");
  });
  it("UTC 16:00 → 北京次日 00:00", () => {
    assert.equal(todayKey(NOW_UTC_1600), "2026-12-15");
  });
});

describe("readAdminToken", () => {
  const saved = { platform: process.env.PLATFORM_ADMIN_TOKEN, doubao: process.env.DOUBAOWORK_ADMIN_TOKEN };
  afterEach(() => {
    delete process.env.PLATFORM_ADMIN_TOKEN;
    delete process.env.DOUBAOWORK_ADMIN_TOKEN;
  });
  it("优先 env PLATFORM_ADMIN_TOKEN", () => {
    process.env.PLATFORM_ADMIN_TOKEN = "env-token";
    assert.equal(readAdminToken(), "env-token");
  });
  it("其次 DOUBAOWORK_ADMIN_TOKEN", () => {
    process.env.DOUBAOWORK_ADMIN_TOKEN = "env-token";
    assert.equal(readAdminToken(), "env-token");
  });
  it("无 env 时报缺 admin-token 文件（不读 CLI）", () => {
    assert.throws(() => readAdminToken({}, { tokenFile: join(tmpdir(), "doubao-missing-admin-token.txt") }), /admin token file missing/);
  });
});

describe("resolveBaseUrl", () => {
  it("默认 127.0.0.1:8480，去尾斜杠", () => {
    assert.equal(resolveBaseUrl({}), "http://127.0.0.1:8480");
    assert.equal(resolveBaseUrl({ PLATFORM_URL: "http://127.0.0.1:8480/" }), "http://127.0.0.1:8480");
  });
  it("env PLATFORM_URL 生效", () => {
    assert.equal(resolveBaseUrl({ PLATFORM_URL: "http://10.0.0.5:9000" }), "http://10.0.0.5:9000");
  });
});

describe("requestJson", () => {
  it("网络失败抛 NetworkError（不吞成假响应）", async () => {
    const fake = async () => { throw new Error("ECONNREFUSED"); };
    await assert.rejects(() => requestJson(fake, "http://127.0.0.1:9/x", { token: "t", path: "x" }), (error) => {
      assert.equal(error.name, "NetworkError");
      assert.equal(error.path, "x");
      return true;
    });
  });
  it("正常返回 status 与 body", async () => {
    const fake = async (url) => ({
      status: 201,
      text: async () => JSON.stringify({ ok: true }),
    });
    const result = await requestJson(fake, "http://x/y", { token: "t" });
    assert.equal(result.status, 201);
    assert.deepEqual(result.body, { ok: true });
  });
});

describe("state 原子写与失败关闭", () => {
  const dir = mkdtempSync(join(tmpdir(), "doubao-checkin-"));
  const file = join(dir, "state.json");
  after(() => rmSync(dir, { recursive: true, force: true }));
  it("writeState 后 readState 可读，再写不串档", () => {
    writeState(file, { version: 1, updatedAt: "2026-12-14T00:00:00Z", byDate: { "2026-12-14": { "doubao-1": { outcome: "success" } } } });
    const first = readState(file);
    assert.equal(first.byDate["2026-12-14"]["doubao-1"].outcome, "success");
    writeState(file, { version: 1, updatedAt: null, byDate: {} });
    assert.deepEqual(readState(file).byDate, {});
  });
  it("坏 JSON 失败关闭：抛错而不是降级为空状态", () => {
    writeFileSync(file, "{not json");
    assert.throws(() => readState(file), /corrupt/);
  });
  it("byDate 非对象失败关闭", () => {
    writeFileSync(file, JSON.stringify({ version: 1, byDate: [] }));
    assert.throws(() => readState(file), /corrupt/);
  });
});

describe("logLine 白名单", () => {
  it("只保留白名单字段，丢弃凭据与自由文本", () => {
    const line = JSON.parse(logLine({
      mode: "claim", provider: PROVIDER, date: "2026-12-14", supported: true, accounts: 1, claimed: 0,
      token: "secret-token", adminToken: "secret-token", message: "自由文本应被丢弃",
      center: { doneCount: 0, totalCount: 1, extra: "drop" },
      status: [{ id: "doubao-1", checkedInToday: false, streakDays: 3, name: "豆包一号" }],
      records: [{ accountId: "doubao-1", date: "2026-12-14", outcome: "success", message: "drop" }],
    }));
    assert.equal(line.token, undefined);
    assert.equal(line.adminToken, undefined);
    assert.equal(line.message, undefined);
    assert.equal(line.center.extra, undefined);
    assert.equal(line.status[0].name, undefined);
    assert.equal(line.records[0].message, undefined);
    assert.equal(line.center.doneCount, 0);
    assert.equal(line.status[0].id, "doubao-1");
    assert.equal(line.records[0].outcome, "success");
  });
});

describe("acquireLock — wx 独占", () => {
  const dir = mkdtempSync(join(tmpdir(), "doubao-lock-"));
  const file = join(dir, "lock");
  after(() => rmSync(dir, { recursive: true, force: true }));
  it("成功创建并释放", () => {
    const lock = acquireLock(file, { now: NOW_UTC_0015 });
    assert.equal(existsSyncForTest(file), true);
    lock.release();
    assert.equal(existsSyncForTest(file), false);
  });
  it("锁存在（新鲜）时不抢，抛错", () => {
    acquireLock(file, { now: NOW_UTC_0015 });
    assert.throws(() => acquireLock(file, { now: NOW_UTC_0015 }), /held by another run/);
    // 清理，避免影响后续
    rmSync(file, { force: true });
  });
  it("读不懂的锁按占用处理，不误删", () => {
    writeFileSync(file, "garbage");
    assert.throws(() => acquireLock(file, { now: NOW_UTC_0015 }), /held by another run/);
    assert.equal(readFileSyncForTest(file), "garbage");
    rmSync(file, { force: true });
  });
  it("陈旧锁但 PID 仍活 → 不抢活进程锁", async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
    try {
      writeFileSync(file, JSON.stringify({ pid: child.pid, at: "2020-01-01T00:00:00.000Z" }));
      assert.throws(() => acquireLock(file, { now: NOW_UTC_0015, staleMs: 1000 }), /live process/);
      // 锁未被误删
      assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, child.pid);
    } finally {
      child.kill();
      rmSync(file, { force: true });
    }
  });
  it("陈旧锁且 PID 已死 → 可接管一次", async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const pid = child.pid;
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    writeFileSync(file, JSON.stringify({ pid, at: "2020-01-01T00:00:00.000Z" }));
    const lock = acquireLock(file, { now: NOW_UTC_0015, staleMs: 1000 });
    assert.equal(lock.staleTaken, true);
    lock.release();
    assert.equal(existsSync(file), false);
  });
});

function existsSyncForTest(p) { return existsSync(p); }
function readFileSyncForTest(p) { return readFileSync(p, "utf8"); }

describe("runCheckin — 只读模式", () => {
  it("--status 不提交任何领取请求", async () => {
    const server = await startFakeServer({
      "/api/agent2api/checkin-center": { GET: () => ({ body: centerBody(true) }) },
    });
    try {
      const run = await runCheckin({
        mode: "status",
        client: {
          baseUrl: server.baseUrl,
          token: "test-token",
          fetchImpl: fetch,
          center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
          claimAccount: () => { throw new Error("claim must not be called in status mode"); },
          records: () => { throw new Error("records must not be called in status mode"); },
        },
      });
      assert.equal(run.summary.mode, "status");
      assert.equal(run.summary.supported, true);
      assert.equal(run.summary.accounts, 1);
      assert.equal(run.summary.claimed, 0);
      assert.equal(run.fatal, false);
    } finally {
      await server.close();
    }
  });
  it("引擎无 doubaowork 分组 → unsupported，不领取", async () => {
    const server = await startFakeServer({
      "/api/agent2api/checkin-center": { GET: () => ({ body: centerBody(false) }) },
    });
    try {
      const run = await runCheckin({
        mode: "claim",
        client: {
          baseUrl: server.baseUrl,
          token: "test-token",
          fetchImpl: fetch,
          center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
          claimAccount: () => { throw new Error("must not claim unsupported provider"); },
          records: () => { throw new Error("must not read records for unsupported provider"); },
        },
      });
      assert.equal(run.summary.supported, false);
      assert.equal(run.summary.reason, "unsupported");
      assert.equal(run.summary.claimed, 0);
    } finally {
      await server.close();
    }
  });
  it("--query 但 records 响应结构坏 → recordsUnavailable，不崩溃", async () => {
    const server = await startFakeServer({
      "/api/agent2api/checkin-center": { GET: () => ({ body: centerBody(true) }) },
      "/api/agent2api/checkin-records": { GET: () => ({ body: { total: 1 } }) },
    });
    try {
      const run = await runCheckin({
        mode: "query",
        client: {
          baseUrl: server.baseUrl,
          token: "test-token",
          fetchImpl: fetch,
          center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
          claimAccount: () => { throw new Error("must not claim"); },
          records: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-records`, { token: "test-token", path: "checkin-records" }),
        },
      });
      assert.equal(run.summary.recordsUnavailable, true);
      assert.equal(run.fatal, false);
    } finally {
      await server.close();
    }
  });
});

describe("runCheckin — claim 模式", () => {
  const dir = mkdtempSync(join(tmpdir(), "doubao-claim-"));
  const stateFile = join(dir, "state.json");
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function clientWith({ claim, records, centerBody: center = centerBody(true), accountId = "doubao-1" }) {
    const recordsValue = typeof records === "function" ? records : () => records;
    const routes = {
      "/api/agent2api/checkin-center": { GET: () => ({ body: center }) },
      "/api/agent2api/checkin-records": { GET: () => ({ body: recordsValue() }) },
    };
    if (claim) routes[`/api/agent2api/accounts/${accountId}/checkin`] = { POST: () => ({ body: claim }) };
    const server = await startFakeServer(routes);
    return {
      client: {
        baseUrl: server.baseUrl,
        token: "test-token",
        fetchImpl: fetch,
        center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
        claimAccount: (id) => requestJson(fetch, `${server.baseUrl}/api/agent2api/accounts/${encodeURIComponent(id)}/checkin`, { method: "POST", token: "test-token", path: `accounts/${id}/checkin` }),
        records: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-records?provider=doubaowork&limit=100`, { token: "test-token", path: "checkin-records" }),
      },
      close: server.close,
    };
  }

  it("领取成功且回读确认后落 success", async () => {
    const { client, close } = await clientWith({
      claim: claimSuccess,
      records: recordsBody([{ accountId: "doubao-1", date: "2026-12-14", outcome: "success", message: "领取 100" }]),
    });
    try {
      const run = await runCheckin({ mode: "claim", client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(run.summary.claimed, 1);
      assert.equal(run.state.byDate["2026-12-14"]["doubao-1"].outcome, "success");
    } finally {
      await close();
    }
  });

  it("claim 前先持久化 in_flight（崩溃窗口可恢复）", async () => {
    const server = await startFakeServer({
      "/api/agent2api/checkin-center": { GET: () => ({ body: centerBody(true) }) },
      "/api/agent2api/checkin-records": { GET: () => ({ body: recordsBody([]) }) },
    });
    try {
      await assert.rejects(() => runCheckin({
        mode: "claim",
        stateFile,
        lockFile: join(dir, "state.lock"),
        now: NOW_UTC_0015,
        client: {
          baseUrl: server.baseUrl,
          token: "test-token",
          fetchImpl: fetch,
          center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
          claimAccount: () => { throw new Error("simulated crash"); },
          records: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-records`, { token: "test-token", path: "records" }),
        },
      }), /simulated crash/);
      const persisted = readState(stateFile);
      assert.equal(persisted.byDate["2026-12-14"]["doubao-1"].outcome, "in_flight");
    } finally {
      await server.close();
    }
  });

  it("当天已 success 不再重复提交领取", async () => {
    writeState(stateFile, { version: 1, updatedAt: "2026-12-14T00:00:00Z", byDate: { "2026-12-14": { "doubao-1": { outcome: "success" } } } });
    const { client, close } = await clientWith({ claim: null, records: recordsBody([]) });
    try {
      const run = await runCheckin({ mode: "claim", client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(run.summary.skipped, 1);
      assert.equal(run.summary.claimed, 0);
    } finally {
      await close();
    }
  });

  it("回读 pending 不标成功，记 unconfirmed；--force 也不再次 claim", async () => {
    const routes = {
      "/api/agent2api/checkin-center": { GET: () => ({ body: centerBody(true) }) },
      "/api/agent2api/accounts/doubao-1/checkin": { POST: () => ({ body: claimSuccess }) },
      "/api/agent2api/checkin-records": { GET: () => ({ body: recordsBody([{ accountId: "doubao-1", date: "2026-12-14", outcome: "pending" }]) }) },
    };
    const server = await startFakeServer(routes);
    const client = {
      baseUrl: server.baseUrl,
      token: "test-token",
      fetchImpl: fetch,
      center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
      claimAccount: (id) => requestJson(fetch, `${server.baseUrl}/api/agent2api/accounts/${encodeURIComponent(id)}/checkin`, { method: "POST", token: "test-token", path: `accounts/${id}/checkin` }),
      records: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-records?provider=doubaowork&limit=100`, { token: "test-token", path: "checkin-records" }),
    };
    try {
      const first = await runCheckin({ mode: "claim", client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(first.summary.claimed, 0);
      assert.equal(first.summary.unconfirmed, 1);
      assert.equal(first.state.byDate["2026-12-14"]["doubao-1"].outcome, "unconfirmed");

      // 台账后来确认 success → --force 重跑只读回查，不再提交 claim
      routes["/api/agent2api/checkin-records"] = { GET: () => ({ body: recordsBody([{ accountId: "doubao-1", date: "2026-12-14", outcome: "success" }]) }) };
      const confirmed = await runCheckin({ mode: "claim", force: true, client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(confirmed.summary.claimed, 1);
      assert.equal(confirmed.state.byDate["2026-12-14"]["doubao-1"].outcome, "success");
    } finally {
      await server.close();
    }
  });

  it("in_flight（上次中断）--force 也只读回查，绝不再次 claim", async () => {
    writeState(stateFile, { version: 1, updatedAt: "2026-12-14T00:00:00Z", byDate: { "2026-12-14": { "doubao-1": { outcome: "in_flight" } } } });
    const { client, close } = await clientWith({
      claim: claimSuccess,
      records: recordsBody([{ accountId: "doubao-1", date: "2026-12-14", outcome: "success" }]),
    });
    try {
      const run = await runCheckin({ mode: "claim", force: true, client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(run.summary.claimed, 1);
      assert.equal(run.state.byDate["2026-12-14"]["doubao-1"].outcome, "success");
    } finally {
      await close();
    }
  });

  it("network_error 不确定，--force 仍只读回查", async () => {
    writeState(stateFile, { version: 1, updatedAt: "2026-12-14T00:00:00Z", byDate: { "2026-12-14": { "doubao-1": { outcome: "network_error" } } } });
    const { client, close } = await clientWith({
      claim: claimSuccess,
      records: recordsBody([{ accountId: "doubao-1", date: "2026-12-14", outcome: "success" }]),
    });
    try {
      const run = await runCheckin({ mode: "claim", force: true, client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(run.summary.claimed, 1);
      assert.equal(run.state.byDate["2026-12-14"]["doubao-1"].outcome, "success");
    } finally {
      await close();
    }
  });

  it("failed 可能已生效（5xx/解析失败都可能已提交），--force 也只读回查不重发", async () => {
    writeState(stateFile, { version: 1, updatedAt: "2026-12-14T00:00:00Z", byDate: { "2026-12-14": { "doubao-1": { outcome: "failed", reason: "http_500" } } } });
    const claimRoute = { POST: () => { claimRoute.__postCalls = (claimRoute.__postCalls ?? 0) + 1; return { body: claimSuccess }; } };
    const routes = {
      "/api/agent2api/checkin-center": { GET: () => ({ body: centerBody(true) }) },
      "/api/agent2api/accounts/doubao-1/checkin": claimRoute,
      "/api/agent2api/checkin-records": { GET: () => ({ body: recordsBody([{ accountId: "doubao-1", date: "2026-12-14", outcome: "success" }]) }) },
    };
    const server = await startFakeServer(routes);
    const client = {
      baseUrl: server.baseUrl,
      token: "test-token",
      fetchImpl: fetch,
      center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
      claimAccount: (id) => requestJson(fetch, `${server.baseUrl}/api/agent2api/accounts/${encodeURIComponent(id)}/checkin`, { method: "POST", token: "test-token", path: `accounts/${id}/checkin` }),
      records: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-records?provider=doubaowork&limit=100`, { token: "test-token", path: "checkin-records" }),
    };
    try {
      const run = await runCheckin({ mode: "claim", force: true, client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      // failed 视为可能已提交：只读回查确认 success，不再 POST claim
      assert.equal(run.summary.claimed, 1);
      assert.equal(run.summary.failed, 0);
      assert.equal(run.state.byDate["2026-12-14"]["doubao-1"].outcome, "success");
      // 假接口若被再次 POST 会失败：路由在第一次 GET 后保持，但 run 不应再调用
      assert.equal(routes["/api/agent2api/accounts/doubao-1/checkin"].__postCalls ?? 0, 0);
    } finally {
      await server.close();
    }
  });

  it("当天已出站 claim（needs_login/captcha/401/403）→ --force 也只读回查，绝不重发", async () => {
    for (const outcome of ["needs_login", "failed"]) {
      writeState(stateFile, { version: 1, updatedAt: "2026-12-14T00:00:00Z", byDate: { "2026-12-14": { "doubao-1": { outcome } } } });
      const claimRoute = { POST: () => { claimRoute.__postCalls = (claimRoute.__postCalls ?? 0) + 1; return { body: claimSuccess }; } };
      const routes = {
        "/api/agent2api/checkin-center": { GET: () => ({ body: centerBody(true) }) },
        "/api/agent2api/accounts/doubao-1/checkin": claimRoute,
        "/api/agent2api/checkin-records": { GET: () => ({ body: recordsBody([{ accountId: "doubao-1", date: "2026-12-14", outcome: "success" }]) }) },
      };
      const server = await startFakeServer(routes);
      const client = {
        baseUrl: server.baseUrl,
        token: "test-token",
        fetchImpl: fetch,
        center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
        claimAccount: (id) => requestJson(fetch, `${server.baseUrl}/api/agent2api/accounts/${encodeURIComponent(id)}/checkin`, { method: "POST", token: "test-token", path: `accounts/${id}/checkin` }),
        records: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-records?provider=doubaowork&limit=100`, { token: "test-token", path: "checkin-records" }),
      };
      try {
        const run = await runCheckin({ mode: "claim", force: true, client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
        assert.equal((claimRoute.__postCalls ?? 0), 0, `outcome=${outcome} 不应再次 POST claim`);
        assert.equal(run.state.byDate["2026-12-14"]["doubao-1"].outcome, "success");
      } finally {
        await server.close();
      }
    }
  });

  it("available=false 跳过，不提交领取", async () => {
    const center = centerBody(true);
    center.daily.providers[0].accounts[0].available = false;
    const { client, close } = await clientWith({ claim: null, records: recordsBody([]), centerBody: center });
    try {
      const run = await runCheckin({ mode: "claim", client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(run.summary.skipped, 1);
      assert.equal(run.state.byDate["2026-12-14"]["doubao-1"].outcome, "skipped_unavailable");
    } finally {
      await close();
    }
  });

  it("checkedInToday=true 跳过，不提交领取", async () => {
    const center = centerBody(true);
    center.daily.providers[0].accounts[0].checkedInToday = true;
    const { client, close } = await clientWith({ claim: null, records: recordsBody([]), centerBody: center });
    try {
      const run = await runCheckin({ mode: "claim", client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(run.summary.skipped, 1);
      assert.equal(run.state.byDate["2026-12-14"]["doubao-1"].outcome, "skipped_already");
    } finally {
      await close();
    }
  });

  it("captcha/需登录即停该账号，不自动重试", async () => {
    const { client, close } = await clientWith({
      claim: claimCaptcha,
      records: recordsBody([]),
    });
    try {
      const run = await runCheckin({ mode: "claim", client, stateFile, lockFile: join(dir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(run.summary.needsLogin, 1);
      assert.equal(run.summary.claimed, 0);
      assert.equal(run.state.byDate["2026-12-14"]["doubao-1"].outcome, "needs_login");
    } finally {
      await close();
    }
  });

  it("网络错误不认为账号坏，记 networkErrors", async () => {
    const brokenFetch = (url, init) => {
      if (String(url).includes("/checkin-center")) {
        return new Response(JSON.stringify(centerBody(true)), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error("ECONNREFUSED");
    };
    const server = await startFakeServer({
      "/api/agent2api/checkin-center": { GET: () => ({ body: centerBody(true) }) },
    });
    try {
      const run = await runCheckin({
        mode: "claim",
        stateFile,
        lockFile: join(dir, "state.lock"),
        now: NOW_UTC_0015,
        client: {
          baseUrl: server.baseUrl,
          token: "test-token",
          fetchImpl: brokenFetch,
          center: () => requestJson(brokenFetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
          claimAccount: () => requestJson(brokenFetch, `${server.baseUrl}/api/agent2api/accounts/doubao-1/checkin`, { method: "POST", token: "test-token", path: "claim" }),
          records: () => requestJson(brokenFetch, `${server.baseUrl}/api/agent2api/checkin-records`, { token: "test-token", path: "records" }),
        },
      });
      assert.equal(run.summary.networkErrors, 1);
      assert.equal(run.summary.claimed, 0);
      assert.equal(run.state.byDate["2026-12-14"]["doubao-1"].outcome, "network_error");
    } finally {
      await server.close();
    }
  });

  it("签到中心不可达时 fatal 退出", async () => {
    const run = await runCheckin({
      mode: "claim",
      stateFile,
      lockFile: join(dir, "state.lock"),
      client: {
        baseUrl: "http://127.0.0.1:1",
        token: "test-token",
        fetchImpl: fetch,
        center: () => requestJson(fetch, "http://127.0.0.1:1/api/agent2api/checkin-center", { token: "test-token" }),
        claimAccount: () => { throw new Error("must not run"); },
        records: () => { throw new Error("must not run"); },
      },
    });
    assert.equal(run.fatal, true);
    assert.equal(run.summary.networkErrors, 1);
    assert.equal(run.summary.reason, "center_unreachable");
  });

  it("坏状态文件失败关闭，不降级空状态（防重复领取）", async () => {
    const badDir = mkdtempSync(join(tmpdir(), "doubao-badstate-"));
    const badState = join(badDir, "state.json");
    writeFileSync(badState, "{not json");
    const { client, close } = await clientWith({ claim: null, records: recordsBody([]) });
    try {
      const run = await runCheckin({ mode: "claim", client, stateFile: badState, lockFile: join(badDir, "state.lock"), now: NOW_UTC_0015 });
      assert.equal(run.fatal, true);
      assert.equal(run.summary.reason, "state_corrupt");
    } finally {
      await close();
      rmSync(badDir, { recursive: true, force: true });
    }
  });

  it("拿锁后才读 state：锁被占用时即使 state 损坏也不读 state（先锁后读）", async () => {
    const badDir = mkdtempSync(join(tmpdir(), "doubao-order-"));
    const badState = join(badDir, "state.json");
    writeFileSync(badState, "{not json");
    // 先占住新鲜锁，再跑 claim：应抛锁错误，而不是 state_corrupt
    const holder = acquireLock(join(badDir, "state.lock"), { now: NOW_UTC_0015 });
    const server = await startFakeServer({
      "/api/agent2api/checkin-center": { GET: () => ({ body: centerBody(true) }) },
    });
    try {
      await assert.rejects(() => runCheckin({
        mode: "claim",
        stateFile: badState,
        lockFile: join(badDir, "state.lock"),
        now: NOW_UTC_0015,
        client: {
          baseUrl: server.baseUrl,
          token: "test-token",
          fetchImpl: fetch,
          center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
          claimAccount: () => { throw new Error("must not reach claim"); },
          records: () => { throw new Error("must not reach records"); },
        },
      }), /held by another run/);
    } finally {
      await server.close();
      holder.release();
      rmSync(badDir, { recursive: true, force: true });
    }
  });

  it("响应无 daily.providers 数组时 invalid 失败关闭，不当 unsupported", async () => {
    const server = await startFakeServer({
      "/api/agent2api/checkin-center": { GET: () => ({ body: { daily: { providers: "oops" } } }) },
    });
    try {
      const run = await runCheckin({
        mode: "claim",
        stateFile,
        lockFile: join(dir, "state.lock"),
        now: NOW_UTC_0015,
        client: {
          baseUrl: server.baseUrl,
          token: "test-token",
          fetchImpl: fetch,
          center: () => requestJson(fetch, `${server.baseUrl}/api/agent2api/checkin-center`, { token: "test-token" }),
          claimAccount: () => { throw new Error("must not claim on invalid response"); },
          records: () => { throw new Error("must not read records on invalid response"); },
        },
      });
      assert.equal(run.fatal, true);
      assert.equal(run.summary.reason, "response_invalid");
    } finally {
      await server.close();
    }
  });
});

describe("STATE_FILE 常量", () => {
  it("指向 platform/data 下状态文件", () => {
    assert.match(STATE_FILE, /doubaowork-checkin-state\.json$/);
  });
});
