#!/usr/bin/env node
// 账号注册引擎：把各平台的账号自动化导入 Coding Hub 的账号池（Agent2API）。
//
// 两种注册方式，按 provider 自动选择：
//   oauth   —— 网页/设备授权流（引擎 /api/session/login/start）：trae、qoder、qoder-intl、
//              workbuddy 等；工具负责发起、给出授权链接、轮询到落库。
//   token   —— 粘贴上游 API 令牌（引擎 /api/accounts）：modelscope、modelscope-intl、
//              custom-*（自定义提供商）等。
//
// 用法：
//   node scripts/onboard.mjs list
//   node scripts/onboard.mjs oauth <provider> [--timeout 300] [--open]
//   node scripts/onboard.mjs token <provider> --token <tok> [--name <名字>]
//   node scripts/onboard.mjs batch <provider...> [--timeout 600]
//   node scripts/onboard.mjs remove <accountId>
//   node scripts/onboard.mjs meoo [--ak <meoo_ak_>] [--name <账号名>] [--project <项目名>] [--no-open]
//
// 引擎密钥从 platform.db 的 secret:agent2api_api_key 解密获取，只在内存中使用，不打印。
// meoo 子命令额外使用 Meoo 官方 OAuth（公开 client_id + cli.compat scope），
// access_token 只在本进程内存中存在，不落盘、不打印。

import { createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { createServer } from "node:http";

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

/**
 * 用系统默认浏览器打开链接，不引入额外依赖。
 * 依次尝试多种调用方式（explorer / cmd start / powershell），
 * 全部失败时返回 false，由调用方提示用户手动打开。
 */
async function openBrowser(url) {
  const tryOpen = (file, args) =>
    new Promise((resolve) => {
      let child;
      try {
        child = spawn(file, args, { stdio: "ignore", detached: true });
      } catch {
        resolve(false);
        return;
      }
      child.on("error", () => resolve(false));
      child.on("spawn", () => {
        child.unref();
        resolve(true);
      });
      setTimeout(() => resolve(true), 800).unref?.();
    });

  if (process.platform === "win32") {
    if (await tryOpen("explorer.exe", [url])) return true;
    if (await tryOpen("cmd.exe", ["/c", "start", "", url])) return true;
    return tryOpen("powershell.exe", ["-NoProfile", "-Command", `Start-Process '${url}'`]);
  }
  if (process.platform === "darwin") return tryOpen("open", [url]);
  return tryOpen("xdg-open", [url]);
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

// ── 秒悟 Meoo：内置 OAuth + 自动托管 ─────────────────────────────
//
// Meoo 的模型出口（api.meoo.host 的 OpenAI compatible-mode）只认「项目服务 AK」，
// 而项目服务 AK 只能从 `GET /open/v1/cli-compat/projects/{id}/cloud/environment`
// 取，且要求该项目已开通云服务。所以接入一个 Meoo 账号需要四步：
//   ① 登录（阿里云账号，必须本人完成）→ 拿 access_token
//   ② 建一个项目并开通云服务
//   ③ 取项目服务 AK
//   ④ 把 AK 注册进引擎账号池（自定义提供商「秒悟 Meoo」）
// 官方 CLI（@aliyun-meoo/cli）把 ① 做成了浏览器 OAuth（PKCE + loopback），
// 这里复用同一套公开 client_id 与 cli.compat scope 自研一份，省去外部依赖；
// 令牌只在内存里用一次，不落盘（每次添加都是一次全新登录）。

const MEOO_BASE = "https://meoo.com";
const MEOO_OAUTH_CLIENT_ID = "meoo_app_tdWlRbpvAxN1EjmZ8XICxdTh";
const MEOO_OAUTH_SCOPES = ["cli.compat", "project.read"];
const MEOO_PROVIDER_NAME = "秒悟 Meoo";
const MEOO_PROVIDER_BASE_URL = "https://api.meoo.host/meoo-ai/compatible-mode/v1";

const MEOO_TEXT_MODELS = [
  "qwen3.8-flash",
  "qwen3.8-max-0902",
  "qwen3.8-max",
  "qwen3.7-max",
  "qwen3.7-plus",
  "deepseek-v4-pro-0813",
  "deepseek-v4-flash-0731",
  "glm-5.2-fast-preview",
  "glm-5.2",
  "qwen3-vl-plus",
];

// 独占别名：只挂在本提供商上，客户端用它可以显式指定走 Meoo。
const MEOO_MODEL_ALIASES = [
  { alias: "meoo-qwen3.8-flash", target: "qwen3.8-flash", enabled: true },
  { alias: "meoo-qwen3.8-max", target: "qwen3.8-max", enabled: true },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 带超时的 fetch：用可清理的定时器代替 AbortSignal.timeout。
 * AbortSignal.timeout 会留下内部句柄，进程随即退出时在 Windows 上可能触发
 * libuv 断言（!(handle->flags & UV_HANDLE_CLOSING)），所以这里手动管理。
 */
async function fetchWithTimeout(url, init = {}, timeoutMs = 60_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function meooError(body, fallback) {
  return body?.error?.message || body?.message || (typeof body?.error === "string" ? body.error : "") || fallback;
}

async function meooRequest(path, token, init = {}) {
  const res = await fetchWithTimeout(
    `${MEOO_BASE}${path}`,
    {
      ...init,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    },
    60_000,
  );
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 400) };
  }
  return { status: res.status, body };
}

/**
 * 浏览器 OAuth 登录：打开授权页 → 本地回环接收 code → 换 access_token。
 * 授权页本身会跳阿里云 SSO，登录与授权都必须由用户本人完成。
 */
async function meooLogin({ open = true, timeoutMs = 300_000 } = {}) {
  const state = randomBytes(32).toString("base64url");
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

  let resolveCode;
  let rejectCode;
  let settled = false;
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (request.method !== "GET" || url.pathname !== "/oauth/callback") {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not Found");
      return;
    }
    const callbackState = url.searchParams.get("state") || "";
    const sameState =
      callbackState.length === state.length &&
      timingSafeEqual(Buffer.from(callbackState, "utf8"), Buffer.from(state, "utf8"));
    if (!sameState) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end("<meta charset='utf-8'><p>授权校验失败，请回到终端重新发起。</p>");
      return;
    }
    const oauthError = url.searchParams.get("error");
    if (oauthError) {
      const description = url.searchParams.get("error_description") || "用户取消了授权";
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(`<meta charset='utf-8'><p>${description}</p>`);
      if (!settled) {
        settled = true;
        rejectCode(new Error(description));
      }
      return;
    }
    const code = url.searchParams.get("code") || "";
    if (!code) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end("<meta charset='utf-8'><p>未收到授权码，请回到终端重试。</p>");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<meta charset='utf-8'><p>授权成功，请关闭本页并回到终端。</p>");
    if (!settled) {
      settled = true;
      resolveCode(code);
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const redirectUri = `http://127.0.0.1:${server.address().port}/oauth/callback`;
  const authorizeUrl = new URL("/oauth/authorize", MEOO_BASE);
  authorizeUrl.searchParams.set("client_id", MEOO_OAUTH_CLIENT_ID);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", MEOO_OAUTH_SCOPES.join(" "));
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");

  console.log("秒悟 Meoo 授权链接（在浏览器里完成阿里云登录与授权）：");
  console.log(authorizeUrl.toString());
  if (open) {
    const opened = await openBrowser(authorizeUrl.toString());
    if (!opened) {
      console.log("⚠️ 自动打开浏览器失败，请手动复制上面的链接到浏览器打开。");
    }
  }

  // 等待期间每 30s 提示一次剩余时间，避免用户以为卡住了
  const startedAt = Date.now();
  const notify = setInterval(() => {
    const left = Math.max(0, Math.round((timeoutMs - (Date.now() - startedAt)) / 1000));
    console.log(`  等待授权中…（剩余约 ${left}s；完成后会自动继续）`);
  }, 30_000);
  notify.unref?.();

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectCode(new Error("等待授权超时（可在终端用 --no-open 自行打开链接后重试）"));
    }
  }, timeoutMs);
  timer.unref?.();

  try {
    const code = await codePromise;
    const tokenResponse = await fetchWithTimeout(
      `${MEOO_BASE}/oauth/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: MEOO_OAUTH_CLIENT_ID,
          code,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
        }),
      },
      15_000,
    );
    const tokenBody = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || typeof tokenBody.access_token !== "string") {
      throw new Error(meooError(tokenBody, `换取令牌失败（HTTP ${tokenResponse.status}）`));
    }
    return tokenBody;
  } finally {
    clearInterval(notify);
    clearTimeout(timer);
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * 找一个已开通云服务、能直接取到服务 AK 的现有项目。
 * 免费版每账号只有 1 个云实例，账号一旦开通过就不可能再新建——此时复用现有
 * 项目是唯一可行路径。响应结构做防御性解析（官方 CLI 未公开文档）。
 */
/** 列出账号下的 Meoo 项目：优先 cli-compat 接口，失败退回标准接口。 */
async function listMeooProjects(token) {
  try {
    const cli = await meooRequest("/open/v1/cli-compat/projects", token);
    const list = cli.body?.data?.list;
    if (cli.status === 200 && Array.isArray(list)) return list;
  } catch {
    // 落到标准接口
  }
  try {
    const standard = await meooRequest("/open/v1/projects", token);
    if (standard.status === 200 && Array.isArray(standard.body?.projects)) return standard.body.projects;
  } catch {
    // 无视，交由调用方提示
  }
  return [];
}

async function findReusableProject(token, projectName) {
  const projects = await listMeooProjects(token);
  console.log(`  复用探测：账号下项目 ${projects.length} 个`);
  const candidates = [];
  for (const project of projects) {
    const urlId = project?.url_id ?? project?.urlId ?? project?.id;
    if (typeof urlId !== "string" || !urlId) continue;
    try {
      const env = await meooRequest(
        `/open/v1/cli-compat/projects/${encodeURIComponent(urlId)}/cloud/environment`,
        token,
      );
      const data = env.body?.data;
      if (data?.enabled && typeof data.meooProjectApiKey === "string" && data.meooProjectApiKey) {
        console.log(`  复用探测：${urlId} 已开通云服务，可直接取服务 AK`);
        candidates.push({
          urlId,
          serviceAk: data.meooProjectApiKey,
          publicUrl: data.instance?.sbInfo?.publicUrl ?? null,
          name: project?.name ? String(project.name) : "",
        });
      }
    } catch {
      // 单个项目探测失败不影响其他候选
    }
  }
  if (candidates.length === 0) return null;
  return (
    candidates.find((item) => item.name === projectName) ??
    candidates.find((item) => item.urlId === projectName) ??
    candidates[0]
  );
}

/** 复用现成云项目（如有）→ 否则建项目 → 开云服务 → 等云环境就绪 → 返回服务 AK。 */
async function meooProvision(token, projectName) {
  const reused = await findReusableProject(token, projectName);
  if (reused) {
    console.log(`  复用已有 Meoo 项目 ${reused.urlId}（云 ${reused.publicUrl || "-"}）`);
    return reused;
  }

  let project = null;
  for (const name of [projectName, `${projectName}-${randomBytes(3).toString("hex")}`]) {
    const created = await meooRequest("/open/v1/cli-compat/projects", token, {
      method: "POST",
      body: JSON.stringify({ name, type: "create-desktop" }),
    });
    if (created.status === 200 && created.body?.data?.url_id) {
      project = created.body.data;
      break;
    }
    console.log(`  建项目「${name}」失败：${meooError(created.body, `HTTP ${created.status}`)}`);
  }
  if (!project) throw new Error("无法创建 Meoo 项目（账号权限不足或项目数已达上限）");
  const urlId = project.url_id;

  const enable = await meooRequest(
    `/open/v1/cli-compat/projects/${encodeURIComponent(urlId)}/cloud`,
    token,
    { method: "POST", body: JSON.stringify({ description: "Coding Hub 托管" }) },
  );
  if (enable.status !== 200 || enable.body?.success === false) {
    throw new Error(
      `开通云服务失败：${meooError(enable.body, `HTTP ${enable.status}`)}` +
        "（免费版云服务上限为 1 个，请先释放旧实例）",
    );
  }

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await sleep(5000);
    const env = await meooRequest(
      `/open/v1/cli-compat/projects/${encodeURIComponent(urlId)}/cloud/environment`,
      token,
    );
    const data = env.body?.data;
    if (data?.enabled && data?.meooProjectApiKey) {
      return {
        urlId,
        serviceAk: data.meooProjectApiKey,
        publicUrl: data.instance?.sbInfo?.publicUrl ?? null,
      };
    }
  }
  throw new Error("云环境在 90 秒内未就绪，请稍后到 Meoo 面板确认实例状态");
}

/** 确保自定义提供商存在（不存在则创建并写入模型清单与别名），返回 provider 记录。 */
async function ensureMeooProvider(serviceAk) {
  const listed = await engine("/api/custom-providers");
  // 引擎返回 {success:true,data:{providers:[…]}}；只读顶层会永远找不到，
  // 从而每次都建出同名的重复提供商。baseUrl 唯一，优先按它匹配。
  const providers = listed.body?.providers ?? listed.body?.data?.providers ?? [];
  const existing =
    providers.find((item) => item.baseUrl === MEOO_PROVIDER_BASE_URL) ??
    providers.find((item) => item.name === MEOO_PROVIDER_NAME);
  if (existing) return { provider: existing, created: false };

  // 创建提供商会「同时创建该家第一个账号」（引擎的原子语义），所以这条路径
  // 拿到服务 AK 就入池了，调用方不应再追加一次，否则会出现同 Key 的重复账号。
  const created = await engine("/api/custom-providers", {
    method: "POST",
    body: JSON.stringify({
      name: MEOO_PROVIDER_NAME,
      protocol: "chat_completions",
      baseUrl: MEOO_PROVIDER_BASE_URL,
      apiKey: serviceAk,
    }),
  });
  if (created.status !== 200) {
    throw new Error(`创建自定义提供商失败：${meooError(created.body, `HTTP ${created.status}`)}`);
  }
  const provider = created.body?.provider || created.body?.data?.provider || {};
  if (provider.id) {
    await engine("/api/custom-providers/models", {
      method: "POST",
      body: JSON.stringify({
        providerId: provider.id,
        models: MEOO_TEXT_MODELS.map((id) => ({ id })),
        mappings: MEOO_MODEL_ALIASES,
      }),
    });
  }
  return { provider, created: true };
}

async function meooCommand(options) {
  const ak = options.ak?.trim();
  let token = null;

  if (ak) {
    // 复用已有用户 API Key：先验证它确实能列项目，避免拿着废 Key 跑完半天
    const check = await meooRequest("/open/v1/projects", ak);
    if (check.status !== 200) {
      throw new Error(`--ak 校验失败：${meooError(check.body, `HTTP ${check.status}`)}`);
    }
    token = ak;
    console.log("使用传入的 meoo_ak_（跳过浏览器登录）");
  } else {
    const tokens = await meooLogin({
      open: !options["no-open"],
      timeoutMs: Number(options.timeout || 600) * 1000,
    });
    token = tokens.access_token;
    console.log(`登录成功（openid=${tokens.openid || "-"}，scope=${tokens.scope || "-"}）`);
  }

  const projectName = options.project || "coding-hub";
  console.log(`准备 Meoo 项目（${projectName}）…`);
  const provisioned = await meooProvision(token, projectName);
  console.log(`项目就绪：${provisioned.urlId}（云 ${provisioned.publicUrl || "-"}）`);

  const { provider, created } = await ensureMeooProvider(provisioned.serviceAk);
  if (!provider.id) throw new Error("提供商创建成功但未返回 id，请检查引擎日志");

  const accounts = await engine("/api/accounts");
  const all = accounts.body?.accounts || accounts.body?.data?.accounts || [];
  let account = {};

  if (created) {
    // 新建提供商时引擎已用该服务 AK 建好首个账号，直接取回展示即可
    account = all.find((item) => item.provider === provider.id) || {};
    if (options.name && account.id && account.name !== options.name) {
      try {
        await engine(`/api/accounts/${encodeURIComponent(account.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ name: options.name }),
        });
        account = { ...account, name: options.name };
      } catch {
        // 改名失败不影响接入结果
      }
    }
  } else {
    const mine = all.filter((item) => item.provider === provider.id);
    const name = options.name || `${MEOO_PROVIDER_NAME} ${mine.length + 1}`;
    const added = await engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({ provider: provider.id, apiKey: provisioned.serviceAk, name }),
    });
    if (added.status !== 200) {
      throw new Error(
        `账号入池失败：${meooError(added.body, `HTTP ${added.status}`)}` +
          `（Meoo 项目 ${provisioned.urlId} 已创建，可重试本命令复用）`,
      );
    }
    account = added.body?.account || added.body?.data?.account || {};
  }

  console.log(
    `\n✅ 秒悟 Meoo 账号已接入托管：\n` +
      `  账号：${account.name || options.name || MEOO_PROVIDER_NAME}（${account.id || "-"}）\n` +
      `  优先级：${account.priority ?? "-"}｜启用：${account.enabled ?? "-"}\n` +
      `  项目：${provisioned.urlId}\n` +
      `  调用示例：pool/meoo-qwen3.8-flash（别名，固定走 Meoo）`,
  );
  return 0;
}

