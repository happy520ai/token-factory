#!/usr/bin/env node
/**
 * WorkBuddy 账号入池与当日签到验证（只读）。
 *
 * 用法：node scripts/verify-workbuddy-onboard.mjs [--expect-count N]
 * 数据源：控制面 /api/agent2api/checkin-center（admin token 取 data/admin-token.txt）。
 * 判据：workbuddy provider 账号数 ≥ 1，且存在 checkedInToday=true 的账号。
 * 退出码 0 = 通过；非 0 = 未通过。
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tokenFile = join(here, "..", "data", "admin-token.txt");
const token = readFileSync(tokenFile, "utf8").trim();

const args = process.argv.slice(2);
const expectIdx = args.indexOf("--expect-count");
const expectCount = expectIdx >= 0 ? Number(args[expectIdx + 1]) : null;

const res = await fetch("http://127.0.0.1:8480/api/agent2api/checkin-center", {
  headers: { authorization: `Bearer ${token}` },
});
if (!res.ok) {
  console.error(JSON.stringify({ ok: false, error: `checkin-center HTTP ${res.status}` }));
  process.exit(1);
}
const data = await res.json();
const providers = (data.daily && data.daily.providers) || data.providers || [];
const wb = providers.find((p) => (p.id ?? p.provider) === "workbuddy");
const accounts = (wb && wb.accounts) || [];
const checkedToday = accounts.filter((a) => a.checkedInToday);
const available = accounts.filter((a) => a.available);

const verdict = {
  ok: accounts.length > 0 && checkedToday.length > 0
    && (expectCount === null || accounts.length >= expectCount),
  workbuddyAccounts: accounts.length,
  available: available.length,
  checkedInToday: checkedToday.length,
  checkedAccounts: checkedToday.map((a) => ({
    name: a.name ?? a.id.slice(-10),
    checkinAt: a.checkinAt ? new Date(a.checkinAt).toISOString() : null,
  })),
  expectCount,
};
console.log(JSON.stringify(verdict, null, 2));
process.exit(verdict.ok ? 0 : 1);
