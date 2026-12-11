// Nuwax 每日积分自动化（多账号独立 + 自动换票）：每个账号一份 ticket 快照，遍历各自领取。
//
// 机制（2026-12-11 实测，前端 bundle 全量枚举确认）：
//   - 没有独立签到 API。服务端「每日首次带有效 ticket 的请求」自动发 1000 积分批次
//     （remark=每日赠积分（当天有效）），当天北京时间 23:59:59 过期。
//   - 票 7 天有效。失效时若快照里有 login+password，自动走 /api/user/passwordLogin 换票重试；
//     密码登录换票不顶掉其它会话（实测），所以两个号可长期共存、全自动。
//   - 无密码的账号（如第一号密码不符）票过期只能告警，靠桌面版登录保活 + nuwax-capture.mjs 重抓。
//
// 用法：
//   node scripts/nuwax-checkin.mjs                  # 遍历所有快照账号
//   node scripts/nuwax-checkin.mjs --dry-run         # 只检查不请求
//   NUWAX_SESSION=<accountId> node scripts/nuwax-checkin.mjs  # 只跑指定账号
// 退出码：0=全部OK；1=有账号失败（非票问题）；2=有账号票失效且无法自动换票（需人工）

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const DATA_DIR = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const SESSIONS_DIR = process.env.NUWAX_SESSIONS_DIR || join(DATA_DIR, "nuwax-sessions");
const LOG_FILE = process.env.NUWAX_CHECKIN_LOG || join(DATA_DIR, "logs", "nuwax-checkin.log");
const site = (process.env.NUWAX_SITE || "https://agent.nuwax.com").replace(/\/+$/, "");
const dryRun = process.argv.includes("--dry-run");
const onlyAccount = (process.env.NUWAX_SESSION || "").trim();
const EXPIRY_WARN_MS = 3 * 24 * 60 * 60 * 1000; // 剩 <3 天就尝试换票

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, line, "utf8");
  } catch { /* 日志失败不影响主流程 */ }
  console.log(line.trim());
}

function loadSessions() {
  const sessions = [];
  if (existsSync(SESSIONS_DIR)) {
    for (const file of readdirSync(SESSIONS_DIR).filter((f) => f.endsWith(".json")).sort()) {
      try {
        const s = JSON.parse(readFileSync(join(SESSIONS_DIR, file), "utf8"));
        if (s.token && s.accountId) sessions.push({ ...s, source: file, _file: join(SESSIONS_DIR, file) });
      } catch (error) {
        log(`⚠️ 快照 ${file} 解析失败：${error.message}`);
      }
    }
  }
  if (sessions.length === 0) {
    const { DatabaseSync } = (awaitImport("node:sqlite"));
    let token = (process.env.NUWAX_TICKET || "").trim();
    if (!token) {
      const dbPath = process.env.NUWAX_DB || join(process.env.USERPROFILE || "", ".nuwax", "nuwax.db");
      if (!existsSync(dbPath)) throw new Error(`没有账号快照（${SESSIONS_DIR}），也没有桌面 db ${dbPath}`);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db.prepare("select value from settings where key = ?").get(`nuwax.ticket.${site}`);
        if (row?.value) {
          const parsed = JSON.parse(row.value);
          token = typeof parsed === "string" ? parsed : parsed?.value;
        }
      } finally { db.close(); }
    }
    if (token) {
      const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
      sessions.push({ token, accountId: String(payload.jti || "unknown"), label: `desktop-${payload.jti || "?"}`, exp: payload.exp ? new Date(payload.exp * 1000).toISOString() : null, source: "desktop-fallback" });
    }
  }
  return sessions;
}
function awaitImport(mod) { return { DatabaseSync: require(mod).DatabaseSync }; }

