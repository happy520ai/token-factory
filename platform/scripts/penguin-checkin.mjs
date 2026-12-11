#!/usr/bin/env node
/**
 * Penguin Go（go.penguin.ooo）三个账号每日签到。
 *
 * 签到只认登录会话（cookie + CSRF），API key 调 /api/me/daily-checkin 会 401。
 * 每个账号用 penguin-login.mjs 建好浏览器 profile 并登录一次，之后本脚本无头运行：
 *   GET  /api/session  → user + csrfToken + dailyCheckin
 *   POST /api/me/daily-checkin （x-csrf-token）→ { alreadyClaimed, generalAmount, googleCreditAmount }
 * 资格按北京时间零点刷新；Google 专用额度与通用额度是两笔，签到一次同时发。
 *
 * 用法：
 *   node scripts/penguin-checkin.mjs [--headed] [--only account-1]
 *
 * 退出码：0 全部成功/今日已签；1 有账号会话失效或请求失败。
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(here, "..", "data");
const PROFILES_DIR = join(DATA_DIR, "penguin-profiles");
const STATE_FILE = join(DATA_DIR, "penguin-checkin-state.json");
const CHROME = process.env.PENGUIN_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const SITE = "https://go.penguin.ooo/";

/** 站点按北京时间切日；日期字符串形如 2026-12-11。 */
export function beijingDate(now = Date.now()) {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * 把 /api/session 与签到响应折成统一结论。
 * state: expired | already | success | error
 */
export function interpret(session, claim, today = beijingDate()) {
  const body = session?.body;
  if (!body?.user?.id) return { state: "expired" };
  const name = body.user.displayName || body.user.username || body.user.email || String(body.user.id);
  const checkin = body.dailyCheckin;
  if (checkin?.claimedToday && checkin.date === today) {
    return { state: "already", name, date: checkin.date };
  }
  if (!claim) return { state: "error", name, reason: "没有拿到签到响应" };
  if (claim.error) return { state: "error", name, reason: String(claim.error).slice(0, 200) };
  if (claim.alreadyClaimed) return { state: "already", name, date: claim.date ?? today };
  const general = Number(claim.generalAmount ?? 0) || 0;
  const google = Number(claim.googleCreditAmount ?? 0) || 0;
  if (!general && !google) {
    return { state: "error", name, reason: "签到成功但未返回额度（可能站点暂停了签到奖励）" };
  }
  return { state: "success", name, date: claim.date ?? today, general, google };
}

function loadPlaywright() {
  const require = createRequire(join(here, "..", "package.json"));
  for (const name of ["playwright-core", "playwright"]) {
    try { return require(name); } catch { /* try next */ }
  }
  throw new Error("找不到 playwright-core：请在 platform 目录执行 npm install");
}

function profiles() {
  if (!existsSync(PROFILES_DIR)) return [];
  return readdirSync(PROFILES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = join(PROFILES_DIR, entry.name);
      let meta = {};
      try { meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")); } catch { /* 老目录兜底 */ }
      return { dir, slot: meta.slot || entry.name, account: meta.account || entry.name, userId: meta.userId };
    });
}

async function checkinOne(chromium, profile, headed) {
  const ctx = await chromium.launchPersistentContext(profile.dir, {
    executablePath: CHROME,
    headless: !headed,
    args: ["--no-sandbox"],
  });
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(SITE, { waitUntil: "domcontentloaded", timeout: 45_000 });
    const session = await page.evaluate(async () => {
      try {
        const response = await fetch("/api/session", { credentials: "include" });
        return { status: response.status, body: await response.json().catch(() => null) };
      } catch (error) {
        return { status: 0, error: String(error) };
      }
    });
    if (!session?.body?.user?.id) return { ...interpret(session, null), slot: profile.slot };
    if (session.body.dailyCheckin?.claimedToday && session.body.dailyCheckin.date === beijingDate()) {
      return { ...interpret(session, null), slot: profile.slot };
    }
    if (!session.body.csrfToken) {
      return { state: "error", name: profile.account, slot: profile.slot, reason: "会话没有 csrfToken" };
    }
    const claim = await page.evaluate(async (csrfToken) => {
      try {
        const response = await fetch("/api/me/daily-checkin", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
          body: "{}",
        });
        const body = await response.json().catch(() => null);
        if (!response.ok) return { error: body?.error || `HTTP ${response.status}` };
        return body;
      } catch (error) {
        return { error: String(error) };
      }
    }, session.body.csrfToken);
    return { ...interpret(session, claim), slot: profile.slot };
  } finally {
    await ctx.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const headed = args.includes("--headed");
  const onlyIndex = args.indexOf("--only");
  const only = onlyIndex >= 0 ? args[onlyIndex + 1] : null;

  if (!existsSync(CHROME)) {
    console.error(`✗ 找不到 Chrome：${CHROME}`);
    process.exit(1);
  }
  const list = profiles().filter((profile) => !only || profile.slot === only || profile.account === only);
  if (!list.length) {
    console.error(`✗ 没有已登录的 profile${only ? `（${only}）` : ""}；先跑 node scripts/penguin-login.mjs <slot>`);
    process.exit(2);
  }

  const { chromium } = loadPlaywright();
  console.log(`Penguin Go 每日签到 · ${new Date().toLocaleString("zh-CN")} · ${list.length} 个账号`);
  const results = [];
  let failures = 0;
  for (const profile of list) {
    let result;
    try {
      result = await checkinOne(chromium, profile, headed);
    } catch (error) {
      result = { state: "error", name: profile.account, slot: profile.slot, reason: error.message };
    }
    results.push(result);
    if (result.state === "success") {
      const parts = [];
      if (result.google) parts.push(`Google 额度 +${result.google}`);
      if (result.general) parts.push(`通用额度 +${result.general}`);
      console.log(`  ${result.name}: ✓ 签到成功 · ${parts.join(" · ")}`);
    } else if (result.state === "already") {
      console.log(`  ${result.name}: ✓ 今日已签到`);
    } else if (result.state === "expired") {
      failures += 1;
      console.log(`  ${profile.account}: ✗ 会话失效，需重新跑 penguin-login.mjs ${profile.slot} 登录`);
    } else {
      failures += 1;
      console.log(`  ${profile.account}: ✗ ${result.reason || "未知错误"}`);
    }
  }

  writeFileSync(STATE_FILE, JSON.stringify({ at: new Date().toISOString(), date: beijingDate(), results }, null, 2), "utf8");
  console.log(`完成：${list.length - failures}/${list.length} 正常${failures ? `，${failures} 个需处理` : ""}`);
  process.exitCode = failures ? 1 : 0;
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main().catch((error) => {
    console.error(`✗ 签到失败：${error.message}`);
    process.exitCode = 1;
  });
}
