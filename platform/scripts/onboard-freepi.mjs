// free-pi（freepi.ai）接入：自定义提供商 + JWT 账号 + 独占别名
//
// 用法：
//   node scripts/onboard-freepi.mjs --token <JWT>
//   node scripts/onboard-freepi.mjs --file tokens.txt        # 每行一个 JWT
//   node scripts/onboard-freepi.mjs --sync                   # 只同步目录/别名，不建账号
//   node scripts/onboard-freepi.mjs --session <uuid>         # 覆盖 x-session-id（默认固定一个）
// 幂等：按 sha256 前 16 位台账 data/freepi-tokens.json 去重，只追加账号、不重建 provider。
//
// 站点特点（2026-12-07 逆向 + 实测）：
//   - 推理 https://api.freepi.ai/v1/chat/completions（OpenAI 兼容，Bearer <JWT>）
//   - 必须带 x-session-id（会话绑定）与 x-client-version；x-ad-context:none 是官方免广告上下文开关
//   - 目录 https://api.freepi.ai/client-version（免鉴权，models[] 带 access 字段）
//   - 账号信息 https://api.freepi.ai/me（remaining_usd_today / cap_usd_today / credits）
//   - access=free_unlimited 才是不扣每日额度的白嫖模型；premium_only 需要 premium credits
//   - 登录是服务端 JWT：浏览器授权（/auth/connect/start + poll）或 GitHub device code

