// free-pi 池状态：账号 / 凭据 / 并发 / 今日剩余额度（/me 逐号查，不产生推理费用）
//
// 用法：
//   node scripts/freepi-status.mjs              # 逐账号一行 + 汇总
//   node scripts/freepi-status.mjs --json       # 机器可读
//
// 数据来源：
//   - 账号与并发上限：引擎 3065 GET /api/accounts（provider=custom-d63ac9878c1f）
//   - 今日剩余额度 / credits / handle：逐号 GET https://api.freepi.ai/me
//   - JWT：platform/data/freepi-jwt*.txt；账号↔JWT 经台账 freepi-tokens.json 的
//     accountId/userId 对齐，台账缺字段时按创建顺序（priority ↔ at）兜底
import { createDecipheriv } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DATA_DIR = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const PROVIDER_ID = process.env.FREEPI_PROVIDER_ID || "custom-d63ac9878c1f";
const BASE = process.env.FREEPI_BASE_URL || "https://api.freepi.ai";
const asJson = process.argv.includes("--json");

function engineKey() {
  const masterKey = readFileSync(`${DATA_DIR}/master.key`, "utf8").trim();
  const db = new DatabaseSync(`${DATA_DIR}/platform.db`, { readOnly: true });
  const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
  db.close();
  const [, iv, tag, ct] = row.value.split(":");
  const dc = createDecipheriv("aes-256-gcm", Buffer.from(masterKey, "hex"), Buffer.from(iv, "base64url"));
  dc.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
}

function loadTokens() {
  return readdirSync(DATA_DIR)
    .filter((f) => /^freepi-jwt.*\.txt$/.test(f))
    .sort()
    .map((f) => ({ file: f, token: readFileSync(join(DATA_DIR, f), "utf8").trim() }))
    .filter((x) => x.token);
}

function claimsOf(token) {
  try {
    const part = String(token).split(".")[1];
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch { return null; }
}

const key = engineKey();
const auth = { authorization: `Bearer ${key}`, "x-api-key": key };
const accountsRes = await fetch(`${ENGINE_BASE}/api/accounts`, { headers: auth })
  .then((r) => r.json()).catch(() => null);
const accounts = (accountsRes?.data?.accounts ?? []).filter((a) => String(a.provider) === PROVIDER_ID);

const ledger = (() => {
  try { return JSON.parse(readFileSync(`${DATA_DIR}/freepi-tokens.json`, "utf8")) ?? {}; } catch { return {}; }
})();
const entries = Object.values(ledger);
const tokenByUserId = new Map();
for (const token of loadTokens()) {
  const sub = claimsOf(token.token)?.sub;
  if (sub) tokenByUserId.set(sub, token.token);
}

const rows = accounts.map((a) => ({
  account: a.name,
  accountId: a.id,
  userId: entries.find((e) => e?.accountId === a.id)?.userId ?? null,
  enabled: a.enabled !== false,
  maxConcurrent: a.maxConcurrent ?? 0,
  priority: a.priority ?? null,
  hasApiKey: a.hasApiKey === true || a.hasCredentials === true,
  handle: null, remainingUsd: null, capUsd: null, creditsLeft: null, exp: null, error: null,
}));

// 台账没记 accountId：按创建顺序兜底对齐（priority 升序 ↔ 台账 at 升序）
const sortedEntries = [...entries].sort((x, y) => String(x.at).localeCompare(String(y.at)));
const sortedAccounts = [...accounts].sort((x, y) => (x.priority ?? 0) - (y.priority ?? 0));
if (rows.some((r) => !r.userId)) {
  sortedAccounts.forEach((a, i) => {
    const row = rows.find((r) => r.accountId === a.id);
    if (row && !row.userId && sortedEntries[i]?.userId) row.userId = sortedEntries[i].userId;
  });
}

let cursor = 0;
async function worker() {
  while (cursor < rows.length) {
    const row = rows[cursor++];
    const token = row.userId ? tokenByUserId.get(row.userId) : undefined;
    if (!token) { row.error = "台账里没有对应 JWT"; continue; }
    const claims = claimsOf(token);
    row.exp = claims?.exp ? new Date(claims.exp * 1000).toISOString().slice(0, 10) : null;
    try {
      const res = await fetch(`${BASE}/me`, {
        headers: { authorization: `Bearer ${token}`, "x-client-version": "0.6.30" },
        signal: AbortSignal.timeout(15_000),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) { row.error = `HTTP ${res.status}`; continue; }
      row.handle = body?.handle ?? null;
      row.remainingUsd = body?.remaining_usd_today ?? null;
      row.capUsd = body?.cap_usd_today ?? null;
      row.creditsLeft = body?.remaining_credits_today ?? null;
      if (body?.lane && body.lane !== "standard") row.error = `lane=${body.lane}`;
    } catch (error) {
      row.error = String(error.message).slice(0, 40);
    }
  }
}
await Promise.all(Array.from({ length: 8 }, worker));

const totalRemaining = rows.reduce((sum, r) => sum + (Number(r.remainingUsd) || 0), 0);
const totalCap = rows.reduce((sum, r) => sum + (Number(r.capUsd) || 0), 0);
const totalConcurrency = rows.reduce((sum, r) => sum + (Number(r.maxConcurrent) || 0), 0);
const disabled = rows.filter((r) => !r.enabled || !r.hasApiKey);

if (asJson) {
  console.log(JSON.stringify({
    accounts: rows,
    totals: {
      accounts: rows.length, concurrency: totalConcurrency,
      remainingUsd: Number(totalRemaining.toFixed(2)), capUsd: Number(totalCap.toFixed(2)),
    },
  }, null, 1));
} else {
  for (const r of rows) {
    console.log([
      String(r.account).padEnd(10),
      String(r.handle || "?").padEnd(14),
      `剩余 $${r.remainingUsd ?? "?"}/$${r.capUsd ?? "?"}`.padEnd(18),
      `credits ${r.creditsLeft ?? "?"}`.padEnd(14),
      `并发 ${r.maxConcurrent}`.padEnd(7),
      `prio ${r.priority ?? "?"}`.padEnd(9),
      r.exp ? `exp ${r.exp}` : "",
      r.error ? `⚠ ${r.error}` : "",
    ].join(" ").trim());
  }
  console.log(`\n账号 ${rows.length} | 并发能力 ${totalConcurrency} | 今日剩余 $${totalRemaining.toFixed(2)} / 上限 $${totalCap.toFixed(2)}`);
  if (disabled.length) console.log(`⚠️ 不可用账号：${disabled.map((r) => r.account).join(", ")}`);
}
