#!/usr/bin/env node
/**
 * 秒悟 Meoo 每日登录积分巡检（无头跑）。
 *
 * 机制：meoo.com 的每日登录积分在 GET /api/mc/entitlement/init 时由上游自动发放；
 * 该接口只认浏览器会话（httpOnly cookie + 签名），所以这里按账号复用 meoo-login.mjs
 * 采集下来的 Chrome 用户目录（playwright persistent context），无头打开 meoo.com 触发发放并回读结果。
 *
 * 用法：
 *   node scripts/meoo-checkin.mjs                    # 全部已采集账号
 *   node scripts/meoo-checkin.mjs --name "秒悟 Meoo 5" # 只跑一个
 *   node scripts/meoo-checkin.mjs --headed            # 有头模式，便于排障
 *
 * 账号来源：platform/data/meoo-profiles/<slug>/meta.json（由 meoo-login.mjs 写入）
 * 退出码：0 全部正常；1 有账号会话失效/失败；2 没有已采集账号。
 */
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "data");
const profilesDir = join(dataDir, "meoo-profiles");
const CHROME = process.env.MEOO_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";

function loadPlaywright() {
  const roots = [join(here, ".."), "D:/openxlab-farm-mohmal-http-分享版/"];
  for (const root of roots) {
    try {
      return createRequire(root.includes("openxlab") ? root : join(root, "package.json"))("playwright");
    } catch {
      // try next
    }
  }
  throw new Error("找不到 playwright：请在本仓库或 D:/openxlab-farm-mohmal-http-分享版 安装");
}

const args = process.argv.slice(2);
const nameArg = args.indexOf("--name");
const nameFilter = nameArg >= 0 ? args[nameArg + 1] : null;
const headed = args.includes("--headed");

if (!existsSync(profilesDir)) {
  console.error(`✗ 还没有采集过任何账号会话：${profilesDir}`);
  console.error('  先跑：node scripts/meoo-login.mjs "秒悟 Meoo 5"');
  process.exit(2);
}

const profiles = readdirSync(profilesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => {
    const dir = join(profilesDir, d.name);
    let meta = { account: d.name, slug: d.name };
    try {
      meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
    } catch {
      // 老目录没有 meta.json，用目录名兜底
    }
    return { dir, ...meta };
  })
  .filter((p) => p.slug !== "_probe" && (!nameFilter || p.account === nameFilter));

if (!profiles.length) {
  console.error(`✗ 没有匹配的账号会话${nameFilter ? `（${nameFilter}）` : ""}`);
  process.exit(2);
}

const { chromium } = loadPlaywright();
console.log(`秒悟 Meoo 每日积分巡检 · ${new Date().toLocaleString("zh-CN")}`);

let failures = 0;
for (const p of profiles) {
  let ctx;
  try {
    ctx = await chromium.launchPersistentContext(p.dir, {
      executablePath: CHROME,
      headless: !headed,
      args: ["--no-sandbox"],
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto("https://meoo.com/", { waitUntil: "domcontentloaded", timeout: 45_000 });
    const r = await page.evaluate(async () => {
      const res = await fetch("/api/mc/entitlement/init", { credentials: "include" });
      if (res.status !== 200) return { status: res.status };
      const j = await res.json();
      const d = j?.data ?? {};
      return {
        status: res.status,
        initialized: d.initialized === true,
        granted: d.dailyLoginGranted === true,
        amount: d.dailyLoginGrantAmount ?? null,
        balance: d.dailyLoginBalanceAfter ?? null,
        skip: d.dailyLoginSkipReason || "",
        plan: d.currentPlanCode ?? null,
      };
    });
    if (r.status !== 200 || !r.initialized) {
      failures += 1;
      console.log(`  ${p.account}: ✗ 会话失效（HTTP ${r.status}），需重新执行 meoo-login.mjs 登录一次`);
    } else if (r.granted) {
      console.log(`  ${p.account}: ✓ 今日发放 +${r.amount ?? "?"} 积分${r.balance != null ? `（余额 ${r.balance}）` : ""}`);
    } else if (r.skip === "ALREADY_GRANTED_TODAY") {
      console.log(`  ${p.account}: ✓ 今日已领过${r.plan ? ` [${r.plan}]` : ""}`);
    } else {
      failures += 1;
      console.log(`  ${p.account}: ✗ 未发放（skip=${r.skip || "未知"}）`);
    }
  } catch (error) {
    failures += 1;
    console.log(`  ${p.account}: ✗ ${(error && error.message) || error}`);
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
}

console.log(failures ? `结束：${failures} 个账号需要处理` : "结束：全部正常");
process.exit(failures ? 1 : 0);
