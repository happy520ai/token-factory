#!/usr/bin/env node
/**
 * 秒悟 Meoo 登录采集器。
 *
 * 秒悟的「每日登录赠送积分」由上游在页面加载 / GET /api/mc/entitlement/init 时自动发放，
 * 没有独立签到按钮；其会话带 httpOnly cookie + 签名绑定，Node 侧直接带 cookie 会被判 NEED_LOGIN。
 * 因此每个账号用一份独立的 Chrome 用户目录（playwright persistent context）保存真实会话，
 * 登录一次后，meoo-checkin.mjs 即可每天无头复用。
 *
 * 用法：
 *   node scripts/meoo-login.mjs "秒悟 Meoo 5" [--timeout 600]
 *
 * 依赖：playwright（优先本仓库 node_modules，其次 D:/openxlab-farm-mohmal-http-分享版/node_modules），
 *       以及系统 Chrome（默认 C:/Program Files/Google/Chrome/Application/chrome.exe）。
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "data");
const profilesDir = join(dataDir, "meoo-profiles");
const CHROME = process.env.MEOO_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";

function loadPlaywright() {
  const roots = [
    join(here, ".."),
    "D:/openxlab-farm-mohmal-http-分享版/",
  ];
  for (const root of roots) {
    try {
      return createRequire(root.includes("openxlab") ? root : join(root, "package.json"))("playwright");
    } catch {
      // try next
    }
  }
  throw new Error("找不到 playwright：请在本仓库或 D:/openxlab-farm-mohmal-http-分享版 安装");
}

export function slugOf(name) {
  return name.replace(/[\\/:*?"<>|\s]+/g, "_");
}

const args = process.argv.slice(2);
const accountName = args.find((a) => !a.startsWith("--"));
const timeoutArg = args.indexOf("--timeout");
const timeoutMs = Number(timeoutArg >= 0 ? args[timeoutArg + 1] : 600) * 1000;
const phoneArg = args.indexOf("--phone");
const phone = phoneArg >= 0 ? args[phoneArg + 1] : null;
const portArg = args.indexOf("--cdp-port");
const cdpPort = portArg >= 0 ? Number(args[portArg + 1]) : 9333;

if (!accountName) {
  console.error('用法：node scripts/meoo-login.mjs "<账号名>" [--timeout 600]');
  process.exit(1);
}
if (!existsSync(CHROME)) {
  console.error(`✗ 找不到 Chrome：${CHROME}（可用 MEOO_CHROME 环境变量指定）`);
  process.exit(1);
}

const { chromium } = loadPlaywright();
const slug = slugOf(accountName);
const profileDir = join(profilesDir, slug);
mkdirSync(profileDir, { recursive: true });
writeFileSync(join(profileDir, "meta.json"), JSON.stringify({ account: accountName, slug }, null, 2), "utf8");

console.log(`打开 Chrome 登录秒悟：${accountName}`);
console.log(`用户目录：${profileDir}`);
console.log("请在窗口里用该账号的手机号完成登录（短信验证码），登录成功会自动识别…");

const ctx = await chromium.launchPersistentContext(profileDir, {
  executablePath: CHROME,
  headless: false,
  args: ["--no-sandbox", "--start-maximized", `--remote-debugging-port=${cdpPort}`],
  viewport: null,
});
const page = ctx.pages()[0] || (await ctx.newPage());
await page.goto("https://meoo.com/", { waitUntil: "domcontentloaded", timeout: 45_000 });
console.log(`CDP 端口：${cdpPort}（可用 scripts/meoo-code.mjs 远程填验证码）`);

if (phone) {
  // 自动走到阿里云登录 iframe 填手机号并点「获取验证码」；验证码由 scripts/meoo-code.mjs 远程填。
  // 登录表单在 passport.aliyun.com 的 iframe 里，首页需要先点「登录」才会拉起。
  await page
    .evaluate(() => {
      const el = Array.from(document.querySelectorAll("button, a")).find(
        (b) => /^\s*(登录|登录\/注册|立即登录)\s*$/.test((b.textContent || "")) && (b.offsetWidth || b.offsetHeight),
      );
      if (el) el.click();
      return !!el;
    })
    .catch(() => {});

  let loginFrame = null;
  for (let i = 0; i < 20 && !loginFrame; i++) {
    await page.waitForTimeout(1500).catch(() => {});
    loginFrame = page.frames().find((f) => (f.url() || "").includes("passport.aliyun.com"));
  }
  if (!loginFrame) {
    console.log("⚠️ 没等到阿里云登录 iframe，请手动点登录并输入手机号");
  } else {
    await loginFrame
      .evaluate(() => {
        const cb = document.querySelector("#fm-agreement-checkbox");
        if (cb && !cb.checked) cb.click();
      })
      .catch(() => {});
    const filled = await loginFrame.evaluate((num) => {
      const el = Array.from(document.querySelectorAll("input")).find(
        (i) => (i.offsetWidth || i.offsetHeight) && (i.type === "tel" || /手机号/.test(i.placeholder || "")),
      );
      if (!el) return "no-input";
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, num);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      el.blur();
      return "filled";
    }, phone);
    if (filled === "filled") {
      const sent = await loginFrame.evaluate(() => {
        const btn = Array.from(document.querySelectorAll("button, a, [role='button'], span")).find(
          (b) => /获取验证码|发送验证码/.test((b.textContent || "").trim()) && (b.offsetWidth || b.offsetHeight),
        );
        if (!btn) return "no-send-button";
        btn.click();
        return "sent";
      });
      console.log(`手机号 ${phone} 已填入，发码结果：${sent}`);
    } else {
      console.log(`⚠️ 填手机号失败（${filled}），请手动输入`);
    }
  }
}

const startedAt = Date.now();
let ok = false;
while (Date.now() - startedAt < timeoutMs) {
  try {
    const state = await page.evaluate(async () => {
      const res = await fetch("/api/mc/entitlement/init", { credentials: "include" });
      if (res.status !== 200) return { status: res.status };
      const j = await res.json();
      return { status: 200, initialized: j?.data?.initialized === true };
    });
    if (state.status === 200 && state.initialized) {
      ok = true;
      break;
    }
  } catch {
    // 页面跳转中，继续等
  }
  await new Promise((r) => setTimeout(r, 3000));
}

if (ok) {
  // 顺手触发一次每日登录积分（幂等：当天已领会返回 ALREADY_GRANTED_TODAY）
  const grant = await page.evaluate(async () => {
    const res = await fetch("/api/mc/entitlement/init", { credentials: "include" });
    const j = await res.json();
    const d = j?.data ?? {};
    return { granted: d.dailyLoginGranted, amount: d.dailyLoginGrantAmount, skip: d.dailyLoginSkipReason };
  });
  console.log(
    `✓ 登录成功：${accountName}` +
      (grant.granted ? `（今日发放 +${grant.amount}）` : `（今日已领：${grant.skip || "-"}）`),
  );
  console.log(`会话已保存到 ${profileDir}，之后由 meoo-checkin.mjs 每日无头复用。`);
} else {
  console.error(`✗ 等待登录超时（${Math.round(timeoutMs / 1000)}s）`);
}
await ctx.close();
process.exit(ok ? 0 : 1);
