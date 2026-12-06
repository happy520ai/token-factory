import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import Fastify from "fastify";
import {
  importQuworkAccount,
  setQuworkRunnerForTest,
  type QuworkExecOptions,
  type QuworkSyncRunner,
} from "../src/quwork-onboard.js";
import { registerControlRoutes, requireAdmin } from "../src/routes.js";
import { PlatformService } from "../src/service.js";

const admin = "test-admin";

/** 捕获 runner 收到的参数，便于断言「参数固定 / 不接受任意 argv / env 已清洗」。 */
function recordingRunner(stdout = JSON.stringify({
  providerId: "quwork",
  accountId: "account-1",
  created: true,
  accountCreated: true,
  tokenSynced: true,
  alias: "面板别名",
  secretToken: "SHOULD-NOT-LEAK",
})): { runner: QuworkSyncRunner; calls: Array<{ scriptPath: string; args: string[]; options: QuworkExecOptions }> } {
  const calls: Array<{ executablePath: string; args: string[]; options: QuworkExecOptions }> = [];
  const runner: QuworkSyncRunner = async (executablePath, args, options) => {
    calls.push({ executablePath, args, options });
    return { stdout, stderr: "internal stderr that must never reach the client" };
  };
  return { runner, calls };
}

beforeEach(() => setQuworkRunnerForTest(null));
afterEach(() => setQuworkRunnerForTest(null));

// ── module-level ───────────────────────────────────────────────────────

test("quwork onboard: runner receives fixed args and a sanitized env", async () => {
  const { runner, calls } = recordingRunner();
  const result = await importQuworkAccount({ name: "  面板名  ", runner });
  assert.equal(calls.length, 1);
  const { executablePath, args, options } = calls[0];
  // 用 node 本身执行，args 以固定绝对脚本路径开头（指向 scripts/quwork-sync.mjs）
  assert.equal(executablePath, process.execPath);
  assert.ok(args.length >= 1, "args should carry the script path");
  assert.ok(/[\\/]scripts[\\/]quwork-sync\.mjs$/.test(args[0]), args[0]);
  assert.equal(options.shell, false);
  assert.equal(options.timeout, 60_000);
  assert.ok(options.maxBuffer > 0);
  // env 继承进程但剥掉会改变目标的变量
  assert.equal(options.env.ENGINE_BASE, undefined);
  assert.equal(options.env.PLATFORM_BASE, undefined);
  assert.equal(options.env.QURWORK_DB, undefined);
  // 脚本路径之后只产出 --json + --name，name 已去空格
  assert.deepEqual(args.slice(1), ["--json", "--name", "面板名"]);
  // 出参只保留白名单字段，未回传脚本原文里的 secretToken
  assert.deepEqual(result, {
    providerId: "quwork",
    accountId: "account-1",
    created: true,
    accountCreated: true,
    tokenSynced: true,
    alias: "面板别名",
  });
});

test("quwork onboard: non-boolean status fields are rejected (strict whitelist)", async () => {
  const base = { providerId: "quwork", accountId: "a-1", created: true, accountCreated: true, tokenSynced: true };
  const badPayloads = [
    { ...base, created: "yes" },
    { ...base, accountCreated: 1 },
    { ...base, tokenSynced: null },
  ];
  for (const payload of badPayloads) {
    const runner: QuworkSyncRunner = async () => ({ stdout: JSON.stringify(payload), stderr: "" });
    await assert.rejects(
      importQuworkAccount({ runner }),
      (error: Error & { statusCode?: number }) => error.statusCode === 502,
    );
  }
});

test("quwork onboard: failure is masked and never leaks stderr/stdout/token", async () => {
  const leaking: QuworkSyncRunner = async () => ({
    stdout: "token=super-secret-123",
    stderr: "FATAL db path /etc/passwd leaked",
  });
  await assert.rejects(
    importQuworkAccount({ runner: leaking }),
    (error: Error & { statusCode?: number }) => {
      assert.equal(error.statusCode, 502);
      // 错误文案是通用提示，不含子进程原文
      assert.doesNotMatch(error.message, /super-secret|passwd|FATAL/);
      return true;
    },
  );
});

test("quwork onboard: unparsable stdout is rejected without echoing raw JSON", async () => {
  const noisy: QuworkSyncRunner = async () => ({ stdout: "not-json at all", stderr: "" });
  await assert.rejects(importQuworkAccount({ runner: noisy }), /无法解析/);
});

test("quwork onboard: rejects invalid name values with 400", async () => {
  const { runner, calls } = recordingRunner();
  await assert.rejects(
    importQuworkAccount({ name: 123 as unknown as string, runner }),
    (error: Error & { statusCode?: number }) => error.statusCode === 400,
  );
  await assert.rejects(
    importQuworkAccount({ name: "x".repeat(81), runner }),
    (error: Error & { statusCode?: number }) => error.statusCode === 400,
  );
  // 校验失败时根本没有拉起子进程
  assert.equal(calls.length, 0);
});

