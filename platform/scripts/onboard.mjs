#!/usr/bin/env node
// 账号注册引擎：把各平台的账号自动化导入 Coding Hub 的账号池（Agent2API）。
//
// 两种注册方式，按 provider 自动选择：
//   oauth   —— 网页/设备授权流（引擎 /api/session/login/start）：trae、qoder、qoder-intl、
//              workbuddy 等；工具负责发起、给出授权链接、轮询到落库。
//   token   —— 粘贴上游 API 令牌（引擎 /api/accounts）：modelscope、modelscope-intl、
//              custom-*（龙猫）等。
//
// 用法：
//   node scripts/onboard.mjs list
//   node scripts/onboard.mjs oauth <provider> [--timeout 300] [--open]
//   node scripts/onboard.mjs token <provider> --token <tok> [--name <名字>]
//   node scripts/onboard.mjs batch <provider...> [--timeout 600]
//   node scripts/onboard.mjs remove <accountId>
//
// 引擎密钥从 platform.db 的 secret:agent2api_api_key 解密获取，只在内存中使用，不打印。

import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";

const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const dataDir = join(dirname(fileURLToPath(import.meta.url)), "..", "data");

// 走网页/设备授权流的 provider（引擎未实现登录的会直接报「该提供商没有实现登录」）
const OAUTH_PROVIDERS = [
  "workbuddy",
  "workbuddy-intl",
  "raccoon",
  "autoclaw",
  "autoclaw-intl",
  "qoder",
  "qoder-intl",
  "trae",
  "qwenwork",
  "qwenwork-intl",
  "loomy",
  "kuku",
  "officeace",
  "codearts",
  "atomcode",
  "lobsterai",
  "zcode",
  "zcode-intl",
  "astudio",
  "doubaowork",
];

// 粘贴令牌的 provider
const TOKEN_PROVIDERS = ["modelscope", "modelscope-intl"];

function decryptEngineKey() {
  const masterKey = readFileSync(join(dataDir, "master.key"), "utf8").trim();
  const db = new DatabaseSync(join(dataDir, "platform.db"), { readOnly: true });
  const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
  db.close();
  if (!row) throw new Error("platform.db 里没有 secret:agent2api_api_key");
  const [prefix, iv, tag, ct] = row.value.split(":");
  if (prefix !== "v1") throw new Error("未知的密钥信封格式");
  const dc = createDecipheriv("aes-256-gcm", Buffer.from(masterKey, "hex"), Buffer.from(iv, "base64url"));
  dc.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
}

const apiKey = decryptEngineKey();
const headers = { authorization: `Bearer ${apiKey}`, "x-api-key": apiKey, "content-type": "application/json" };

async function engine(path, init) {
  const res = await fetch(`${ENGINE_BASE}${path}`, { ...init, headers });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 400) };
  }
  return { status: res.status, body };
}

function mask(value) {
  return typeof value === "string" && value.length > 8 ? `${value.slice(0, 6)}***` : "***";
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) {
        options[key] = true;
      } else {
        options[key] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command, positional, options };
}

async function listProviders() {
  const { body } = await engine("/api/accounts");
  const accounts = body.accounts || body.data?.accounts || [];
  const counts = new Map();
  for (const account of accounts) counts.set(account.provider, (counts.get(account.provider) || 0) + 1);

  const rows = [];
  for (const provider of new Set([...OAUTH_PROVIDERS, ...TOKEN_PROVIDERS])) {
    const method = OAUTH_PROVIDERS.includes(provider) ? "oauth" : "token";
    rows.push({ provider, method, accounts: counts.get(provider) || 0 });
  }
  for (const provider of counts.keys()) {
    if (!rows.some((row) => row.provider === provider)) {
      rows.push({ provider, method: provider.startsWith("custom-") ? "token" : "unknown", accounts: counts.get(provider) });
    }
  }
  rows.sort((a, b) => a.provider.localeCompare(b.provider));
  console.log("provider".padEnd(22), "方式".padEnd(8), "账号数");
  for (const row of rows) console.log(row.provider.padEnd(22), row.method.padEnd(8), row.accounts);
}

async function startOAuth(provider) {
  const { status, body } = await engine("/api/session/login/start", {
    method: "POST",
    body: JSON.stringify({ provider }),
  });
  const data = body.data || {};
  if (status !== 200 || body.success === false) {
    throw new Error(body.error || `发起登录失败（HTTP ${status}）`);
  }
  return {
    state: data.state,
    url: data.authUrl || data.url,
    instructions: data.instructions,
    manualCallback: data.manualCallback,
    pollIntervalMs: data.pollIntervalMs || 2000,
  };
}

async function waitOAuth(state, timeoutMs, intervalMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { status, body } = await engine(`/api/session/login/wait?state=${encodeURIComponent(state)}`);
    const data = body.data || {};
    if (status === 404) return { done: true, expired: true, data };
    if (data.pending === false) return { done: true, expired: false, data };
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return { done: false, expired: false, data: null };
}

