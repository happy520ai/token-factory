// 从 Nuwax 桌面版「当前登录账号」capture 一份独立 ticket 快照，供每日积分脚本按账号独立使用。
//
// 为什么需要 capture：Nuwax 是单点登录，切号登录会把另一账号的 ticket 顶掉（服务端 4010）。
// 所以不能一次存两个静态 ticket；做法是「切到账号A登录→capture→切到账号B登录→capture」，
// 之后每个账号有自己的快照文件，各自每天领积分。
//
// 用法：node scripts/nuwax-capture.mjs [自定义标签]
// 快照目录：data/nuwax-sessions/<账号id>.json（在 data/ 下，gitignore 覆盖；文件权限 600）

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DATA_DIR = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const SESSIONS_DIR = process.env.NUWAX_SESSIONS_DIR || join(DATA_DIR, "nuwax-sessions");
const DB_PATH = process.env.NUWAX_DB || join(homedir(), ".nuwax", "nuwax.db");
const site = (process.env.NUWAX_SITE || "https://agent.nuwax.com").replace(/\/+$/, "");
const labelArg = process.argv[2] || "";

function mask(value) {
  return typeof value === "string" && value.length > 12 ? `${value.slice(0, 8)}***${value.slice(-6)}` : "***";
}

function readTicket() {
  const fromEnv = (process.env.NUWAX_TICKET || "").trim();
  if (fromEnv) return fromEnv;
  if (!readFileSyncExists(DB_PATH)) throw new Error(`找不到 ${DB_PATH}`);
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const row = db.prepare("select value from settings where key = ?").get(`nuwax.ticket.${site}`);
    if (!row?.value) throw new Error("桌面版未登录（nuwax.db 里没有 ticket）");
    const parsed = JSON.parse(row.value);
    return typeof parsed === "string" ? parsed : parsed?.value;
  } finally {
    db.close();
  }
}
function readFileSyncExists(path) {
  try { readFileSync(path); return true; } catch { return false; }
}

function claims(token) {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("ticket 不是有效 JWT");
  }
}

async function main() {
  const token = readTicket();
  const p = claims(token);
  if (!p.jti) throw new Error("ticket 缺 jti（账号 id），无法命名快照");

  // 先验有效：服务端 4010 表示这张票已被顶掉/过期，不存无效快照
  const res = await fetch(`${site}/api/user/info`, {
    headers: { authorization: `Bearer ${token}`, cookie: `ticket=${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json().catch(() => ({}));
  if (body.code && body.code !== "0000") {
    throw new Error(`ticket 无效（code=${body.code} ${body.message || ""}）：请先在 Nuwax 桌面版重新登录该账号`);
  }

  const label = labelArg || body.data?.userName || `账号${p.jti}`;
  const snapshot = {
    label,
    accountId: String(p.jti),
    phone: p.sub,
    token,
    capturedAt: new Date().toISOString(),
    exp: typeof p.exp === "number" ? new Date(p.exp * 1000).toISOString() : null,
  };
  mkdirSync(SESSIONS_DIR, { recursive: true });
  const file = join(SESSIONS_DIR, `${p.jti}.json`);
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  try { chmodSync(file, 0o600); } catch { /* Windows 忽略 */ }
  console.log(`✅ 已 capture [${label}] accountId=${p.jti} ticket=${mask(token)} exp=${snapshot.exp}`);
  console.log(`   快照文件：${file}`);
  console.log(`   ⚠️ Nuwax 单点登录：切到别的账号登录会顶掉这张票，届时需重新 capture 本账号`);
}

main().catch((error) => { console.error(`capture 失败：${error.message}`); process.exitCode = 1; });
