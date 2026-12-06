#!/usr/bin/env node
/**
 * 小浣熊 6 号一键巡检/刷新。
 *
 * 前提：每个账号有一份独立的 Chrome 用户目录（data/raccoon-profiles/<名字>-clean），
 * 里面保存着该账号的浏览器会话（cookie 含 httpOnly）。只要会话没被上游吊销，
 * 本脚本就能无头打开、读出当前 xhx_token，和引擎里存的比对，不同就删号重建。
 *
 * 用法：
 *   node scripts/raccoon-refresh-all.mjs            # 巡检全部 clean profile
 *   node scripts/raccoon-refresh-all.mjs --check    # 只检查不写引擎
 *
 * 退出码：0 全部可用；1 有账号需要人工重新登录。
 */
import { createRequire } from "node:module";
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "data");
const profilesDir = join(dataDir, "raccoon-profiles");
const CHROME = process.env.RACCOON_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const CHECK_ONLY = process.argv.includes("--check");

function loadPlaywright() {
  for (const root of [join(here, ".."), "D:/openxlab-farm-mohmal-http-分享版/"]) {
    try {
      return createRequire(root.includes("openxlab") ? root : join(root, "package.json"))("playwright");
    } catch {}
  }
  throw new Error("找不到 playwright");
}

function engineKey() {
  const mk = readFileSync(join(dataDir, "master.key"), "utf8").trim();
  const db = new DatabaseSync(join(dataDir, "platform.db"), { readOnly: true });
  const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
  db.close();
  const [p, iv, tag, ct] = row.value.split(":");
  const dc = createDecipheriv("aes-256-gcm", Buffer.from(mk, "hex"), Buffer.from(iv, "base64url"));
  dc.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
}

/** 直连上游验证 token 是否仍被接受（不带自动化环境，纯 HTTP）。 */
async function tokenAlive(token) {
  try {
    const res = await fetch("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ model: "raccoon-090dd3", messages: [{ role: "user", content: "1" }], stream: false }),
      signal: AbortSignal.timeout(45_000),
    });
    const text = await res.text();
    return res.status === 200 && text.includes('"choices"');
  } catch {
    return false;
  }
}

if (!existsSync(profilesDir)) {
  console.error(`✗ 没有 profile 目录：${profilesDir}`);
  process.exit(1);
}
const profiles = readdirSync(profilesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name.endsWith("-clean"))
  .map((d) => d.name);

if (!profiles.length) {
  console.error("✗ 没有 *-clean profile，先按台账流程用普通 Chrome 登录一次");
  process.exit(1);
}

const key = engineKey();
const H = { authorization: "Bearer " + key, "x-api-key": key, "content-type": "application/json" };
const list = await (await fetch("http://127.0.0.1:3065/api/accounts", { headers: H })).json();
const raccoons = list.data.accounts.filter((a) => a.provider === "raccoon");

const { chromium } = loadPlaywright();
let needLogin = 0;
let refreshed = 0;
console.log(`小浣熊巡检 · ${new Date().toLocaleString("zh-CN")} · ${profiles.length} 个 profile`);

for (const name of profiles) {
  const dir = join(profilesDir, name);
  let ctx;
  try {
    ctx = await chromium.launchPersistentContext(dir, {
      executablePath: CHROME,
      headless: true,
      ignoreDefaultArgs: ["--enable-automation"],
      args: ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto("https://www.xiaohuanxiong.com/work/home", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForTimeout(2500);
    const cookies = await ctx.cookies("https://www.xiaohuanxiong.com");
    const tok = (cookies.find((c) => c.name === "xhx_token") || {}).value || "";
    const uid = (cookies.find((c) => c.name === "user_id") || {}).value || "";
    if (!tok) {
      needLogin += 1;
      console.log(`  ${name}: ✗ 无 xhx_token（会话已吊销，需人工登录）`);
      continue;
    }
    const alive = await tokenAlive(tok);
    if (!alive) {
      needLogin += 1;
      console.log(`  ${name}: ✗ token 被上游拒绝（会话仍在但凭证失效，需人工登录）`);
      continue;
    }
    const old = raccoons.find((a) => String(a.uid) === String(uid));
    if (CHECK_ONLY) {
      console.log(`  ${name}: ✓ token 有效（uid ${uid}${old ? "" : " · 引擎无此号"}）`);
      continue;
    }
    if (old && old.tokenTail === tok.slice(-4)) {
      console.log(`  ${name}: ✓ token 未变，跳过`);
      continue;
    }
    if (old) {
      await fetch(`http://127.0.0.1:3065/api/accounts/${encodeURIComponent(old.id)}`, { method: "DELETE", headers: H });
    }
    const created = await fetch("http://127.0.0.1:3065/api/accounts", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ provider: "raccoon", name: old?.name || `Raccoon${uid}`, token: tok }),
    });
    const cj = await created.json().catch(() => ({}));
    const acc = cj.account || cj.data?.account || {};
    if (acc.id) {
      refreshed += 1;
      console.log(`  ${name}: ✓ 已刷新引擎账号（tail ${acc.tokenTail}）`);
    } else {
      needLogin += 1;
      console.log(`  ${name}: ✗ 重建失败 ${cj.error || created.status}`);
    }
  } catch (error) {
    needLogin += 1;
    console.log(`  ${name}: ✗ ${(error && error.message) || error}`.slice(0, 140));
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
}

console.log(
  needLogin
    ? `结束：${refreshed} 个已刷新，${needLogin} 个需要人工登录（用普通 Chrome 打开对应 profile 登录）`
    : `结束：全部正常${refreshed ? `（${refreshed} 个已刷新）` : ""}`,
);
process.exit(needLogin ? 1 : 0);