function openBrowser(url) {
  // Windows：用系统默认浏览器打开，不引入额外依赖
  spawn("cmd.exe", ["/c", "start", "", url], { stdio: "ignore", detached: true }).unref();
}

async function oauthCommand(provider, options) {
  const timeoutMs = Number(options.timeout || 300) * 1000;
  const flow = await startOAuth(provider);
  console.log(`[${provider}] 授权链接（${Math.round(timeoutMs / 1000)}s 内有效，完成授权后自动落库）：`);
  console.log(flow.url);
  if (flow.instructions) console.log(`说明：${flow.instructions}`);
  if (options.open) openBrowser(flow.url);

  const result = await waitOAuth(flow.state, timeoutMs, flow.pollIntervalMs);
  if (!result.done) {
    console.log(`[${provider}] 超时未收到授权回调（state=${flow.state}）`);
    return 1;
  }
  if (result.expired) {
    console.log(`[${provider}] 登录任务已过期，请重新发起`);
    return 1;
  }
  const session = result.data.session || {};
  if (session.accountUid) {
    console.log(`[${provider}] 注册成功：${session.accountUid}（nickname=${session.nickname || "-"}）`);
    return 0;
  }
  console.log(`[${provider}] 未完成：${result.data.error || "未知原因"}`);
  return 1;
}

async function batchCommand(providers, options) {
  const timeoutMs = Number(options.timeout || 600) * 1000;
  const flows = [];
  for (const provider of providers) {
    try {
      const flow = await startOAuth(provider);
      flows.push({ provider, ...flow });
      console.log(`[${provider}] ${flow.url}`);
      if (options.open) openBrowser(flow.url);
    } catch (error) {
      console.log(`[${provider}] 发起失败：${error.message}`);
    }
  }
  if (flows.length === 0) return 1;

  const deadline = Date.now() + timeoutMs;
  const pending = new Map(flows.map((flow) => [flow.state, flow]));
  while (pending.size > 0 && Date.now() < deadline) {
    for (const [state, flow] of [...pending]) {
      const { body } = await engine(`/api/session/login/wait?state=${encodeURIComponent(state)}`);
      const data = body.data || {};
      if (data.pending === false) {
        pending.delete(state);
        const session = data.session || {};
        if (session.accountUid) console.log(`[${flow.provider}] 注册成功：${session.accountUid}`);
        else console.log(`[${flow.provider}] 未完成：${data.error || "未知原因"}`);
      }
    }
    if (pending.size > 0) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  for (const flow of pending.values()) console.log(`[${flow.provider}] 超时未完成（state=${flow.state}）`);
  return pending.size === 0 ? 0 : 1;
}

async function tokenCommand(provider, options) {
  const token = options.token;
  if (!token) throw new Error("缺少 --token");
  const body = { provider };
  // 各家的凭证字段名不同：自定义提供商用 apiKey，魔搭用 token
  body[provider.startsWith("custom-") ? "apiKey" : "token"] = token;
  if (options.name) body.name = options.name;
  const res = await engine("/api/accounts", { method: "POST", body: JSON.stringify(body) });
  const account = res.body?.account || res.body?.data?.account || res.body?.data || {};
  if (res.status !== 200 || res.body?.success === false) {
    console.log(`[${provider}] 注册失败：${res.body?.error || `HTTP ${res.status}`}`);
    return 1;
  }
  console.log(
    `[${provider}] 注册成功：${account.id || "(无 id)"} name=${account.name || account.displayName || "-"} hasCredentials=${account.hasCredentials} created=${res.body?.created}`,
  );
  return 0;
}

async function removeCommand(accountId) {
  const res = await engine(`/api/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" });
  if (res.status !== 200) {
    console.log(`删除失败：HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
    return 1;
  }
  console.log(`已删除账号 ${accountId}`);
  return 0;
}

async function main() {
  const { command, positional, options } = parseArgs(process.argv.slice(2));
  if (!command || command === "help" || options.help) {
    console.log(`用法：
  node scripts/onboard.mjs list
  node scripts/onboard.mjs oauth <provider> [--timeout 300] [--open]
  node scripts/onboard.mjs token <provider> --token <tok> [--name <名字>]
  node scripts/onboard.mjs batch <provider...> [--timeout 600]
  node scripts/onboard.mjs remove <accountId>`);
    return command ? 0 : 1;
  }
  switch (command) {
    case "list":
      await listProviders();
      return 0;
    case "oauth":
      return oauthCommand(positional[0], options);
    case "batch":
      return batchCommand(positional, options);
    case "token":
      return tokenCommand(positional[0], options);
    case "remove":
      return removeCommand(positional[0]);
    default:
      console.log(`未知命令：${command}`);
      return 1;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exit(1);
  });
