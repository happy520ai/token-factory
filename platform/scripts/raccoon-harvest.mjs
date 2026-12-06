#!/usr/bin/env node
/**
 * 从已登录的小浣熊浏览器（普通 Chrome + 调试端口）采摘 token，并删旧号重建引擎账号。
 *
 * 前置：用户在一个「普通 Chrome」里手动登录（Start-Process chrome.exe --remote-debugging-port=93xx --user-data-dir=...）。
 * 为什么不用 Playwright 启动：自动化实例会被阿里云无痕验证判 robot（captcha_token invalid）。
 *
 * 用法：node scripts/raccoon-harvest.mjs --port 9350
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "data");
const CHROME_REQ = "D:/openxlab-farm-mohmal-http-分享版/";

function loadPlaywright() {
  for (const root of [join(here, ".."), CHROME_REQ]) {
    try { return createRequire(root.includes("openxlab") ? root : join(root, "package.json"))("playwright"); } catch {}
  }
  throw new Error("找不到 playwright");
}
const args = process.argv.slice(2);
const portArg = args.indexOf("--port");
const port = portArg >= 0 ? Number(args[portArg + 1]) : 9350;

const { chromium } = loadPlaywright();
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const ctx = browser.contexts()[0];
const page = ctx.pages().find(p => (p.url() || "").includes("xiaohuanxiong.com")) || ctx.pages()[0];
const cookies = await ctx.cookies("https://www.xiaohuanxiong.com");
const get = n => (cookies.find(c => c.name === n) || {}).value || "";
const tok = get("xhx_token");
const uid = get("user_id");
const uname = decodeURIComponent(get("user_name") || "");
console.log("uid:", uid, "| siteName:", uname, "| tokenLen:", tok.length, "| tail:", tok.slice(-6));
if (!tok) { console.error("✗ 页面仍未登录（没有 xhx_token）"); process.exit(1); }

const mk = readFileSync(join(dataDir, "master.key"), "utf8").trim();
const db = new DatabaseSync(join(dataDir, "platform.db"), { readOnly: true });
const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
db.close();
const [p, iv, tag, ct] = row.value.split(":");
const dc = createDecipheriv("aes-256-gcm", Buffer.from(mk, "hex"), Buffer.from(iv, "base64url"));
dc.setAuthTag(Buffer.from(tag, "base64url"));
const key = Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
const H = { authorization: "Bearer " + key, "x-api-key": key, "content-type": "application/json" };

const list = await (await fetch("http://127.0.0.1:3065/api/accounts", { headers: H })).json();
const old = list.data.accounts.find(a => a.provider === "raccoon" && String(a.uid) === String(uid));
console.log("匹配旧号:", old ? `${old.name} / ${old.id.slice(0, 36)}` : "无（将新建）");
if (old) {
  const d = await fetch(`http://127.0.0.1:3065/api/accounts/${encodeURIComponent(old.id)}`, { method: "DELETE", headers: H });
  console.log("删旧号:", d.status);
}
const created = await fetch("http://127.0.0.1:3065/api/accounts", {
  method: "POST", headers: H,
  body: JSON.stringify({ provider: "raccoon", name: old?.name || uname || `Raccoon${uid}`, token: tok }),
});
const cj = await created.json().catch(() => ({}));
const acc = cj.account || cj.data?.account || {};
console.log("建新号:", created.status, "| id:", String(acc.id || "").slice(0, 44), "| tail:", acc.tokenTail, "| err:", cj.error || "-");
if (!acc.id) process.exit(1);
await new Promise(r => setTimeout(r, 1500));
const ck = await fetch("http://127.0.0.1:3065/api/accounts/checkin", { method: "POST", headers: H, body: JSON.stringify({ id: acc.id }) });
const cd = (await ck.json()).data;
const one = cd.results?.[0] || {};
console.log("签到:", JSON.stringify(one.claim || one.error || one).slice(0, 220));
await browser.close();
process.exit(0);
