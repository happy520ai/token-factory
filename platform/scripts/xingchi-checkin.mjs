#!/usr/bin/env node
// 星驰 API 公益站每日签到；API key 不能代替站点登录凭证。
// 配置：D:\密钥\xingchi-pool\accounts.json（可用 XINGCHI_ACCOUNTS 覆盖）。
// node scripts/xingchi-checkin.mjs          # 签到全部账号
// node scripts/xingchi-checkin.mjs --status # 只查状态，不领取
// 每次请求默认间隔 3 秒；遇到 429 停止本次任务，不重放请求。

import {
  readFileSync, writeFileSync, mkdirSync, appendFileSync,
  openSync, closeSync, unlinkSync, renameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = process.env.XINGCHI_CHECKIN_LOG || join(HERE, "..", "data", "logs", "xingchi-checkin.log");
const DEFAULT_CONFIG = process.env.XINGCHI_ACCOUNTS || "D:/密钥/xingchi-pool/accounts.json";
const STATUS_ONLY = process.argv.includes("--status");

function log(line) {
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    // 日志写不进去不影响签到本身
  }
}

function writeConfig(config) {
  const temp = `${DEFAULT_CONFIG}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, DEFAULT_CONFIG);
  } finally {
    try { unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function acquireLock() {
  const path = `${DEFAULT_CONFIG}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  let fd;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const owner = JSON.parse(readFileSync(path, "utf8"));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error("签到锁无有效 PID，请检查锁文件");
    try {
      process.kill(owner.pid, 0);
      throw new Error("已有签到任务运行，跳过重复执行");
    } catch (probeError) {
      if (probeError.code !== "ESRCH") throw probeError;
    }
    unlinkSync(path);
    fd = openSync(path, "wx", 0o600);
  }
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }));
  } finally {
    closeSync(fd);
  }
  return () => unlinkSync(path);
}

function createApi(intervalMs) {
  let nextRequest = 0;
  return async (site, path, init = {}) => {
    await sleep(Math.max(0, nextRequest - Date.now()));
    const response = await fetch(`${site}/api/v1${path}`, {
      ...init,
      signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/json", ...(init.headers || {}) },
    }).finally(() => { nextRequest = Date.now() + intervalMs; });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = {};
    }
    if (response.status === 429) {
      const error = new Error("站点限流（HTTP 429），停止本次签到，保留未处理账号");
      error.rateLimited = true;
      error.retryAfter = response.headers.get("retry-after");
      throw error;
    }
    return { status: response.status, body };
  };
}

async function runAccount(api, site, account, persist, statusOnly) {
  const result = { name: account.name, ok: false, note: "" };
  try {
    const refreshed = await api(site, "/auth/refresh", {
      method: "POST",
      body: JSON.stringify({ refresh_token: account.refresh_token }),
    });
    const session = refreshed.body?.data ?? {};
    if (refreshed.status !== 200 || !session.access_token) {
      throw new Error(`刷新失败（HTTP ${refreshed.status}）`);
    }
    if (session.refresh_token && session.refresh_token !== account.refresh_token) {
      account.refresh_token = session.refresh_token;
      result.rotated = true;
      // refresh_token 一次性轮换：查询或领取失败也不能丢掉新凭证。
      try {
        persist();
      } catch (error) {
        error.stopRun = true;
        throw error;
      }
    }
    const headers = { authorization: `Bearer ${session.access_token}` };
    const queried = await api(site, "/user/checkin", { headers });
    if (queried.status !== 200) throw new Error(`查询失败（HTTP ${queried.status}）`);
    const status = queried.body.data ?? {};
    if (statusOnly || status.claimed_today) {
      result.ok = true;
      result.note = statusOnly
        ? `已签=${status.claimed_today} 累计=${status.total_count} 次`
        : `今天已签过（累计 ${status.total_count} 次）`;
      return result;
    }
    const claimed = await api(site, "/user/checkin", { method: "POST", headers });
    const already = claimed.status === 409 || claimed.body?.reason === "CHECKIN_ALREADY_CLAIMED";
    if (!already && claimed.status !== 200) throw new Error(`签到失败（HTTP ${claimed.status}）`);
    result.ok = true;
    result.note = already
      ? `刚被别的会话签走（累计 ${status.total_count} 次）`
      : `签到成功 +${claimed.body?.data?.amount ?? claimed.body?.data?.reward ?? 0}`;
    return result;
  } catch (error) {
    result.note = error.message;
    result.stop = error.rateLimited || error.stopRun || false;
    result.retryAfter = error.retryAfter;
    return result;
  }
}

export async function main() {
  const intervalMs = Number(process.env.XINGCHI_REQUEST_INTERVAL_MS ?? 3000);
  if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new Error("请求间隔必须为非负毫秒数");
  const release = acquireLock();
  try {
    const config = JSON.parse(readFileSync(DEFAULT_CONFIG, "utf8"));
    const site = config.site || "https://api.xingchiapi.com";
    const accounts = Array.isArray(config.accounts) ? config.accounts : [];
    if (!accounts.length) {
      console.log(`配置里没有账号（${DEFAULT_CONFIG}），无需签到`);
      return 0;
    }
    const api = createApi(intervalMs);
    console.log(`星驰签到 · ${site} · ${accounts.length} 个账号${STATUS_ONLY ? "（只查状态）" : ""}`);
    let failed = 0;
    let processed = 0;
    for (const account of accounts) {
      const result = await runAccount(api, site, account, () => writeConfig(config), STATUS_ONLY);
      processed += 1;
      if (!result.ok) failed += 1;
      const rotated = result.rotated ? "（refresh_token 已轮换）" : "";
      console.log(`  ${result.ok ? "✅" : "❌"} ${result.name} · ${result.note} ${rotated}`);
      log(`${result.ok ? "OK" : "FAIL"} ${result.name} ${result.note}${rotated}`);
      if (result.stop) {
        if (result.retryAfter) console.log(`站点 Retry-After: ${result.retryAfter}；本次不自动重试`);
        break;
      }
    }
    const summary = `SUMMARY total=${accounts.length} processed=${processed} ok=${processed - failed} failed=${failed} pending=${accounts.length - processed}`;
    console.log(summary);
    log(summary);
    return failed === 0 ? 0 : 1;
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
}
