#!/usr/bin/env node
/**
 * 商汤小浣熊（xiaohuanxiong.com）token 采集器。
 *
 * 与秒悟同样的坑：登录表单在 iframe 里、CDP 端口易撞车。这里每个账号一个独立 Chrome
 * profile（playwright persistent context），登录成功后从 cookie 读 xhx_token，
 * 直接调引擎 API 更新/创建对应 raccoon 账号。**登录后绝不登出**——登出会吊销 IAM 会话。
 *
 * 用法：
 *   node scripts/raccoon-login.mjs "<账号名>" --phone 130xxxxxxxx [--cdp-port 9343] [--timeout 600]
 *   node scripts/raccoon-code.mjs <验证码> --port 9343   # 远程填验证码
 *
 * 引擎账号对齐：--engine-id 指定已有账号则 PATCH 更新 token；否则按手机号尾号建新号。
 * 依赖：playwright（本仓库或 D:/openxlab-farm-mohmal-http-分享版/node_modules）+ 系统 Chrome。
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "data");
const profilesDir = join(dataDir, "raccoon-profiles");
const CHROME = process.env.RACCOON_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";

function loadPlaywright() {
  const roots = [join(here, ".."), "D:/openxlab-farm-mohmal-http-分享版/"];
  for (const root of roots) {
    try {
      return createRequire(root.includes("openxlab") ? root : join(root, "package.json"))("playwright");
    } catch {
      // try next
    }
  }
  throw new Error("找不到 playwright：请在本仓库或 farm 目录安装");
}

export function slugOf(name) {
  return name.replace(/[\\/:*?"<>|\s]+/g, "_");
}

const args = process.argv.slice(2);
const accountName = args.find((a) => !a.startsWith("--"));
const opt = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
};
const phone = opt("--phone");
const cdpPort = Number(opt("--cdp-port") || 9343);
const timeoutMs = Number(opt("--timeout") || 600) * 1000;
const engineId = opt("--engine-id");

if (!accountName) {
  console.error('用法：node scripts/raccoon-login.mjs "<账号名>" [--phone 13x...] [--engine-id raccoon-account-...] [--cdp-port 9343] [--timeout 600]');
  process.exit(1);
}
if (!existsSync(CHROME)) {
  console.error(`✗ 找不到 Chrome：${CHROME}`);
  process.exit(1);
}

const { chromium } = loadPlaywright();
const slug = slugOf(accountName);
const profileDir = join(profilesDir, slug);
mkdirSync(profileDir, { recursive: true });
writeFileSync(join(profileDir, "meta.json"), JSON.stringify({ account: accountName, slug, phone }, null, 2), "utf8");

console.log(`打开 Chrome 登录小浣熊：${accountName}`);
console.log(`用户目录：${profileDir}（登录后请勿在网页点退出）`);

const ctx = await chromium.launchPersistentContext(profileDir, {
  executablePath: CHROME,
  headless: false,
  // 阿里云无痕验证会把带 --enable-automation 的浏览器判成机器人 → captcha_token invalid。
  // 去掉自动化标志并掩盖 navigator.webdriver，让登录页当成真人环境。
  ignoreDefaultArgs: ["--enable-automation"],
  args: [
    "--no-sandbox",
    "--start-maximized",
    "--disable-blink-features=AutomationControlled",
    `--remote-debugging-port=${cdpPort}`,
  ],
  viewport: null,
});
await ctx.addInitScript(() => {
  Object.defineProperty(navigator, "webdriver", { get: () => undefined });
});
const page = ctx.pages()[0] || (await ctx.newPage());
await page.goto("https://www.xiaohuanxiong.com/work/home", { waitUntil: "domcontentloaded", timeout: 45_000 });

if (phone) {
  // 登录面板：未登录时页面显示「注册/登录」按钮；协议复选框是 button[role=checkbox]
  await page
    .evaluate(() => {
      const btn = Array.from(document.querySelectorAll("button")).find(
        (b) => /注册\/登录|登录/.test((b.textContent || "").trim()) && (b.offsetWidth || b.offsetHeight),
      );
      if (btn) btn.click();
      return !!btn;
    })
    .catch(() => {});
  await page.waitForTimeout(2000);
  // 勾选协议（xianhuanxiong 用 button[role=checkbox]，setChecked 无效，用坐标点）
  await page
    .evaluate(() => {
      const cb = document.querySelector('[role="checkbox"]');
      if (!cb) return "no-cb";
      const checked = cb.getAttribute("aria-checked") === "true" || cb.dataset.state === "checked";
      if (!checked) {
        const r = cb.getBoundingClientRect();
        const ev = (type) => cb.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
        ev("pointerdown"); ev("mousedown"); ev("pointerup"); ev("mouseup"); ev("click");
      }
      return "ok";
    })
    .catch(() => {});
  await page.waitForTimeout(600);
  const filled = await page.evaluate((num) => {
    const el = document.querySelector('input[placeholder*="手机号"]');
    if (!el) return "no-phone-input";
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(el, num);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.blur();
    return "filled";
  }, phone);
  if (filled === "filled") {
    const sent = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll("button")).find(
        (b) => /发送验证码/.test((b.textContent || "").trim()) && (b.offsetWidth || b.offsetHeight),
      );
      if (!btn) return "no-send-button";
      btn.click();
      return "sent";
    });
    console.log(`手机号 ${phone} 已填入，发码：${sent}`);
  } else {
    console.log(`⚠️ 填手机号失败（${filled}），请在窗口里手动输入`);
  }
}

// 轮询登录态：cookie 出现 xhx_token 即视为登录成功
const startedAt = Date.now();
let token = null;
while (Date.now() - startedAt < timeoutMs && !token) {
  try {
    token = await page.evaluate(() => {
      const m = document.cookie.match(/(?:^|;\s*)xhx_token=([^;]*)/);
      return m ? m[1] : null;
    });
  } catch {
    // 跳转中
  }
  if (!token) await page.waitForTimeout(3000);
}

if (!token) {
  console.error(`✗ 等待登录超时（${Math.round(timeoutMs / 1000)}s）`);
  await ctx.close().catch(() => {});
  process.exit(1);
}

// 解析 uid 与 exp
let uid = "", exp = "";
try {
  const payload = JSON.parse(Buffer.from(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  exp = payload.exp ? new Date(payload.exp * 1000).toISOString() : "";
} catch {}
try {
  const c = await ctx.cookies();
  uid = c.find((x) => x.name === "user_id")?.value || "";
} catch {}

// 取账号名（页面 user_name cookie）
let siteName = "";
try {
  siteName = await page.evaluate(() => {
    const m = document.cookie.match(/(?:^|;\s*)user_name=([^;]*)/);
    return m ? decodeURIComponent(m[1]) : "";
  });
} catch {}

// 引擎 API 凭证：复用 onboard.mjs 的解密逻辑
async function engineToken() {
  const { DatabaseSync } = await import("node:sqlite");
  const { createDecipheriv } = await import("node:crypto");
  const masterKey = readFileSync(join(dataDir, "master.key"), "utf8").trim();
  const db = new DatabaseSync(join(dataDir, "platform.db"), { readOnly: true });
  const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
  db.close();
  const [prefix, iv, tag, ct] = row.value.split(":");
  const dc = createDecipheriv("aes-256-gcm", Buffer.from(masterKey, "hex"), Buffer.from(iv, "base64url"));
  dc.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
}

async function pushToEngine(tok) {
  const key = await engineToken();
  const headers = { "content-type": "application/json", authorization: `Bearer ${key}`, "x-api-key": key };
  const call = async (path, method, body) => {
    const res = await fetch(`http://127.0.0.1:3065${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text.slice(0, 200) }; }
  };
  // 引擎对 raccoon 的 PATCH {token} 返回 200 但不落地（实测 tokenTail 不变），
  // 所以更新凭证一律走「删旧号 + 顶层 token 建新号」。
  let deleted = null;
  if (engineId) {
    const del = await call(`/api/accounts/${encodeURIComponent(engineId)}`, "DELETE");
    deleted = del.status;
  }
  const r = await call("/api/accounts", "POST", { provider: "raccoon", name: accountName, token: tok });
  const account = r.body?.account || r.body?.data?.account || {};
  const id = account.id || r.body?.id || "";
  return { created: r.status === 200 && !!id, deleted, id, resp: r };
}

let pushed = null;
try {
  pushed = await pushToEngine(token);
} catch (e) {
  console.error("⚠️ 引擎推送失败（token 已打印，可手动更新）：", e.message);
}

console.log("========================================");
console.log(`✓ 登录成功：${accountName}${siteName ? `（站内名 ${siteName}）` : ""}`);
console.log(`  uid=${uid || "?"} exp=${exp || "?"}`);
if (pushed) {
  console.log(pushed.created ? `  ✓ 已重建入池 ${pushed.id}` : `  ⚠️ 引擎返回：${JSON.stringify(pushed.resp).slice(0, 200)}`);
}
console.log("  会话保留在 profile，勿登出。现在可以关闭窗口。");
console.log("========================================");

// 保留窗口 3 秒后自动关闭（不登出）
await page.waitForTimeout(3000).catch(() => {});
await ctx.close().catch(() => {});
process.exit(0);
