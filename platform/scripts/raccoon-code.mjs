#!/usr/bin/env node
/**
 * 商汤小浣熊验证码远程填写器（配合 raccoon-login.mjs 的 --cdp-port）。
 * 登录表单在 xiaohuanxiong.com 页面顶层（不在 iframe），勾协议→填手机号已由 raccoon-login 完成；
 * 这里只填验证码并提交。
 *
 * 用法：node scripts/raccoon-code.mjs <验证码> [--port 9343]
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function loadPlaywright() {
  const roots = [join(here, ".."), "D:/openxlab-farm-mohmal-http-分享版/"];
  for (const root of roots) {
    try {
      return createRequire(root.includes("openxlab") ? root : join(root, "package.json"))("playwright");
    } catch {
      // try next
    }
  }
  throw new Error("找不到 playwright");
}

const args = process.argv.slice(2);
const code = args.find((a) => !a.startsWith("--"))?.trim();
const portArg = args.indexOf("--port");
const port = portArg >= 0 ? Number(args[portArg + 1]) : 9343;

if (!code) {
  console.error("用法：node scripts/raccoon-code.mjs <验证码> [--port 9343]");
  process.exit(1);
}

const { chromium } = loadPlaywright();
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const ctx = browser.contexts()[0];
const page = ctx.pages().find((p) => (p.url() || "").includes("xiaohuanxiong.com")) || ctx.pages()[0];
if (!page) {
  console.error(`✗ CDP ${port} 上没有小浣熊页面`);
  process.exit(1);
}
await page.bringToFront().catch(() => {});

const filled = await page.evaluate((c) => {
  const el = document.querySelector('input[placeholder*="验证码"]');
  if (!el) return "no-code-input";
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setter.call(el, c);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  el.blur();
  return "filled";
}, code);
if (filled !== "filled") {
  console.error(`✗ 填验证码失败：${filled}`);
  process.exit(1);
}

const submit = await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll("button")).find(
    (b) => /^登录$/.test((b.textContent || "").trim()) && (b.offsetWidth || b.offsetHeight) && !b.disabled,
  );
  if (!btn) return "no-login-button";
  btn.click();
  return "submitted";
});
console.log(`验证码已填入，提交：${submit}`);

// 等主循环检测到 xhx_token 并保存
const startedAt = Date.now();
let ok = false;
while (Date.now() - startedAt < 60_000) {
  await page.waitForTimeout(3000).catch(() => {});
  try {
    const has = await page.evaluate(() => /(?:^|;\s*)xhx_token=/.test(document.cookie));
    if (has) { ok = true; console.log("✓ xhx_token 已出现，raccoon-login.mjs 会自动保存并入池"); break; }
  } catch {}
}
await browser.close().catch(() => {});
process.exit(ok ? 0 : 1);