// ── ModelBest：自定义提供商接入（经本地密钥池代理）─────────────────
//
// ModelBest 的模型（含 OCR 质量评估 MiniCPM-OCR-Jev）都走 OpenAI 兼容
// Chat Completions，但接入时有个必须绕开的坑：
//   Agent2API 引擎对「自定义提供商」出站时**无条件改写 stream=true**，而
//   ModelBest 的 OCR 端点不支持 SSE——它在 stream=true 时返回
//   `Content-Type: text/event-stream` 却带裸 JSON body，引擎按 SSE 解析取不到
//   任何增量，回给客户端的就是空 content + usage=null。
// 因此线上路径是：引擎 → 本地 modelbest-pool 代理（强制 stream=false，再把整包
// 结果改写成标准 delta chunk 帧）→ api.modelbest.cn。
// 密钥放在代理的 pool.json 里轮转（与本机 *-pool 目录同一套约定），引擎侧只持
// 池共享密钥；改 pool.json 热生效，无需重启。
// 与 meoo 不同，这里不需要 OAuth，拿到 key 就能接入。

const MODELBEST_PROVIDER_NAME = "ModelBest";
const MODELBEST_UPSTREAM = "https://api.modelbest.cn/v1";
const MODELBEST_POOL_FILE =
  process.env.MODELBEST_POOL_FILE || join(dataDir, "modelbest-pool", "pool.json");

