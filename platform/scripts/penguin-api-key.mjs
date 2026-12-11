#!/usr/bin/env node
/**
 * 从已登录的 Penguin Go profile 取回（没有就新建）API key，并可顺手并入模型池。
 *
 * 站点没有 GET /api/keys；密钥列表在 /api/me/overview 的 apiKeys 里，
 * 完整值只能通过 POST /api/keys/{id}/copy 取回（页面「复制」按钮走的就是它）。
 * 完整 key 只在进程内流转，不打印到 stdout；池内看到的是尾号。
 *
 * 用法：
 *   node scripts/penguin-api-key.mjs account-4 --name coding-hub
 *   node scripts/penguin-api-key.mjs account-4 --onboard --verify
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(here, "..", "data");
const PROFILES_DIR = join(DATA_DIR, "penguin-profiles");
const CHROME = process.env.PENGUIN_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const SITE = "https://go.penguin.ooo/";
const PLATFORM = process.env.PLATFORM_BASE || "http://127.0.0.1:8480";

function loadPlaywright() {
  const require = createRequire(join(here, "..", "package.json"));
  for (const name of ["playwright-core", "playwright"]) {
    try { return require(name); } catch { /* try next */ }
  }
  throw new Error("找不到 playwright-core：请在 platform 目录执行 npm install");
}

function adminToken() {
  return readFileSync(join(DATA_DIR, "admin-token.txt"), "utf8").trim();
}

/** 页面内：读会话 → 找同名 key → 没有就建 → 复制完整值。返回 key 原文，只在内存里传。 */
async function fetchOrCreateKey(page, name) {
  return page.evaluate(async (keyName) => {
    const session = await (await fetch("/api/session", { credentials: "include" })).json();
    if (!session?.user?.id) return { error: "未登录" };
    const csrf = session.csrfToken;
    const headers = { "content-type": "application/json", "x-csrf-token": csrf };
    const readKeys = async () => {
      const response = await fetch("/api/me/overview", { credentials: "include" });
      const body = await response.json().catch(() => null);
      return Array.isArray(body?.apiKeys) ? body.apiKeys : [];
    };
    let keys = await readKeys();
    let target = keys.find((key) => key.name === keyName) ?? null;
    let created = false;
    if (!target) {
      const response = await fetch("/api/keys", {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({ name: keyName }),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        return { error: `创建 key 失败 HTTP ${response.status}: ${body.slice(0, 200)}` };
      }
      created = true;
      keys = await readKeys();
      target = keys.find((key) => key.name === keyName) ?? keys[keys.length - 1] ?? null;
    }
    if (!target?.id) return { error: "列表里找不到刚创建的 key" };
    const copy = await fetch(`/api/keys/${target.id}/copy`, {
      method: "POST",
      credentials: "include",
      headers,
      body: "{}",
    });
    const body = await copy.json().catch(() => null);
    if (!copy.ok || typeof body?.key !== "string" || !body.key.startsWith("ep_")) {
      return { error: `复制完整 key 失败 HTTP ${copy.status}: ${JSON.stringify(body).slice(0, 200)}` };
    }
    return {
      key: body.key,
      keyId: String(target.id),
      keyName: target.name,
      created,
      account: session.user.displayName || session.user.username || session.user.email || String(session.user.id),
      userId: String(session.user.id),
      keyCount: keys.length,
    };
  }, name);
}

async function main() {
  const args = process.argv.slice(2);
  const slot = args.find((arg) => !arg.startsWith("--"));
  const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const name = opt("--name") || "coding-hub";
  const onboard = args.includes("--onboard");
  const verify = args.includes("--verify");

  if (!slot) {
    console.error("用法：node scripts/penguin-api-key.mjs <slot> [--name coding-hub] [--onboard] [--verify]");
    process.exit(1);
  }
  const profileDir = join(PROFILES_DIR, String(slot).replace(/[\\/:*?"<>|\s]+/g, "_"));
  if (!existsSync(join(profileDir, "meta.json"))) {
    console.error(`✗ ${slot} 还没有登录会话；先跑 node scripts/penguin-login.mjs ${slot}`);
    process.exit(2);
  }
  if (!existsSync(CHROME)) {
    console.error(`✗ 找不到 Chrome：${CHROME}`);
    process.exit(1);
  }

  const { chromium } = loadPlaywright();
  const ctx = await chromium.launchPersistentContext(profileDir, {
    executablePath: CHROME,
    headless: true,
    args: ["--no-sandbox"],
  });
  let result;
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(SITE, { waitUntil: "domcontentloaded", timeout: 45_000 });
    result = await fetchOrCreateKey(page, name);
  } finally {
    await ctx.close();
  }
  if (result.error) {
    console.error(`✗ ${result.error}`);
    process.exit(1);
  }

  const summary = {
    slot,
    account: result.account,
    userId: result.userId,
    keyName: result.keyName,
    keyTail: `••••${result.key.slice(-4)}`,
    created: result.created,
    accountKeyCount: result.keyCount,
  };

  // 先用这把 key 直连 MMSP 验一次，确认它本身可用（池内轮转可能暂时轮不到它）。
  const upstreamStarted = Date.now();
  const upstream = await fetch("https://go.penguin.ooo/api/v1/stream", {
    method: "POST",
    headers: { authorization: `Bearer ${result.key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-3.6-flash",
      messages: [{ role: "user", content_items: [{ type: "text.done", text: "Reply with exactly: OK" }] }],
      config: { max_tokens: 1024 },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const upstreamText = await upstream.text();
  summary.upstream = {
    status: upstream.status,
    ms: Date.now() - upstreamStarted,
    ok: upstream.status === 200 && upstreamText.includes('"type":"text.done"'),
  };
  if (!summary.upstream.ok) {
    console.error(`✗ 新 key 直连 MMSP 失败 HTTP ${upstream.status}: ${upstreamText.slice(0, 200)}`);
    console.log(JSON.stringify(summary, null, 2));
    process.exit(1);
  }

  if (onboard) {
    const response = await fetch(`${PLATFORM}/api/penguin`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ keys: [result.key] }),
      signal: AbortSignal.timeout(120_000),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      console.error(`✗ 并入模型池失败 HTTP ${response.status}: ${JSON.stringify(body).slice(0, 300)}`);
      process.exit(1);
    }
    summary.pool = { keyCount: body.keyCount, keysMasked: body.keysMasked };
  }

  if (verify) {
    const started = Date.now();
    const response = await fetch(`${PLATFORM}/gw/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken()}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "penguin-gemini-3.6-flash",
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
        max_tokens: 1024,
      }),
      signal: AbortSignal.timeout(120_000),
    });
    const body = await response.json().catch(() => null);
    summary.verify = {
      model: "penguin-gemini-3.6-flash",
      status: response.status,
      ms: Date.now() - started,
      content: String(body?.choices?.[0]?.message?.content ?? "").trim().slice(0, 20),
    };
    if (!response.ok) {
      console.error(`✗ 实调失败 HTTP ${response.status}: ${JSON.stringify(body).slice(0, 300)}`);
      console.log(JSON.stringify(summary, null, 2));
      process.exit(1);
    }
  }

  console.log(JSON.stringify(summary, null, 2));
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main().catch((error) => {
    console.error(`✗ 取 key 失败：${error.message}`);
    process.exitCode = 1;
  });
}
