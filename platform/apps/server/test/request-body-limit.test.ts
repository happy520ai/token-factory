import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type RunningServer } from "../src/app.js";
import { PlatformService } from "../src/service.js";

/**
 * The HTTP layer used to reject an over-20 MiB session body with a bare 413
 * before the gateway ever ran, so the turn produced no ledger row and no log
 * line (measured 2026-12-07: a 21,025,540-byte 星驰 request, 54 KB over the
 * limit). The ceiling is now configurable and its rejection is logged.
 */

async function boot(t: TestContext, env: Record<string, string>): Promise<{ running: RunningServer; warns: string[] }> {
  const dataDir = mkdtempSync(join(tmpdir(), "body-limit-"));
  const warns: string[] = [];
  let running: RunningServer | undefined;
  t.after(async () => {
    try {
      await running?.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  t.mock.method(PlatformService.prototype, "start", async () => {});
  running = await startServer({
    PLATFORM_DATA_DIR: dataDir,
    PLATFORM_ENGINES_DIR: join(dataDir, "absent-engines"),
    PLATFORM_UI_DIR: join(dataDir, "absent-ui"),
    PLATFORM_HOST: "127.0.0.1",
    PLATFORM_PORT: "0",
    ...env,
  });
  const realWarn = running.service.logger.warn.bind(running.service.logger);
  running.service.logger.warn = (module: string, message: string) => {
    warns.push(`${module} ${message}`);
    realWarn(module, message);
  };
  return { running, warns };
}

const payload = (mib: number) => JSON.stringify({
  model: "pool/__probe_nonexistent__",
  messages: [{ role: "user", content: "x".repeat(Math.round(mib * 1048576)) }],
});

test("请求体超过上限：413 带可执行说明并写日志", { timeout: 20_000 }, async (t) => {
  const { running, warns } = await boot(t, { PLATFORM_REQUEST_BODY_LIMIT_MIB: "1" });
  const response = await fetch(`${running.address}/gw/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer nonexistent-token" },
    body: payload(2),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 413);
  const body = await response.json() as { error: string; code: string };
  assert.equal(body.code, "request_too_large");
  assert.match(body.error, /1 MiB/, "错误里要写明当前上限");
  assert.match(body.error, /PLATFORM_REQUEST_BODY_LIMIT_MIB|新开会话/, "错误里要给下一步动作");
  assert.ok(warns.some((line) => line.includes("body-limit")), "超限必须在日志里可见，不能静默");
});

test("默认上限 64 MiB：21 MiB 的长会话请求不再被解析层掐断", { timeout: 30_000 }, async (t) => {
  const { running, warns } = await boot(t, {});
  const response = await fetch(`${running.address}/gw/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer nonexistent-token" },
    body: payload(21),
    signal: AbortSignal.timeout(25_000),
  });
  assert.notEqual(response.status, 413, "旧配置的 20 MiB 会把这一类请求直接判死");
  const text = await response.text();
  assert.ok(response.status === 401 || response.status === 403,
    `请求应当进到鉴权/发布校验，而不是停在解析阶段（实际 ${response.status}：${text.slice(0, 160)}）`);
  assert.equal(warns.filter((line) => line.includes("body-limit")).length, 0);
});
