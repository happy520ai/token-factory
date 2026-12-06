#!/usr/bin/env node
/**
 * 秒悟 Meoo 手机号远程填写器（配合 meoo-login.mjs 的 --cdp-port）。
 * 走到阿里云登录 iframe，勾协议、填手机号、点「获取验证码」。
 *
 * 用法：node scripts/meoo-phone.mjs 156xxxxxxxx [--port 9342]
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
const phone = (args.find((a) => !a.startsWith("--")) || "").trim();
const portArg = args.indexOf("--port");
const port = portArg >= 0 ? Number(args[portArg + 1]) : 9342;

if (!/^\d{6,15}$/.test(phone)) {
  console.error("用法：node scripts/meoo-phone.mjs <手机号> [--port 9342]");
  process.exit(1);
}

const { chromium } = loadPlaywright();
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const ctx = browser.contexts()[0];
const page = ctx.pages().find((p) => /meoo\.com|aliyun\.com/.test(p.url() || "")) || ctx.pages()[0];
if (!page) {
  console.error(`✗ CDP ${port} 上没有可用页面`);
  process.exit(1);
}
await page.bringToFront().catch(() => {});

let frame = page.frames().find((f) => (f.url() || "").includes("passport.aliyun.com"));
if (!frame) {
  // 首页先点「登录」拉起 SSO
  await page
    .evaluate(() => {
      const el = Array.from(document.querySelectorAll("button, a")).find(
        (b) => /^\s*(登录|登录\/注册|立即登录)\s*$/.test((b.textContent || "")) && (b.offsetWidth || b.offsetHeight),
      );
      if (el) el.click();
      return !!el;
    })
    .catch(() => {});
  for (let i = 0; i < 20 && !frame; i++) {
    await page.waitForTimeout(1500).catch(() => {});
    frame = page.frames().find((f) => (f.url() || "").includes("passport.aliyun.com"));
  }
}
if (!frame) {
  console.error("✗ 没找到阿里云登录 iframe");
  process.exit(1);
}

await frame
  .evaluate(() => {
    const cb = document.querySelector("#fm-agreement-checkbox");
    if (cb && !cb.checked) cb.click();
  })
  .catch(() => {});

const filled = await frame.evaluate((num) => {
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
if (filled !== "filled") {
  console.error(`✗ 填手机号失败：${filled}`);
  process.exit(1);
}

const sent = await frame.evaluate(() => {
  const btn = Array.from(document.querySelectorAll("button, a, [role='button'], span")).find(
    (b) => /获取验证码|发送验证码/.test((b.textContent || "").trim()) && (b.offsetWidth || b.offsetHeight),
  );
  if (!btn) return "no-send-button";
  btn.click();
  return "sent";
});
await page.waitForTimeout(2500);
const state = await frame.evaluate(() => {
  const b = Array.from(document.querySelectorAll("button, a, span")).map((x) => (x.textContent || "").trim()).filter((t) => /重发|秒后/.test(t));
  return b.slice(0, 2);
});
console.log(`手机号 ${phone} 已填入，发码：${sent}｜界面：${JSON.stringify(state)}`);
await browser.close().catch(() => {});
process.exit(sent === "sent" ? 0 : 1);
