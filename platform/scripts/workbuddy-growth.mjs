#!/usr/bin/env node
/**
 * WorkBuddy 成长任务每日巡检；签到与旅行仍由引擎原生排程负责。
 * 默认只查：node scripts/workbuddy-growth.mjs --status
 * 真正执行：node scripts/workbuddy-growth.mjs --run
 * 每轮动态发现账号，不保存固定名单；密钥只在内存使用，日志不写账号名或凭证。
 */
import { createDecipheriv, createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "data");
const engineBase = "http://127.0.0.1:3065";

export function runnableTasks(tasks) {
  return tasks.filter((task) => typeof task.code === "string" && task.code.length > 0 &&
    typeof task.status === "string" && task.status !== "claimed" &&
    task.supported === true && !task.unforgeable && !task.locked);
}

function taskList(payload) {
  if (payload?.tasks?.error || !Array.isArray(payload?.tasks?.tasks)) {
    const detail = String(payload?.tasks?.error ?? "");
    const error = new Error("growth_task_inventory_unavailable");
    error.code = /登录|授权|鉴权|过期|令牌|token|auth|401|403|expired|login/i.test(detail)
      ? "needs_login" : "task_inventory_unavailable";
    if (/频繁|429|rate.limit|too.many/i.test(detail)) error.status = 429;
    throw error;
  }
  return payload.tasks.tasks;
}

// 与界面“一键完成”使用相同的单任务端点，不合成上游行为、不绕过人工验证。
export async function runGrowth({ request, wait = sleep, emit = () => {}, readOnly = true }) {
  const summary = { readOnly, accounts: 0, eligible: 0, completed: 0, alreadyClaimed: 0,
    manual: 0, locked: 0, remaining: 0, failed: 0, needsLogin: 0, rateLimited: false };
  const center = await request("/api/checkin-center");
  if (!Array.isArray(center?.extras?.growth)) throw new Error("growth_account_inventory_unavailable");
  const listing = await request("/api/accounts");
  if (!Array.isArray(listing?.accounts)) throw new Error("enabled_account_inventory_unavailable");
  const enabled = new Set(listing.accounts.filter((account) => account.provider === "workbuddy" &&
    account.enabled !== false && !account.enterpriseId).map((account) => account.id));
  const accounts = [...new Map(center.extras.growth
    .filter((account) => account?.provider === "workbuddy" && typeof account.id === "string" && enabled.has(account.id))
    .map((account) => [account.id, account])).values()];
  summary.accounts = accounts.length;
  let attemptedWrite = false;
  outer: for (const account of accounts) {
    const ref = createHash("sha256").update(account.id).digest("hex").slice(0, 10);
    const path = `/api/accounts/${encodeURIComponent(account.id)}/growth`;
    try {
      const tasks = taskList(await request(path));
      const pending = runnableTasks(tasks);
      summary.eligible += pending.length;
      summary.alreadyClaimed += tasks.filter((task) => task.status === "claimed").length;
      summary.manual += tasks.filter((task) => task.status !== "claimed" &&
        (task.supported !== true || task.unforgeable)).length;
      summary.locked += tasks.filter((task) => task.status !== "claimed" && task.locked).length;
      emit({ event: "inventory", account: ref, eligible: pending.length });
      if (readOnly) continue;
      for (const task of pending) {
        if (attemptedWrite) await wait(1500);
        attemptedWrite = true;
        try {
          const result = await request(`${path}/task`, { code: task.code, mode: "full" });
          if (result?.outcome === "done") summary.completed += 1;
          else if (result?.outcome !== "skipped" && result?.outcome !== "skip" && result?.outcome !== "claimed") {
            summary.failed += 1;
          }
          emit({ event: "task", account: ref, outcome: result?.outcome ?? "unknown" });
        } catch (error) {
          summary.failed += 1;
          if (error.code === "needs_login" || error.status === 401 || error.status === 403) summary.needsLogin += 1;
          emit({ event: "task_error", account: ref, http: error.status ?? null, reason: error.code ?? "request_failed" });
          if (error.status === 429) { summary.rateLimited = true; break outer; }
          // 不重放失败/超时的写请求；下次先查上游真实状态再决定。
        }
      }
      if (pending.length) {
        const remaining = runnableTasks(taskList(await request(path))).length;
        summary.remaining += remaining;
        emit({ event: "verified", account: ref, remaining });
      }
    } catch (error) {
      summary.failed += 1;
      if (error.code === "needs_login" || error.status === 401 || error.status === 403) summary.needsLogin += 1;
      emit({ event: "account_error", account: ref, http: error.status ?? null, reason: error.code ?? "request_failed" });
      if (error.status === 429) { summary.rateLimited = true; break; }
    }
  }
  return summary;
}

function engineKey() {
  const db = new DatabaseSync(join(dataDir, "platform.db"), { readOnly: true });
  let envelope;
  try { envelope = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key")?.value; }
  finally { db.close(); }
  if (typeof envelope !== "string") throw new Error("missing_engine_key");
  const [version, iv, tag, ciphertext] = envelope.split(":");
  if (version !== "v1") throw new Error("unsupported_engine_key_format");
  const key = Buffer.from(readFileSync(join(dataDir, "master.key"), "utf8").trim(), "hex");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const plain = Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]);
    try { return plain.toString("utf8"); } finally { plain.fill(0); }
  } finally { key.fill(0); }
}

export function engineRequest(key, fetchImpl = fetch) {
  return async (path, body) => {
    const response = await fetchImpl(`${engineBase}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(65_000),
    });
    if (!response.ok) {
      const error = new Error(`engine_http_${response.status}`);
      error.status = response.status;
      throw error;
    }
    const payload = await response.json();
    if (payload?.success === false) throw new Error("engine_action_rejected");
    return payload?.data ?? payload;
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--status" && arg !== "--run") ||
      (args.includes("--status") && args.includes("--run"))) {
    throw new Error("usage: --status or --run");
  }
  const readOnly = !args.includes("--run");
  const logDir = join(dataDir, "logs");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, "workbuddy-growth.jsonl");
  const emit = (entry) => {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
    appendFileSync(logFile, line + "\n", "utf8");
    console.log(line);
  };
  emit({ event: "start", readOnly });
  try {
    const summary = await runGrowth({ request: engineRequest(engineKey()), emit, readOnly });
    emit({ event: "summary", ...summary });
    writeFileSync(join(logDir, readOnly ? "workbuddy-growth-status.json" : "workbuddy-growth-latest.json"),
      JSON.stringify({ at: new Date().toISOString(), ...summary }, null, 2) + "\n", "utf8");
    if (summary.failed || summary.rateLimited || summary.remaining) process.exitCode = 1;
  } catch {
    emit({ event: "fatal", reason: "检查本机引擎、插件、授权或任务接口；未打印响应或凭证" });
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error("WorkBuddy 成长任务启动失败；未打印凭证。"); process.exitCode = 1; });
}