async function api(path, token) {
  const res = await fetch(`${site}${path}`, {
    headers: { authorization: `Bearer ${token}`, cookie: `ticket=${token}`, accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep raw */ }
  return { ok: res.ok, status: res.status, body, raw: text.slice(0, 160) };
}
function unwrap(result) {
  const b = result.body;
  if (!b) throw new Error(`HTTP ${result.status} 非 JSON：${result.raw}`);
  if (b.success === false || (b.code && b.code !== "0000")) {
    const err = new Error(`Nuwax ${b.code ?? result.status}：${String(b.message || "").slice(0, 80)}`);
    err.code = b.code;
    throw err;
  }
  return b.data ?? b;
}

/** 从桌面 db 读当前登录账号的票（webview 会自动续票）；仅当正是目标账号才返回。 */
function ticketFromDesktop(accountId) {
  try {
    const { DatabaseSync } = require("node:sqlite");
    const dbPath = process.env.NUWAX_DB || join(process.env.USERPROFILE || "", ".nuwax", "nuwax.db");
    if (!existsSync(dbPath)) return null;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    let token = null;
    try {
      const row = db.prepare("select value from settings where key = ?").get(`nuwax.ticket.${site}`);
      if (row?.value) {
        const parsed = JSON.parse(row.value);
        token = typeof parsed === "string" ? parsed : parsed?.value;
      }
    } finally { db.close(); }
    if (!token) return null;
    const p = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    if (String(p.jti) !== String(accountId)) return null; // 桌面当前登的是别的号，不用它的票
    return { token, exp: typeof p.exp === "number" ? new Date(p.exp * 1000).toISOString() : null };
  } catch { return null; }
}

/** 换票：① 快照有密码就密码登录；② 否则若桌面 db 当前正是该账号就用它的最新票。成功回写快照。 */
async function renewTicket(session) {
  let token = null;
  let exp = null;
  let source = "";

  // ① 密码登录
  if (session.login && session.password) {
    try {
      const login = session.login || `user${session.accountId}`;
      const res = await fetch(`${site}/api/user/passwordLogin`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Nuwax/3.3.0" },
        body: JSON.stringify({ phoneOrEmail: login, password: session.password }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = await res.json().catch(() => ({}));
      const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
      const cookie = cookies.find((c) => /^ticket=/.test(c));
      if ((!body.code || body.code === "0000") && cookie) {
        const t = decodeURIComponent(cookie.slice(7).split(";")[0]);
        const p = JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8"));
        if (String(p.jti) === String(session.accountId)) {
          token = t;
          exp = typeof p.exp === "number" ? new Date(p.exp * 1000).toISOString() : null;
          source = "auto-renewed-password";
        }
      }
    } catch { /* 密码登录失败，走桌面回退 */ }
  }

  // ② 桌面 db 回退
  if (!token) {
    const desktop = ticketFromDesktop(session.accountId);
    if (desktop) { token = desktop.token; exp = desktop.exp; source = "auto-renewed-desktop"; }
  }
  if (!token || !session._file) return null;

  const next = {
    ...session,
    token,
    exp: exp || session.exp,
    capturedAt: new Date().toISOString(),
    source,
  };
  delete next._file;
  writeFileSync(session._file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return { token, exp: next.exp, source };
}

function beijingDay(date = new Date()) {
  return new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function claim(session, tag) {
  const summary = unwrap(await api("/api/credit/summary", session.token));
  log(`${tag} credit/summary：total=${summary.totalCredit} dailyGift=${summary.dailyGiftCredit}`);
  const batches = unwrap(await api("/api/credit/batches", session.token));
  const list = Array.isArray(batches) ? batches : [];
  const daily = list.filter((b) => /每日赠积分/.test(b.remark || ""));
  const today = beijingDay();
  const todayBatch = daily.find((b) => beijingDay(new Date(b.created)) === today);
  if (todayBatch) {
    log(`${tag} ✅ 今日(${today})每日积分已到账：+${todayBatch.totalAmount}，到期 ${todayBatch.expireTime}`);
    return 0;
  }
  const newest = daily[0];
  if (newest && Number(newest.totalAmount) === 1000 && !newest.expired) {
    log(`${tag} ✅ 有效每日积分批次：+${newest.totalAmount}，创建 ${newest.created}，到期 ${newest.expireTime}`);
    return 0;
  }
  log(`${tag} ⚠️ 未确认今日积分批次；最近=${newest ? `${newest.created} amount=${newest.totalAmount}` : "(无)"}`);
  return 1;
}

async function checkAccount(original) {
  const tag = `[${original.label || original.accountId}]`;
  let session = { ...original };
  const expMs = session.exp ? new Date(session.exp).getTime() : null;

  // 票快过期/已过期：先尝试自动换票
  if (expMs && expMs - Date.now() < EXPIRY_WARN_MS && !dryRun) {
    log(`${tag} 票剩余 ${((expMs - Date.now()) / 86_400_000).toFixed(1)} 天，尝试自动换票…`);
    const renewed = await renewTicket(session).catch((error) => { log(`${tag} 换票异常：${error.message}`); return null; });
    if (renewed) {
      session.token = renewed.token;
      session.exp = renewed.exp;
      log(`${tag} ✅ 自动换票成功，新票到期 ${renewed.exp}`);
    } else {
      log(`${tag} ⚠️ 无法自动换票（无密码或密码失效）`);
    }
  }
  log(`${tag} ticket 来源=${session.source}，剩余=${session.exp ? ((new Date(session.exp).getTime() - Date.now()) / 86_400_000).toFixed(1) + " 天" : "未知"}`);
  if (dryRun) { log(`${tag} --dry-run：不发起请求`); return 0; }

  try {
    return await claim(session, tag);
  } catch (error) {
    if (String(error.code) === "4010" || /4010|expired|session/i.test(error.message)) {
      // 首次请求就发现失效：再试一次自动换票，然后对换到的新票重试 claim
      const renewed = await renewTicket(session).catch(() => null);
      if (renewed) {
        log(`${tag} 票失效但自动换票成功，重试领取…`);
        try { return await claim({ ...session, token: renewed.token }, tag); }
        catch (retry) { log(`${tag} 换票后仍失败：${retry.message}`); }
      }
      log(`${tag} ❌ ticket 失效且无法自动换票：${error.message} → 该账号请用桌面登录 + nuwax-capture.mjs 重抓`);
      return 2;
    }
    log(`${tag} ❌ 失败：${error.message}`);
    return 1;
  }
}

async function main() {
  let sessions = loadSessions();
  if (onlyAccount) sessions = sessions.filter((s) => String(s.accountId) === onlyAccount);
  if (sessions.length === 0) {
    log(`❌ 没有可用账号快照（${SESSIONS_DIR}）；先运行 nuwax-capture.mjs 或 nuwax-login.mjs`);
    return 2;
  }
  log(`=== Nuwax 每日积分检查：${sessions.length} 个账号 ===`);
  let worst = 0;
  for (const session of sessions) {
    const code = await checkAccount(session);
    worst = Math.max(worst, code);
  }
  return worst;
}

main()
  .then((code) => { process.exitCode = typeof code === "number" ? code : 0; })
  .catch((error) => { log(`❌ 失败：${error.message}`); process.exitCode = 1; });
