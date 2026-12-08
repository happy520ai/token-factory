// OpenMinds 公益站每日领取（幂等，支持多账号）。
//
// 用法：node scripts/openminds-checkin.mjs
// 凭据目录：data/openminds-sessions/*.json（每个账号一个文件）
//   - 兼容旧的单文件 data/openminds-session.json（视为一个账号）
//   - access_token 未过期直接复用；过期/将过期则用 refresh_token 续期并回写新 token 对
//   - 北京时间 0 点刷新；先 GET /claim/api/status，已领或余额已满则跳过
//
// 日志只写状态/金额，不写 token。

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DATA_DIR = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const SESSIONS_DIR = process.env.OPENMINDS_SESSIONS_DIR || join(DATA_DIR, "openminds-sessions");
const LEGACY_SESSION_FILE = join(DATA_DIR, "openminds-session.json");
const LOG_FILE = process.env.OPENMINDS_CHECKIN_LOG || join(DATA_DIR, "logs", "openminds-checkin.log");
const BASE = "https://openminds.one";
const REFRESH_SKEW_MS = 10 * 60 * 1000;

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, line, "utf8");
  } catch { console.log(line.trim()); }
}

async function api(path, { method = "GET", token, body } = {}) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    redirect: "error",
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep raw short */ }
  return { ok: response.ok, status: response.status, body: json, raw: text.slice(0, 200) };
}

/** 返回 [{label, file, session}]：多账号目录优先，兼容旧单文件。 */
function readSessions() {
  const files = [];
  if (existsSync(SESSIONS_DIR)) {
    for (const name of readdirSync(SESSIONS_DIR)) {
      if (name.endsWith(".json")) files.push(join(SESSIONS_DIR, name));
    }
  }
  if (files.length === 0 && existsSync(LEGACY_SESSION_FILE)) files.push(LEGACY_SESSION_FILE);
  if (files.length === 0) throw new Error(`缺少凭据：${SESSIONS_DIR}/*.json 或 ${LEGACY_SESSION_FILE}`);
  return files.map((file) => {
    const session = JSON.parse(readFileSync(file, "utf8"));
    if (!session?.access_token || !session?.refresh_token) throw new Error(`${file} 缺少 token`);
    return { label: session.label || session.email || file.split(/[\\/]/).pop(), file, session };
  });
}

function writeSession(file, session) {
  writeFileSync(file, JSON.stringify(session, null, 2), { mode: 0o600 });
}

function expiresAt(token) {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return Number(claims?.exp ?? 0) * 1000;
  } catch { return 0; }
}

async function ensureToken(file, session) {
  if ((session.expires_at || expiresAt(session.access_token)) - Date.now() > REFRESH_SKEW_MS) {
    return { token: session.access_token, refreshed: false };
  }
  const res = await api("/api/v1/auth/refresh", {
    method: "POST",
    body: { refresh_token: session.refresh_token },
  });
  if (!res.ok || !res.body?.data?.access_token) {
    throw new Error(`refresh 失败 HTTP ${res.status} ${res.body?.message || res.body?.reason || ""}`.trim());
  }
  const data = res.body.data;
  session.access_token = data.access_token;
  if (data.refresh_token) session.refresh_token = data.refresh_token;
  session.expires_at = Date.now() + Number(data.expires_in || 86400) * 1000;
  session.refreshed_at = Date.now();
  writeSession(file, session);
  return { token: session.access_token, refreshed: true };
}

/** 决策纯函数：status 响应 -> 'skip' | 'claim'，供测试钉住幂等边界。 */
export function decideClaim(s) {
  const state = s ?? {};
  if (state.claimed_today) return "skip";
  if (state.enabled === false) return "skip";
  if (Number(state.available ?? 0) < 0.01) return "skip";
  return "claim";
}

async function checkinOne({ label, file, session }) {
  const auth = await ensureToken(file, session);
  const status = await api("/claim/api/status", { token: auth.token });
  if (!status.ok) {
    if (status.status === 401) throw new Error(`${label}: 登录已失效（refresh 后仍 401），需浏览器重新登录并导出凭据`);
    throw new Error(`${label}: 查询领取状态失败 HTTP ${status.status}`);
  }
  const s = status.body ?? {};
  const decision = decideClaim(s);
  if (decision === "skip") {
    if (s.claimed_today) {
      log(`${label}: skip 今日已领 $${Number(s.claimed_amount ?? 0).toFixed(2)}（余额 $${Number(s.balance ?? 0).toFixed(2)}）token_refreshed=${auth.refreshed}`);
    } else if (s.enabled === false) {
      log(`${label}: skip 站点暂停领取`);
    } else {
      log(`${label}: skip 余额已满，先消耗再领`);
    }
    return;
  }

  const claim = await api("/claim/api/daily", { method: "POST", token: auth.token });
  if (!claim.ok && claim.status !== 409) {
    throw new Error(`${label}: 领取失败 HTTP ${claim.status} ${claim.body?.error || claim.raw}`);
  }
  const amount = Number(claim.body?.amount ?? s.available ?? 0).toFixed(2);
  log(`${label}: ok 领取 $${amount}（409=并发已领按成功）token_refreshed=${auth.refreshed}`);
}

async function main() {
  const sessions = readSessions();
  let failed = 0;
  for (const item of sessions) {
    try { await checkinOne(item); }
    catch (error) { failed += 1; log(`FAIL ${item.label}: ${error.message}`); }
  }
  log(`done: ${sessions.length} 账号，失败 ${failed}`);
  return failed === 0 ? 0 : 1;
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((error) => { log(`FAIL: ${error.message}`); process.exitCode = 1; });
}