test("quwork onboard: concurrent imports are rejected with 409", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;
  const slow: QuworkSyncRunner = async () => {
    started += 1;
    await gate;
    return {
      stdout: JSON.stringify({ providerId: "quwork", accountId: "a-1", created: true, accountCreated: true, tokenSynced: true }),
      stderr: "",
    };
  };
  const first = importQuworkAccount({ runner: slow });
  // 第二次在第一次未完成时进入，应立刻 409
  await assert.rejects(
    importQuworkAccount({ runner: slow }),
    (error: Error & { statusCode?: number }) => error.statusCode === 409,
  );
  assert.equal(started, 1);
  release();
  await first;
});

// ── route-level ────────────────────────────────────────────────────────

function routeFixture(tickFails = false) {
  const app = Fastify();
  const ticks: number[] = [];
  const events: string[] = [];
  const service = {
    store: {
      authenticate: (token: string) => (token === admin ? { kind: "admin" } : null),
      listAccounts: () => [],
    },
    adapters: { agent2api: {} },
    routingPolicy: { invalidate: () => { events.push("invalidate"); } },
    refreshEngineCatalog() {
      PlatformService.prototype.refreshEngineCatalog.call(this as unknown as PlatformService);
    },
    aggregator: {
      tick: async () => {
        ticks.push(1);
        events.push("tick");
        if (tickFails) throw new Error("fixture aggregation failed");
      },
    },
    logger: { info: () => {}, warn: () => { events.push("warn"); }, error: () => {} },
  };
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    Object.assign(request, { rawBody: body });
    done(null, body);
  });
  app.addHook("preHandler", requireAdmin(service as unknown as PlatformService));
  registerControlRoutes(app, service as unknown as PlatformService);
  return { app, ticks, events, headers: { authorization: `Bearer ${admin}` } };
}

const route = "/api/onboard/quwork/import";

test("quwork import route: unauthenticated requests are rejected", async () => {
  const { app } = routeFixture();
  try {
    const response = await app.inject({ method: "POST", url: route, payload: {} });
    assert.equal(response.statusCode, 401);
  } finally {
    await app.close();
  }
});

test("quwork import route: rejects disallowed and invalid fields", async () => {
  const { app, headers } = routeFixture();
  try {
    for (const payload of [{ db: "/tmp/x" }, { adopt: true }, { id: "abc" }, { name: 123 }, { name: "x".repeat(81) }]) {
      const response = await app.inject({ method: "POST", url: route, headers, payload });
      assert.equal(response.statusCode, 400, JSON.stringify(payload));
    }
  } finally {
    await app.close();
  }
});

test("quwork import route: valid import goes through the fixed API and refreshes the list", async () => {
  const { runner } = recordingRunner();
  setQuworkRunnerForTest(runner);
  const { app, headers, ticks, events } = routeFixture();
  try {
    const response = await app.inject({ method: "POST", url: route, headers, payload: { name: "面板名" } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      ok: true,
      providerId: "quwork",
      accountId: "account-1",
      created: true,
      accountCreated: true,
      tokenSynced: true,
      alias: "面板别名",
    });
    // 导入成功后先失效旧事实，再刷新本机账号列表
    assert.deepEqual(events, ["invalidate", "tick"]);
    assert.equal(ticks.length, 1);
  } finally {
    await app.close();
  }
});

test("quwork import route: aggregation failure keeps a committed import successful and old facts invalidated", async () => {
  const { runner } = recordingRunner();
  setQuworkRunnerForTest(runner);
  const { app, headers, ticks, events } = routeFixture(true);
  try {
    const response = await app.inject({ method: "POST", url: route, headers, payload: {} });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().ok, true);
    assert.equal(response.json().accountId, "account-1");
    assert.equal(ticks.length, 1);
    assert.deepEqual(events, ["invalidate", "tick", "warn"]);
  } finally {
    await app.close();
  }
});

test("quwork import route: a failed import surfaces a masked error, not the subprocess output", async () => {
  const leaking: QuworkSyncRunner = async () => ({ stdout: "", stderr: "secret-db-path leaked" });
  setQuworkRunnerForTest(leaking);
  const { app, headers, events } = routeFixture();
  try {
    const response = await app.inject({ method: "POST", url: route, headers, payload: {} });
    assert.equal(response.statusCode, 502);
    assert.doesNotMatch(response.json().error, /secret-db-path/);
    assert.deepEqual(events, [], "导入失败不得失效旧事实或触发聚合");
  } finally {
    await app.close();
  }
});
