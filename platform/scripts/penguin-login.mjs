#!/usr/bin/env node
/**
 * Penguin Go（go.penguin.ooo）登录会话采集器。
 *
 * 站点登录走 qying.site OAuth（手机/邮箱验证码、GitHub、观猹、密码），
 * 没有纯 API 登录方式，所以每个账号一个独立的 Chrome profile：
 * 打开窗口 → 你手动登录一次 → 脚本检测到 /api/session 返回 user 就保存并关窗。
 * 之后 penguin-checkin.mjs 用同一个 profile 无头签到，不再需要你操作。
 *
 * 用法：
 *   node scripts/penguin-login.mjs account-1 [--timeout 600] [--port 9345]
 *   node scripts/penguin-login.mjs account-2
 *   node scripts/penguin-login.mjs account-3
 *
 * 登录后请勿在页面点退出；退出会清掉会话，需要重新跑一次本脚本。
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = join(here, "..", "data");
export const PROFILES_DIR = join(DATA_DIR, "penguin-profiles");
const CHROME = process.env.PENGUIN_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const SITE = "https://go.penguin.ooo/";

export function profileDirOf(slot) {
  const safe = String(slot).replace(/[\\/:*?"<>|\s]+/g, "_");
  return join(PROFILES_DIR, safe);
}

function loadPlaywright() {
  const require = createRequire(join(here, "..", "package.json"));
  const candidates = ["playwright-core", "playwright"];
  for (const name of candidates) {
    try { return require(name); } catch { /* try next */ }
  }
  throw new Error("找不到 playwright-core：请在 platform 目录执行 npm install");
}

/** 在页面上下文里读会话（同源 fetch，带 cookie）。 */
export async function readSession(page) {
  return page.evaluate(async () => {
    try {
      const response = await fetch("/api/session", { credentials: "include" });
      const body = await response.json().catch(() => null);
      return { status: response.status, body };
    } catch (error) {
      return { status: 0, error: String(error) };
    }
  });
}

async function main() {
  const args = process.argv.slice(2);
  const slot = args.find((arg) => !arg.startsWith("--"));
  const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const timeoutMs = Number(opt("--timeout") || 600) * 1000;
  const port = Number(opt("--port") || 9345);
  // 邀请链接等入口页用 --url 指定；登录检测仍以 go.penguin.ooo 的会话为准。
  const startUrl = opt("--url") || SITE;

  if (!slot) {
    console.error("用法：node scripts/penguin-login.mjs <slot> [--timeout 600] [--port 9345]");
    process.exit(1);
  }
  if (!existsSync(CHROME)) {
    console.error(`✗ 找不到 Chrome：${CHROME}`);
    process.exit(1);
  }

  const { chromium } = loadPlaywright();
  const profileDir = profileDirOf(slot);
  mkdirSync(profileDir, { recursive: true });
  console.log(`打开 Penguin Go 登录窗口：${slot}`);
  console.log(`Chrome profile：${profileDir}`);
  console.log("请在弹出的窗口里完成登录（qying.site 验证码 / GitHub / 观猹 / 密码均可），成功后窗口会自动关闭。");

  const ctx = await chromium.launchPersistentContext(profileDir, {
    executablePath: CHROME,
    headless: false,
    ignoreDefaultArgs: ["--enable-automation"],
    args: [
      "--no-sandbox",
      "--start-maximized",
      "--disable-blink-features=AutomationControlled",
      `--remote-debugging-port=${port}`,
    ],
    viewport: null,
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });

  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});

  let closed = false;
  ctx.on("close", () => { closed = true; });
  const deadline = Date.now() + timeoutMs;
  let user = null;
  let cookieSignature = "";
  while (!closed && Date.now() < deadline) {
    // 不要驱动登录页：OAuth 页面可能停在 qying.site，把用户正在操作的标签页
    // 导航回站内会直接打断登录。这里只观察 go.penguin.ooo 的 Cookie 变化，
    // 出现新 Cookie 后再另开标签验证会话。
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (closed) break;
    const cookies = await ctx.cookies("https://go.penguin.ooo").catch(() => []);
    if (!cookies.length) continue;
    const signature = cookies.map((cookie) => `${cookie.name}=${cookie.value.length}`).sort().join("|");
    if (signature === cookieSignature) continue;
    cookieSignature = signature;
    const probe = await ctx.newPage().catch(() => null);
    if (!probe) break;
    await probe.goto(SITE, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    const session = await readSession(probe).catch(() => null);
    await probe.close().catch(() => {});
    if (session?.body?.user?.id) {
      user = session.body.user;
      break;
    }
  }

  if (!user) {
    await ctx.close().catch(() => {});
    if (closed) {
      console.error(`✗ 登录窗口被关闭（slot=${slot}），未检测到登录；重新执行本脚本可再打开。`);
      process.exit(3);
    }
    console.error(`✗ ${timeoutMs / 1000}s 内没有检测到登录（slot=${slot}）；重新执行本脚本再试。`);
    process.exit(2);
  }

  const meta = {
    slot,
    account: user.displayName || user.username || user.name || user.email || user.id,
    userId: String(user.id),
    email: user.email ?? null,
    savedAt: new Date().toISOString(),
  };
  writeFileSync(join(profileDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  console.log(`✓ 登录成功：${meta.account}（userId=${meta.userId}）`);
  await ctx.close();
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main().catch((error) => {
    console.error(`✗ 登录失败：${error.message}`);
    process.exitCode = 1;
  });
}