const MODELBEST_DEFAULT_POOL = {
  upstream: MODELBEST_UPSTREAM,
  listenPort: 8795,
  apiKey: "modelbest-pool-2026",
  models: [
    "MiniCPM-OCR-Jev",
    "MiniCPM-OCR-1.0",
    "MiniCPM-V-4.7-1B",
    "MiniCPM-V-4.7-35B-A3B",
    "MiniCPM5-2B",
    "MiniCPM-o-4.5-Realtime",
    "VoxCPM2",
    "MiniCPM-V-4.5",
    "MiniCPM-V-4.6",
    "MiniCPM5-1B",
  ],
  keys: [],
};

// 独占别名：客户端用它可以显式指定走 ModelBest，且不与其它家同名模型冲突。
const MODELBEST_ALIASES = [
  { alias: "modelbest-ocr-jev", target: "MiniCPM-OCR-Jev", enabled: true },
  { alias: "modelbest-ocr", target: "MiniCPM-OCR-1.0", enabled: true },
];

/** 收集重复出现的 --flag 值（onboard.mjs 的 parseArgs 只保留最后一个）。 */
function collectFlagValues(argv, name) {
  const values = [];
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        values.push(next);
        i += 1;
      }
    } else if (arg.startsWith(prefix)) {
      values.push(arg.slice(prefix.length));
    }
  }
  return values;
}

