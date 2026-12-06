#!/usr/bin/env node
/**
 * 秒悟 Meoo 验证码远程填写器（配合 meoo-login.mjs 的 --cdp-port）。
 *
 * 阿里云登录表单在 passport.aliyun.com 的 iframe 里，因此这里先定位 iframe 再填码。
 * 用法：
 *   node scripts/meoo-code.mjs <验证码> [--port 9341]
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
const port = portArg >= 0 ? Number(args[portArg + 1]) : 9341;

if (!code) {
  console.error("用法：node scripts/meoo-code.mjs <验证码> [--port 9341]");
  process.exit(1);
}

const { chromium } = loadPlaywright();
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const ctx = browser.contexts()[0];
const page =
  ctx.pages().find((p) => /meoo\.com|aliyun\.com/.test(p.url() || "")) || ctx.pages()[0];
if (!page) {
  console.error(`✗ CDP ${port} 上没有可用的页面`);
  process.exit(1);
}
await page.bringToFront().catch(() => {});

const frame = page.frames().find((f) => (f.url() || "").includes("passport.aliyun.com"));
if (!frame) {
  console.error("✗ 没找到阿里云登录 iframe（窗口可能还停在 meoo 首页，请先点登录）");
  process.exit(1);
}

// 勾选协议（若存在）
await frame
  .evaluate(() => {
    const cb = document.querySelector("#fm-agreement-checkbox");
    if (cb && !cb.checked) cb.click();
    return true;
  })
  .catch(() => {});

const filled = await frame.evaluate((c) => {
  const el = Array.from(document.querySelectorAll("input")).find(
    (i) => (i.offsetWidth || i.offsetHeight) && /验证码/.test(i.placeholder || ""),
  );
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

const submit = await frame.evaluate(() => {
  const btn = Array.from(document.querySelectorAll("button, [role='button'], a")).find(
    (b) =>
      /^(登录|登录\/注册|立即登录)$/.test((b.textContent || "").replace(/\s+/g, "")) &&
      (b.offsetWidth || b.offsetHeight) &&
      !b.disabled,
  );
  if (!btn) return "no-login-button";
  btn.click();
  return "submitted";
});
console.log(`验证码已填入，提交：${submit}`);

// 等 meoo-login.mjs 的主循环自己判定成功并保存会话；这里只做旁证
const startedAt = Date.now();
let ok = false;
while (Date.now() - startedAt < 60_000) {
  await page.waitForTimeout(3000).catch(() => {});
  const target = ctx.pages().find((p) => (p.url() || "").includes("meoo.com"));
  if (!target) continue;
  try {
    const st = await target.evaluate(async () => {
      const res = await fetch("/api/mc/entitlement/init", { credentials: "include" });
      if (res.status !== 200) return { status: res.status };
      const j = await res.json();
      return { status: 200, initialized: j?.data?.initialized === true, skip: j?.data?.dailyLoginSkipReason };
    });
    if (st.status === 200 && st.initialized) {
      ok = true;
      console.log(`✓ 登录生效（${st.skip || "granted"}）；会话由 meoo-login.mjs 保存`);
      break;
    }
  } catch {
    // 跳转中
  }
}
await browser.close().catch(() => {});
process.exit(ok ? 0 : 1);
