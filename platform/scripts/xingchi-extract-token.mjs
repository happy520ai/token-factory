#!/usr/bin/env node
// 从 Chrome 的 localStorage 里取出星驰 API 公益站的登录态。
//
// 为什么需要它：星驰登录强制 Cloudflare Turnstile，脚本无法自动登录；
// 但用户在真实浏览器里登录一次后，auth_token / refresh_token 会落在
// Chrome 的 Local Storage 里。这里直接读 LevelDB 把它们取出来，
// 交给 `xingchi-checkin.mjs` 做每日签到。
//
// 用法：
//   node scripts/xingchi-extract-token.mjs           # 只打印当前登录账号
//   node scripts/xingchi-extract-token.mjs --add     # 新账号并入签到配置（已存在则跳过）
//   node scripts/xingchi-extract-token.mjs --add --update  # 强制用 Chrome 里的 token 覆盖既有账号
//
// Chrome 必须处于关闭或刚登录过的状态（LevelDB 在 Chrome 运行时也能读，
// 但最稳妥是登录后立即执行）。

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { dirname } from "node:path";

const ORIGIN = "_https://api.xingchiapi.com";
const SITE = "https://api.xingchiapi.com";
const DEFAULT_CONFIG =
  process.env.XINGCHI_ACCOUNTS || "D:/密钥/xingchi-pool/accounts.json";
const ADD = process.argv.includes("--add");
const UPDATE = process.argv.includes("--update");

function levelDbDir() {
  const base = process.env.LOCALAPPDATA || `${process.env.USERPROFILE || ""}/AppData/Local`;
  return `${base}/Google/Chrome/User Data/Default/Local Storage/leveldb`;
}

function readVarint(buffer, start) {
  let shift = 0;
  let value = 0;
  let i = start;
  while (i < buffer.length) {
    const byte = buffer[i];
    i += 1;
    value |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
    shift += 7;
  }
  return { value, next: i };
}

/** 在 LevelDB 缓冲里找 `<origin>\x00\x01<key>`，取紧随其后的值。 */
function extractValue(buffer, key) {
  const needle = Buffer.from(`${ORIGIN}\x00\x01${key}`, "utf8");
  let index = buffer.indexOf(needle);
  while (index !== -1) {
    const after = index + needle.length;
    const { value: length, next } = readVarint(buffer, after);
    const raw = buffer.subarray(next, next + length);
    if (raw.length === length && (raw[0] === 0x01 || raw[0] === 0x00)) {
      const body = raw.subarray(1);
      const text = raw[0] === 0x00 ? body.toString("utf16le") : body.toString("latin1");
      if (text.length > 10) return text;
    }
    index = buffer.indexOf(needle, index + 1);
  }
  return null;
}

function extractTokens() {
  const dir = levelDbDir();
  if (!existsSync(dir)) throw new Error(`找不到 Chrome Local Storage 目录：${dir}`);
  // .log 是当前写入层，优先；.ldb 是压实后的历史层
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".log") || name.endsWith(".ldb"))
    .sort((a, b) => (a.endsWith(".log") ? -1 : b.endsWith(".log") ? 1 : a.localeCompare(b)));
  const tokens = {};
  for (const file of files) {
    const buffer = readFileSync(`${dir}/${file}`);
    for (const key of ["auth_token", "refresh_token"]) {
      if (!tokens[key]) tokens[key] = extractValue(buffer, key);
    }
    if (tokens.auth_token && tokens.refresh_token) break;
  }
  return tokens;
}

async function fetchEmail(accessToken) {
  try {
    const response = await fetch(`${SITE}/api/v1/auth/me`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const body = await response.json();
    return body?.data?.email || "";
  } catch {
    return "";
  }
}

function mask(value) {
  const text = String(value ?? "");
  return text.length > 12 ? `${text.slice(0, 8)}***${text.slice(-4)}` : "***";
}

function readConfig() {
  if (!existsSync(DEFAULT_CONFIG)) return { site: SITE, accounts: [] };
  try {
    return JSON.parse(readFileSync(DEFAULT_CONFIG, "utf8"));
  } catch {
    return { site: SITE, accounts: [] };
  }
}

function writeConfig(config) {
  mkdirSync(dirname(DEFAULT_CONFIG), { recursive: true });
  writeFileSync(DEFAULT_CONFIG, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

async function main() {
  const tokens = extractTokens();
  if (!tokens.auth_token || !tokens.refresh_token) {
    console.error("没在 Chrome Local Storage 里找到星驰的登录态。");
    console.error("请先在 Chrome 里登录 https://api.xingchiapi.com/ ，再运行本脚本。");
    return 1;
  }
  const email = await fetchEmail(tokens.auth_token);
  console.log(`当前登录账号：${email || "(未取到邮箱)"}`);
  console.log(`auth_token      ${mask(tokens.auth_token)}（${tokens.auth_token.length} 字符）`);
  console.log(`refresh_token   ${mask(tokens.refresh_token)}（${tokens.refresh_token.length} 字符）`);

  if (ADD) {
    if (!email) {
      console.error("取不到账号邮箱（auth_token 可能已失效），无法入库。");
      return 1;
    }
    const config = readConfig();
    config.site = config.site || SITE;
    const accounts = (config.accounts ||= []);
    const existing = accounts.find((item) => item.name === email);
    if (existing && !UPDATE) {
      console.log(`账号 ${email} 已在配置里，默认不覆盖（需要覆盖请加 --update）`);
    } else {
      if (existing) existing.refresh_token = tokens.refresh_token;
      else accounts.push({ name: email, refresh_token: tokens.refresh_token });
      writeConfig(config);
      console.log(`已写入 ${DEFAULT_CONFIG}（共 ${accounts.length} 个账号）`);
    }
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