/** 用一把 key 拉上游模型清单，顺带验证 key 有效。 */
async function fetchModelbestModels(apiKey) {
  const res = await fetchWithTimeout(
    `${MODELBEST_UPSTREAM}/models`,
    { headers: { authorization: `Bearer ${apiKey}` } },
    20_000,
  );
  if (!res.ok) throw new Error(`ModelBest /v1/models 返回 HTTP ${res.status}`);
  const body = await res.json().catch(() => ({}));
  const ids = Array.isArray(body?.data) ? body.data.map((item) => item?.id).filter(Boolean) : [];
  return [...new Set(ids)];
}

function readPoolConfig() {
  try {
    return JSON.parse(readFileSync(MODELBEST_POOL_FILE, "utf8"));
  } catch {
    return null;
  }
}

function writePoolConfig(config) {
  mkdirSync(dirname(MODELBEST_POOL_FILE), { recursive: true });
  writeFileSync(MODELBEST_POOL_FILE, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

/** 把验证通过的 key 并入 pool.json（按 key 值去重），必要时补齐默认配置。 */
function ensurePoolKeys(keys, models) {
  const config = readPoolConfig() ?? { ...MODELBEST_DEFAULT_POOL, keys: [] };
  const known = new Set(
    (config.keys ?? []).map((item) => (typeof item === "string" ? item : item?.key)).filter(Boolean),
  );
  let added = 0;
  for (const key of keys) {
    if (known.has(key)) continue;
    (config.keys ??= []).push({ key, label: `${MODELBEST_PROVIDER_NAME.toLowerCase()}-${known.size + 1}` });
    known.add(key);
    added += 1;
  }
  if (models.length) {
    const merged = new Set([...(config.models ?? []), ...models]);
    config.models = [...merged];
  }
  writePoolConfig(config);
  return { config, added };
}

/** 代理对外的 baseUrl（引擎侧自定义提供商就指这里）。 */
function modelbestProxyBaseUrl(config) {
  return `http://127.0.0.1:${config.listenPort ?? MODELBEST_DEFAULT_POOL.listenPort}/v1`;
}

/** 代理是否活着——它挂了池化密钥与流式归一化就都不存在了。 */
async function modelbestProxyAlive(baseUrl, apiKey) {
  try {
    const res = await fetchWithTimeout(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
    }, 5_000);
    return res.ok;
  } catch {
    return false;
  }
}

/** 确保自定义提供商存在（不存在则创建，并同时建好第一个账号），返回 provider。 */
async function ensureModelbestProvider(baseUrl, apiKey) {
  const listed = await engine("/api/custom-providers");
  const providers = listed.body?.providers ?? listed.body?.data?.providers ?? [];
  // 只按 baseUrl 匹配：同名但指向上游直连的旧提供商不能复用（引擎没有改 baseUrl 的接口）
  const existing = providers.find((item) => item.baseUrl === baseUrl);
  if (existing) return { provider: existing, created: false };

  // 引擎语义：创建自定义提供商会用这把 apiKey 同时建好该家第一个账号。
  const created = await engine("/api/custom-providers", {
    method: "POST",
    body: JSON.stringify({
      name: MODELBEST_PROVIDER_NAME,
      protocol: "chat_completions",
      baseUrl,
      apiKey,
    }),
  });
  if (created.status !== 200) {
    throw new Error(`创建自定义提供商失败：${created.body?.error || `HTTP ${created.status}`}`);
  }
  const provider = created.body?.provider || created.body?.data?.provider || {};
  if (!provider.id) throw new Error("提供商创建成功但未返回 id，请检查引擎日志");
  return { provider, created: true };
}

async function modelbestCommand(options, argv) {
  const keys = collectFlagValues(argv, "key").map((value) => value.trim()).filter(Boolean);
  if (keys.length === 0) throw new Error("缺少 --key <sk-live-…>（可重复传入多把）");

  // 先逐把向上游验证，避免把废 key 写进池子
  const validated = [];
  for (const key of keys) {
    let ids;
    try {
      ids = await fetchModelbestModels(key);
    } catch (error) {
      throw new Error(`key ${mask(key)} 校验失败：${error.message}`);
    }
    if (ids.length === 0) throw new Error(`key ${mask(key)} 未返回任何模型`);
    validated.push({ key, ids });
    console.log(`key ${mask(key)} 校验通过（${ids.length} 个模型）`);
  }

  const allIds = [...new Set(validated.flatMap((item) => item.ids))];

  // 密钥落进本地池代理配置（热重载，代理无需重启）
  const { config, added } = ensurePoolKeys(
    validated.map((item) => item.key),
    allIds,
  );
  console.log(
    `池配置：${MODELBEST_POOL_FILE}（新增 ${added} 把，共 ${config.keys.length} 把）`,
  );

  const baseUrl = modelbestProxyBaseUrl(config);
  const { provider, created } = await ensureModelbestProvider(baseUrl, config.apiKey);
  const providerId = String(provider.id);

  // 整表保存模型清单 + 别名（幂等覆盖，重复执行不会留垃圾）
  const mappings = MODELBEST_ALIASES.filter((item) => allIds.includes(item.target));
  const saved = await engine("/api/custom-providers/models", {
    method: "POST",
    body: JSON.stringify({
      providerId,
      models: allIds.map((id) => ({ id, enabled: true })),
      mappings,
    }),
  });
  if (saved.status !== 200) {
    throw new Error(`写入模型清单失败：${saved.body?.error || `HTTP ${saved.status}`}`);
  }
  console.log(`已登记 ${allIds.length} 个模型，别名 ${mappings.map((item) => item.alias).join(", ") || "(无)"}`);

  // 账号只在完全没有的情况下补建一次（创建提供商时引擎已顺带建好首个账号）
  const accounts = await engine("/api/accounts");
  const all = accounts.body?.accounts || accounts.body?.data?.accounts || [];
  const mine = all.filter((item) => item.provider === providerId);
  if (mine.length === 0) {
    const name = options.name || `${MODELBEST_PROVIDER_NAME} 1`;
    const addedAccount = await engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({ provider: providerId, apiKey: config.apiKey, name }),
    });
    if (addedAccount.status !== 200) {
      throw new Error(`账号入池失败：${addedAccount.body?.error || `HTTP ${addedAccount.status}`}`);
    }
    mine.push(addedAccount.body?.account || { name });
  }

  const alive = await modelbestProxyAlive(baseUrl, config.apiKey);
  if (!alive) {
    console.log(`⚠️ 池代理未响应：请先启动 node "${MODELBEST_POOL_FILE.replace(/pool\.json$/, "proxy.mjs")}"`);
  }

  console.log(
    `\n✅ ModelBest 已接入托管：\n` +
      `  提供商：${MODELBEST_PROVIDER_NAME}（${providerId}）\n` +
      `  账号数：${mine.length}｜上游密钥：${config.keys.length} 把（代理轮转）\n` +
      `  模型数：${allIds.length}｜代理：${baseUrl}（${alive ? "在线" : "离线"}）\n` +
      `  调用示例：pool/modelbest-ocr-jev（别名，固定走 ModelBest）`,
  );
  return 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const { command, positional, options } = parseArgs(argv);
  if (!command || command === "help" || options.help) {
    console.log(`用法：
  node scripts/onboard.mjs list
  node scripts/onboard.mjs oauth <provider> [--timeout 300] [--open]
  node scripts/onboard.mjs token <provider> --token <tok> [--name <名字>]
  node scripts/onboard.mjs batch <provider...> [--timeout 600]
  node scripts/onboard.mjs remove <accountId>
  node scripts/onboard.mjs meoo [--ak <meoo_ak_>] [--name <账号名>] [--project <项目名>] [--timeout 600] [--no-open]
  node scripts/onboard.mjs modelbest --key <sk-live-…> [--key <sk-live-…> …] [--name <账号名>]`);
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
    case "meoo":
      return meooCommand(options);
    case "modelbest":
      return modelbestCommand(options, argv);
    default:
      console.log(`未知命令：${command}`);
      return 1;
  }
}

// 用 exitCode 而不是 process.exit()：Windows 上 fetch 之后立刻 exit 会让
// undici 的连接池撞上 libuv 断言（!(handle->flags & UV_HANDLE_CLOSING)）。
main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