import { createDecipheriv, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const UPSTREAM = "https://api.freepi.ai/v1";
const CATALOG_URL = "https://api.freepi.ai/client-version";
const ME_URL = "https://api.freepi.ai/me";
const CLI_VERSION = process.env.FREEPI_CLI_VERSION || "0.6.30";
const PROVIDER_NAME = "freepi";
const LEDGER_FILE = process.env.FREEPI_LEDGER_FILE || join(dataDir, "freepi-tokens.json");
const PRIMARY_MODEL = "deepseek-v4.1-flash";
const DEFAULT_SESSION_ID = "9f2c7b1e-4a63-4f0d-9c81-3d5a2e7b6f10";

// 网关侧只登记免费无上限模型（2026-12-07 目录口径：particle / deepseek-v4.1-flash / glm-5.3-flash）。
// free（非 unlimited）会按倍率扣每日额度，premium_only 要 premium credits，默认都不入池。
const MODEL_WHITELIST_FILE = process.env.FREEPI_MODEL_WHITELIST || join(dataDir, "freepi-model-whitelist.json");
const DEFAULT_WHITELIST = ["particle", "deepseek-v4.1-flash", "glm-5.3-flash"];
function readWhitelist() {
  try {
    const parsed = JSON.parse(readFileSync(MODEL_WHITELIST_FILE, "utf8"));
    if (Array.isArray(parsed?.models) && parsed.models.length > 0) return parsed.models;
  } catch { /* 文件不存在则用默认清单并落盘 */ }
  writeFileSync(MODEL_WHITELIST_FILE, `${JSON.stringify({ models: DEFAULT_WHITELIST }, null, 2)}\n`, "utf8");
  return DEFAULT_WHITELIST;
}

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

const engineKey = decryptEngineKey();
const engineHeaders = {
  authorization: `Bearer ${engineKey}`,
  "x-api-key": engineKey,
  "content-type": "application/json",
};

async function engine(path, init) {
  const res = await fetch(`${ENGINE_BASE}${path}`, { ...init, headers: engineHeaders });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  return { status: res.status, body };
}

function mask(value) {
  return typeof value === "string" && value.length > 12
    ? `${value.slice(0, 6)}***${value.slice(-4)}` : "***";
}

function fingerprint(key) {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** 解 JWT payload（不验签，只取 sub/exp 做台账去重与过期提示）。 */
function decodeJwt(token) {
  try {
    const part = String(token).split(".")[1];
    if (!part) return null;
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const claims = JSON.parse(json);
    return typeof claims === "object" && claims ? claims : null;
  } catch { return null; }
}

function readLedger() {
  try {
    const parsed = JSON.parse(readFileSync(LEDGER_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch { return {}; }
}

function writeLedger(ledger) {
  mkdirSync(dirname(LEDGER_FILE), { recursive: true });
  writeFileSync(LEDGER_FILE, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

function collectFlagValues(argv, name) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { values.push(next); i += 1; }
    } else if (arg.startsWith(`--${name}=`)) {
      values.push(arg.slice(name.length + 3));
    }
  }
  return values;
}

async function fetchWithTimeout(url, init = {}, timeoutMs = 60_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

/** 拉目录：返回 [{id, name, access, free, section}]。 */
async function fetchCatalog() {
  const res = await fetchWithTimeout(CATALOG_URL, { headers: { "x-client-version": CLI_VERSION } }, 30_000);
  if (!res.ok) throw new Error(`目录 HTTP ${res.status}`);
  const body = await res.json();
  const models = Array.isArray(body?.models) ? body.models : [];
  if (models.length === 0) throw new Error("目录为空");
  return models.map((m) => ({
    id: m.id,
    name: m.name || m.id,
    access: m.access || (m.free ? "free" : "premium_only"),
    section: m.section || "",
  }));
}

/** 验 JWT：/me 必须 200 且非访客。 */
async function probeAccount(token) {
  const res = await fetchWithTimeout(ME_URL, {
    headers: { authorization: `Bearer ${token}`, "x-client-version": CLI_VERSION },
  }, 30_000);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 200) }; }
  if (!res.ok) throw new Error(`/me HTTP ${res.status}: ${text.slice(0, 160)}`);
  if (body?.guest) throw new Error("/me 返回 guest 账号，不能用");
  return body;
}

/** 实调一次推理，确认 JWT 真的能出话（不是只能看 /me）。 */
async function probeModel(token, model, sessionId) {
  const res = await fetchWithTimeout(`${UPSTREAM}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-client-version": CLI_VERSION,
      "x-session-id": sessionId,
      "x-ad-context": "none",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: "You are a probe." },
        { role: "user", content: "Reply with exactly: OK" },
      ],
      max_tokens: 64,
      stream: false,
    }),
  }, 90_000);
  const text = await res.text();
  if (!res.ok) throw new Error(`实调 HTTP ${res.status}: ${text.slice(0, 200)}`);
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`实调非 JSON: ${text.slice(0, 200)}`); }
  const content = body?.choices?.[0]?.message?.content || "";
  if (!content) throw new Error(`实调 200 空正文: ${text.slice(0, 200)}`);
  return { content, model: body?.model || model };
}

/** 独占别名：freepi-<短名>，避开裸名冲突。 */
function aliasFor(id) {
  const short = id.split("/").pop().replace(/[:]/g, "-");
  return `${PROVIDER_NAME}-${short}`;
}

const providerHeaders = (sessionId) => ({
  "x-client-version": CLI_VERSION,
  "x-session-id": sessionId,
  "x-ad-context": "none",
});

async function listProviders() {
  const listed = await engine("/api/custom-providers");
  return listed.body?.providers ?? listed.body?.data?.providers ?? [];
}

// 引擎读侧不回显 headers（GET 恒返回 {}），落库与否只能查持久层。
// 与 freepi-hosting.test.mjs 同一口径：直读 agent2api.db 的 kv.customProviders。
function providerHeadersFromDb(providerId) {
  try {
    const db = new DatabaseSync(join(dataDir, "engines", "agent2api", "agent2api.db"), { readOnly: true });
    const row = db.prepare("select value from kv where key = 'customProviders'").get();
    db.close();
    const found = (JSON.parse(row?.value ?? "[]") ?? []).find((p) => String(p.id) === String(providerId));
    return found?.headers ?? {};
  } catch { return null; }
}

async function ensureProvider(firstToken, sessionId) {
  const existing = (await listProviders()).find((item) => item.baseUrl === UPSTREAM);
  if (existing) {
    // 已有 provider：补齐/校正 headers（patch 语义，只传 headers）
    const upd = await engine("/api/custom-providers/update", {
      method: "POST",
      body: JSON.stringify({ id: existing.id, headers: providerHeaders(sessionId) }),
    });
    if (upd.status !== 200) {
      throw new Error(`更新 headers 失败：${upd.body?.error || `HTTP ${upd.status}`}`);
    }
    const provider = upd.body?.provider || upd.body?.data?.provider || existing;
    return { provider, created: false };
  }
  const created = await engine("/api/custom-providers", {
    method: "POST",
    body: JSON.stringify({
      name: PROVIDER_NAME,
      protocol: "chat_completions",
      baseUrl: UPSTREAM,
      apiKey: firstToken,
      headers: providerHeaders(sessionId),
    }),
  });
  if (created.status !== 200) {
    throw new Error(`创建自定义提供商失败：${created.body?.error || `HTTP ${created.status}`}`);
  }
  const provider = created.body?.provider || created.body?.data?.provider || {};
  const firstAccountId = created.body?.account?.id ?? created.body?.data?.account?.id ?? null;
  if (!provider.id) {
    const fallback = (await listProviders()).find((item) => item.baseUrl === UPSTREAM);
    if (!fallback) throw new Error("提供商创建成功但未返回 id");
    return { provider: fallback, created: true, firstAccountId };
  }
  return { provider, created: true, firstAccountId };
}

async function dropCredentialLessAccounts(providerId) {
  const res = await engine("/api/accounts");
  const accounts = res.body?.accounts ?? res.body?.data?.accounts ?? [];
  const junk = accounts.filter(
    (item) => String(item.provider) === providerId && item.hasCredentials !== true && item.hasApiKey !== true,
  );
  for (const item of junk) {
    const del = await engine(`/api/accounts/${encodeURIComponent(item.id)}`, { method: "DELETE" });
    console.log(del.status === 200
      ? `已清理无凭证账号 ${item.name || item.id}` : `清理 ${item.name || item.id} 失败：HTTP ${del.status}`);
  }
  return junk.length;
}

async function main() {
  const argv = process.argv.slice(2);
  const sessionId = collectFlagValues(argv, "session")[0] || DEFAULT_SESSION_ID;
  const tokens = collectFlagValues(argv, "token").map((v) => v.trim()).filter(Boolean);
  for (const file of collectFlagValues(argv, "file")) {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const value = line.trim();
      if (value && !value.startsWith("#")) tokens.push(value);
    }
  }
  const syncOnly = argv.includes("--sync");
  if (tokens.length === 0 && !syncOnly) {
    console.log("用法：node scripts/onboard-freepi.mjs --token <JWT> [--file tokens.txt] [--session <uuid>] [--sync]");
    return 1;
  }

  // ① 台账去重，只验新 token（fp 去重 + user_id 去重：同一账号重复登录会换 JWT 但 sub 不变）
  const ledger = readLedger();
  const knownUserIds = new Map();
  for (const [fp, entry] of Object.entries(ledger)) {
    if (entry?.userId) knownUserIds.set(entry.userId, fp);
  }
  const fresh = [];
  for (const token of tokens) {
    const fp = fingerprint(token);
    if (ledger[fp]) { console.log(`token ${mask(token)} 已在池中（台账 ${ledger[fp].at}），跳过`); continue; }
    const claims = decodeJwt(token);
    const userId = claims?.sub;
    if (userId && knownUserIds.has(userId)) {
      console.log(`token ${mask(token)} 属于已入池账号 ${userId.slice(0, 8)}…（台账 ${knownUserIds.get(userId)}），跳过`);
      continue;
    }
    if (claims?.exp && claims.exp * 1000 < Date.now()) {
      console.error(`token ${mask(token)} 已过期（exp ${new Date(claims.exp * 1000).toISOString()}），跳过`);
      continue;
    }
    fresh.push({ token, fp, userId });
  }
  const noNewTokens = fresh.length === 0;
  if (noNewTokens && !syncOnly) { console.log("没有需要入库的新 token（如需仅同步目录加 --sync）。"); return 0; }

  // ② 拉目录 + 白名单收敛
  const catalog = await fetchCatalog();
  const whitelist = readWhitelist();
  const whitelistSet = new Set(whitelist);
  const selected = catalog.filter((m) => whitelistSet.has(m.id));
  const missing = whitelist.filter((id) => !catalog.some((m) => m.id === id));
  if (missing.length) console.log(`⚠️ 白名单中这些模型不在站点目录，已跳过：${missing.join(", ")}`);
  if (selected.length === 0) throw new Error("白名单没有任何模型命中站点目录，未改动");
  console.log(`网关白名单：${selected.length} 款（${selected.map((m) => m.id).join(", ")}）`);

  // ③ 验 token：/me + 实调
  const validated = [];
  for (const item of fresh) {
    let me;
    try { me = await probeAccount(item.token); }
    catch (error) { console.error(`token ${mask(item.token)} /me 校验失败：${error.message}`); continue; }
    let reply;
    try { reply = await probeModel(item.token, PRIMARY_MODEL, sessionId); }
    catch (error) { console.error(`token ${mask(item.token)} 实调失败：${error.message}`); continue; }
    validated.push({ ...item, me, reply });
    console.log(
      `token ${mask(item.token)} 校验通过（${me.handle || me.user_id}，今日剩余 $${me.remaining_usd_today ?? "?"}`
      + ` / 上限 $${me.cap_usd_today ?? "?"}，实调 "${String(reply.content).slice(0, 16)}" via ${reply.model}）`,
    );
  }
  if (tokens.length > 0 && validated.length === 0 && !syncOnly) throw new Error("没有一把 token 通过验证，未做任何改动");

  // ④ 模型清单 + 独占别名（整表幂等覆盖）
  const models = selected.map((m) => ({ id: m.id, enabled: true }));
  const mappings = selected.map((m) => ({ alias: aliasFor(m.id), target: m.id, enabled: true }));
  const seen = new Set();
  for (const m of mappings) {
    if (seen.has(m.alias)) throw new Error(`别名冲突：${m.alias}（请调整 aliasFor 规则）`);
    seen.add(m.alias);
  }

  const firstToken = validated[0]?.token || tokens[0];
  const { provider, created, firstAccountId } = await ensureProvider(firstToken, sessionId);
  const providerId = String(provider.id);
  // 固定头是上游 CLI 契约（会话绑定 + 客户端版本），必须核到持久层
  const persisted = providerHeadersFromDb(providerId) ?? {};
  const missingHeaders = Object.keys(providerHeaders(sessionId)).filter((h) => persisted[h] !== providerHeaders(sessionId)[h]);
  if (missingHeaders.length) {
    throw new Error(`固定头未落库（缺/不符：${missingHeaders.join(", ")}）；provider ${providerId} 已建但请先修 headers 再继续`);
  }
  console.log(`提供商：${PROVIDER_NAME}（${providerId}）${created ? "已新建" : "已存在"}，headers(落库)=${JSON.stringify(persisted)}`);
  await dropCredentialLessAccounts(providerId);

  const saved = await engine("/api/custom-providers/models", {
    method: "POST",
    body: JSON.stringify({ providerId, models, mappings }),
  });
  if (saved.status !== 200) {
    throw new Error(`写入模型清单失败：${saved.body?.error || `HTTP ${saved.status}`}`);
  }
  console.log(`已登记 ${models.length} 个模型 + ${mappings.length} 个 freepi- 别名`);

  // ⑤ token 入池为账号（provider 新建时首把已随号落库，别重复建）
  const existingAccounts = await engine("/api/accounts");
  const allAccounts = existingAccounts.body?.accounts ?? existingAccounts.body?.data?.accounts ?? [];
  const mine = allAccounts.filter((item) => String(item.provider) === providerId);
  let added = 0;
  for (const item of validated) {
    if (created && item === validated[0]) {
      ledger[item.fp] = {
        at: new Date().toISOString(),
        userId: item.userId ?? item.me?.user_id ?? null,
        handle: item.me?.handle ?? null,
        accountId: firstAccountId ?? null,
        note: "provider 创建时随账号落库",
      };
      console.log(`token ${mask(item.token)} 已随 provider 创建落库，跳过重复添加`);
      continue;
    }
    const name = `${PROVIDER_NAME} ${mine.length + added + 1}`;
    const res = await engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({ provider: providerId, apiKey: item.token, name, fields: { apiKey: item.token } }),
    });
    if (res.status !== 200) {
      console.error(`token ${mask(item.token)} 入池失败：${res.body?.error || `HTTP ${res.status}`}`);
      continue;
    }
    ledger[item.fp] = {
      at: new Date().toISOString(),
      userId: item.userId ?? item.me?.user_id ?? null,
      handle: item.me?.handle ?? null,
      accountId: res.body?.data?.account?.id ?? res.body?.account?.id ?? null,
    };
    added += 1;
    console.log(`token ${mask(item.token)} 已入池为账号 ${res.body?.account?.id ?? name}`);
  }
  writeLedger(ledger);

  // ⑥ 回读确认凭据真的落库 + 并发上限收敛（上游单账号硬并发=1，第二个并发立刻
  //    429 {"code":"concurrent"}，2026-12-07 实测；必须让引擎自己别打出并发）
  const after = await engine("/api/accounts");
  const afterMine = (after.body?.accounts ?? after.body?.data?.accounts ?? [])
    .filter((item) => String(item.provider) === providerId);
  for (const item of afterMine) {
    if (item.maxConcurrent === 1) continue;
    const patched = await engine(`/api/accounts/${encodeURIComponent(item.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ maxConcurrent: 1 }),
    });
    console.log(patched.status === 200
      ? `账号 ${item.name || item.id} maxConcurrent→1`
      : `账号 ${item.name || item.id} 并发上限设置失败：HTTP ${patched.status}`);
  }
  const withCred = afterMine.filter((item) => item.hasApiKey === true || item.hasCredentials === true);
  const noCred = afterMine.filter((item) => item.hasApiKey !== true && item.hasCredentials !== true);

  // ⑦ 经引擎真调一次（/api/models/test 永远 HTTP 200，真实结果在 body.data）
  const test = await engine("/api/models/test", {
    method: "POST",
    body: JSON.stringify({ provider: providerId, model: PRIMARY_MODEL, prompt: "Reply with exactly: OK" }),
  });
  const probe = test.body?.data ?? test.body ?? {};
  const innerOk = probe.success === true && Number(probe.status ?? 200) < 400;

  console.log(
    `\n===== 托管状态 =====\n` +
      `  提供商：${PROVIDER_NAME}（${providerId}）${created ? "新建" : "复用"}\n` +
      `  账号数：${afterMine.length}（带凭据 ${withCred.length}，无凭据 ${noCred.length}，本次新增 ${added}）\n` +
      `  模型数：${models.length}，别名前缀 pool/freepi-\n` +
      `  引擎实调 ${PRIMARY_MODEL}：${innerOk ? `成功（${probe.duration_ms ?? "?"}ms，账号 ${probe.account_name ?? "?"}）`
        : `失败 ${JSON.stringify(probe).slice(0, 220)}`}\n` +
      (noCred.length ? `  ⚠️ 无凭据账号：${noCred.map((i) => i.name || i.id).join(", ")}\n` : "") +
      `  台账：${LEDGER_FILE}`,
  );
  return noCred.length === 0 && innerOk ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => { console.error(`错误：${error.message}`); process.exitCode = 1; });
