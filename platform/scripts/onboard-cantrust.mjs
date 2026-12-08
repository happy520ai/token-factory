// api.cantrustai.xyz 接入：自定义提供商 + key 账号 + 全模型独占别名
//
// 用法：
//   node scripts/onboard-cantrust.mjs --key <ctai_...>
//   node scripts/onboard-cantrust.mjs --key <ctai_...> [--key <ctai_...> ...]
//   node scripts/onboard-cantrust.mjs --file keys.txt
// 幂等：按 sha256 前 16 位台账 data/cantrust-keys.json 去重，只追加账号、不重建 provider。
//
// 站点特点（2026-12-06 实测）：
//   - chat 端点 https://api.cantrustai.xyz/v1/chat/completions（OpenAI 兼容）
//   - 目录端点 https://api.cantrustai.xyz/api/v1/models（有 /api 前缀，和 chat 不同）
//   - 32 个模型：29 付费（按 token 计费）、3 免费（图像模型，定价 0）
//   - 2 个裸名与现有网关池冲突（kimi-k3 / minimax-m3），别名统一加 cantrust- 前缀规避

import { createDecipheriv, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const UPSTREAM = "https://api.cantrustai.xyz/v1";
const MODELS_URL = "https://api.cantrustai.xyz/api/v1/models";
const SITE_MODELS_URL = "https://api.cantrustai.xyz/api/models";
const PROVIDER_NAME = "cantrust";
const LEDGER_FILE = process.env.CANTRUST_LEDGER_FILE || join(dataDir, "cantrust-keys.json");
const PRIMARY_MODEL = "deepseek/deepseek-v4.1-flash";

// 网关侧只保留用户指定的 6 款（2026-12-07 用户拍板）：
//   付费 2：anthropic/claude-opus-5.5、openai/gpt-6-astra
//   免费对话 2：anthropic/claude-haiku-5.5、deepseek/deepseek-v4.1-flash
//   免费图像 2（全留）：bytedance-seed/seedream-5-0-flash、meta/muse-image
// 写进文件而非硬编码，便于以后改清单不改脚本；删掉此文件即恢复全量目录。
const MODEL_WHITELIST_FILE = process.env.CANTRUST_MODEL_WHITELIST || join(dataDir, "cantrust-model-whitelist.json");
const DEFAULT_WHITELIST = [
  "anthropic/claude-opus-5.5",
  "openai/gpt-6-astra",
  "anthropic/claude-haiku-5.5",
  "deepseek/deepseek-v4.1-flash",
  "bytedance-seed/seedream-5-0-flash",
  "meta/muse-image",
];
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
const headers = {
  authorization: `Bearer ${engineKey}`,
  "x-api-key": engineKey,
  "content-type": "application/json",
};

async function engine(path, init) {
  const res = await fetch(`${ENGINE_BASE}${path}`, { ...init, headers });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  return { status: res.status, body };
}

function mask(value) {
  return typeof value === "string" && value.length > 12
    ? `${value.slice(0, 9)}***${value.slice(-4)}` : "***";
}

function fingerprint(key) {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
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

/** 拉上游目录，返回 [{id, name, prompt, completion, free}]。 */
/**
 * 拉上游目录 + 站点 tier 清单，合并返回 [{id, name, kind, tier, free, prompt, completion}]。
 *
 * 坑（2026-12-07 用户截图纠正）：免费/付费**不能用 OpenRouter 的 pricing.prompt/completion==0 判定**。
 * 站点前端（bundle 里 wN()）用自己 /api/models 返回的 tier 字段（"free"/"paid"）判免费：
 * 6 款对话模型 tier=free（站方补贴 99.9%、上限 $0.01/请求），但 OpenRouter pricing 里它们有非零价。
 * 所以以站点 tier 清单为准，pricing 仅用于展示市场价。
 */
async function fetchCatalog() {
  const [siteRes, priceRes] = await Promise.all([
    fetchWithTimeout(SITE_MODELS_URL, {}, 40_000),
    fetchWithTimeout(MODELS_URL, {
      headers: { authorization: `Bearer ${process.env.CANTRUST_PROBE_KEY || ""}` },
    }, 40_000),
  ]);
  if (!siteRes.ok) throw new Error(`站点目录 HTTP ${siteRes.status}`);
  const siteBody = await siteRes.json();
  const siteModels = Array.isArray(siteBody?.models) ? siteBody.models
    : Array.isArray(siteBody?.data) ? siteBody.data : [];
  if (siteModels.length === 0) throw new Error("站点目录为空");

  const priceById = new Map();
  if (priceRes.ok) {
    const priceBody = await priceRes.json().catch(() => ({}));
    for (const m of Array.isArray(priceBody?.data) ? priceBody.data : []) {
      priceById.set(m.id, m);
    }
  }

  // 注意：不要按 listed!==false 过滤。站点定价页隐藏 5 款（listed:false，如 minimax-m3、
  // gemini-3.1-flash-lite），但它们仍可经 API 调用，之前已托管；过滤会造成别名回归消失。
  const rows = siteModels
    .map((m) => {
      const price = priceById.get(m.id) || {};
      const p = m.pricing || price.pricing || {};
      // 站点 pricing 用 inputPerMToken/outputPerMToken；OpenRouter 用 prompt/completion（$/token）
      const inP = Number(p.inputPerMToken ?? p.prompt ?? 0);
      const outP = Number(p.outputPerMToken ?? p.completion ?? 0);
      const perM = p.inputPerMToken !== undefined || p.outputPerMToken !== undefined;
      return {
        id: m.id,
        name: m.name || m.id,
        kind: m.kind === "image" ? "image" : "text",
        tier: m.tier === "free" ? "free" : "paid",
        free: m.tier === "free",
        // 统一成 $/1M 便于展示
        prompt: perM ? inP : inP * 1e6,
        completion: perM ? outP : outP * 1e6,
      };
    });
  return rows;
}

/** 实调主模型，确认 key 不是只能列目录。 */
async function probeModel(key, model) {
  const res = await fetchWithTimeout(`${UPSTREAM}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "Reply with exactly: OK" }],
      max_tokens: 128,
      stream: false,
    }),
  }, 60_000);
  const text = await res.text();
  if (!res.ok) throw new Error(`实调 HTTP ${res.status}: ${text.slice(0, 160)}`);
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`实调非 JSON: ${text.slice(0, 160)}`); }
  const content = body?.choices?.[0]?.message?.content || "";
  if (!content) throw new Error("实调 200 空正文");
  return content;
}

/** 独占别名：cantrust-<模型短名>，避开与现有池的裸名冲突。 */
function aliasFor(id) {
  const short = id.split("/").pop().replace(/:/g, "-");
  return `${PROVIDER_NAME}-${short}`;
}

async function ensureProvider(firstKey) {
  const listed = await engine("/api/custom-providers");
  const providers = listed.body?.providers ?? listed.body?.data?.providers ?? [];
  const existing = providers.find((item) => item.baseUrl === UPSTREAM);
  if (existing) return { provider: existing, created: false };
  const created = await engine("/api/custom-providers", {
    method: "POST",
    body: JSON.stringify({
      name: PROVIDER_NAME,
      protocol: "chat_completions",
      baseUrl: UPSTREAM,
      apiKey: firstKey,
    }),
  });
  if (created.status !== 200) {
    throw new Error(`创建自定义提供商失败：${created.body?.error || `HTTP ${created.status}`}`);
  }
  const provider = created.body?.provider || created.body?.data?.provider || {};
  if (!provider.id) throw new Error("提供商创建成功但未返回 id");
  return { provider, created: true };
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
  const keys = collectFlagValues(argv, "key").map((v) => v.trim()).filter(Boolean);
  for (const file of collectFlagValues(argv, "file")) {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const value = line.trim();
      if (value && !value.startsWith("#")) keys.push(value);
    }
  }
  const syncOnly = argv.includes("--sync");
  if (keys.length === 0 && !syncOnly) {
    console.log("用法：node scripts/onboard-cantrust.mjs --key <ctai_...> [--file keys.txt] [--sync]");
    return 1;
  }

  // ① 台账去重，只验新 key
  const ledger = readLedger();
  const freshKeys = [];
  for (const key of keys) {
    const fp = fingerprint(key);
    if (ledger[fp]) { console.log(`key ${mask(key)} 已在池中（台账 ${ledger[fp].at}），跳过`); continue; }
    freshKeys.push({ key, fp });
  }
  // --sync 或全部已入池时，仍继续同步模型清单/tier（不建账号），只是不验新 key
  const noNewKeys = freshKeys.length === 0;
  if (noNewKeys && !syncOnly) { console.log("没有需要入库的新 key（如需仅同步目录加 --sync）。"); return 0; }

  // ② 拉目录 + 验证 key（第一把用来探测，权限按 key 独立，其余逐把实调）
  process.env.CANTRUST_PROBE_KEY = keys[0] || "";
  const catalog = await fetchCatalog();
  // ③ 网关侧白名单收敛：只登记/映射用户指定的模型，其余从引擎模型清单移除。
  const whitelist = readWhitelist();
  const whitelistSet = new Set(whitelist);
  const selected = catalog.filter((m) => whitelistSet.has(m.id));
  const missing = whitelist.filter((id) => !catalog.some((m) => m.id === id));
  if (missing.length) console.log(`⚠️ 白名单中这些模型不在站点目录，已跳过：${missing.join(", ")}`);
  if (selected.length === 0) throw new Error("白名单没有任何模型命中站点目录，未改动");
  console.log(`网关白名单：${selected.length} 款（${selected.map((m) => m.id).join(", ")}）`);

  const validated = [];
  for (const item of freshKeys) {
    let content;
    try { content = await probeModel(item.key, PRIMARY_MODEL); }
    catch (error) { console.error(`key ${mask(item.key)} 校验失败：${error.message}`); continue; }
    validated.push(item);
    console.log(`key ${mask(item.key)} 校验通过（实调回复 "${content.slice(0, 24)}"）`);
  }
  if (keys.length > 0 && validated.length === 0 && !syncOnly) throw new Error("没有一把 key 通过验证，未做任何改动");

  // ③ 模型清单 + 独占别名（整表幂等覆盖）
  const models = selected.map((m) => ({ id: m.id, enabled: true }));
  const mappings = selected.map((m) => ({ alias: aliasFor(m.id), target: m.id, enabled: true }));
  const seen = new Set();
  for (const m of mappings) {
    if (seen.has(m.alias)) throw new Error(`别名冲突：${m.alias}（请调整 aliasFor 规则）`);
    seen.add(m.alias);
  }

  const providerProbe = await engine("/api/custom-providers");
  const providerExisted = (providerProbe.body?.providers ?? providerProbe.body?.data?.providers ?? [])
    .some((item) => item.baseUrl === UPSTREAM);
  const firstKey = validated[0]?.key || keys[0];
  const { provider, created } = await ensureProvider(firstKey);
  const providerId = String(provider.id);
  console.log(`提供商：${PROVIDER_NAME}（${providerId}）${created ? "已新建" : "已存在"}`);
  await dropCredentialLessAccounts(providerId);

  const saved = await engine("/api/custom-providers/models", {
    method: "POST",
    body: JSON.stringify({ providerId, models, mappings }),
  });
  if (saved.status !== 200) {
    throw new Error(`写入模型清单失败：${saved.body?.error || `HTTP ${saved.status}`}`);
  }
  console.log(`已登记 ${models.length} 个模型 + ${mappings.length} 个 cantrust- 别名`);

  // ④ key 入池为账号（provider 新建时首把已随号落库，别重复建）
  const existingAccounts = await engine("/api/accounts");
  const allAccounts = existingAccounts.body?.accounts ?? existingAccounts.body?.data?.accounts ?? [];
  let mine = allAccounts.filter((item) => String(item.provider) === providerId);
  let added = 0;
  for (const item of validated) {
    if (created && item === validated[0]) {
      ledger[item.fp] = { at: new Date().toISOString(), note: "provider 创建时随账号落库" };
      console.log(`key ${mask(item.key)} 已随 provider 创建落库，跳过重复添加`);
      continue;
    }
    const name = `${PROVIDER_NAME} ${mine.length + added + 1}`;
    const res = await engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({ provider: providerId, apiKey: item.key, name, fields: { apiKey: item.key } }),
    });
    if (res.status !== 200) {
      console.error(`key ${mask(item.key)} 入池失败：${res.body?.error || `HTTP ${res.status}`}`);
      continue;
    }
    ledger[item.fp] = { at: new Date().toISOString(), accountId: res.body?.account?.id ?? null };
    added += 1;
    console.log(`key ${mask(item.key)} 已入池为账号 ${res.body?.account?.id ?? name}`);
  }
  writeLedger(ledger);

  // ⑤ 回读确认凭据真的落库
  const after = await engine("/api/accounts");
  const afterMine = (after.body?.accounts ?? after.body?.data?.accounts ?? [])
    .filter((item) => String(item.provider) === providerId);
  const withCred = afterMine.filter((item) => item.hasApiKey === true || item.hasCredentials === true);
  const noCred = afterMine.filter((item) => item.hasApiKey !== true && item.hasCredentials !== true);

  // ⑥ 经引擎真调一次（/api/models/test 永远 HTTP 200，真实结果在 body.data）
  const test = await engine("/api/models/test", {
    method: "POST",
    body: JSON.stringify({ provider: providerId, model: PRIMARY_MODEL, prompt: "Reply with exactly: OK" }),
  });
  const probe = test.body?.data ?? test.body ?? {};
  const innerOk = probe.success === true && Number(probe.status ?? 200) < 400;

  // ⑦ 输出免费/付费分类（以站点 tier 为准，不是 OpenRouter pricing）
  const freeText = selected.filter((m) => m.free && m.kind === "text");
  const freeImage = selected.filter((m) => m.free && m.kind === "image");
  const paid = selected.filter((m) => !m.free);
  console.log(`\n===== CanTrust 模型分类（站点 tier 口径，共 ${catalog.length} 款）=====`);
  console.log(`\n-- 免费对话（${freeText.length}，站方补贴 99.9%）--`);
  freeText.forEach((m) => console.log(`  ${m.id}`));
  console.log(`\n-- 免费图像（${freeImage.length}）--`);
  freeImage.forEach((m) => console.log(`  ${m.id}`));
  console.log(`\n-- 付费（${paid.length}，市场价 $/1M token，站点再补贴 50–75%）--`);
  const fmt = (v) => v === 0 ? "0" : `$${v.toPrecision(3)}/M`;
  paid.forEach((m) => console.log(`  ${m.id}  入 ${fmt(m.prompt)}  出 ${fmt(m.completion)}`));

  console.log(
    `\n===== 托管状态 =====\n` +
      `  提供商：${PROVIDER_NAME}（${providerId}）${created ? "新建" : "复用"}\n` +
      `  账号数：${afterMine.length}（带凭据 ${withCred.length}，无凭据 ${noCred.length}，本次新增 ${added}）\n` +
      `  模型数：${models.length}，别名前缀 pool/cantrust-\n` +
      `  引擎实调 ${PRIMARY_MODEL}：${innerOk ? `成功（${probe.duration_ms ?? "?"}ms，账号 ${probe.account_name ?? "?"}）`
        : `失败 ${JSON.stringify(probe).slice(0, 200)}`}\n` +
      (noCred.length ? `  ⚠️ 无凭据账号：${noCred.map((i) => i.name || i.id).join(", ")}\n` : "") +
      `  台账：${LEDGER_FILE}`,
  );
  return noCred.length === 0 && innerOk ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => { console.error(`错误：${error.message}`); process.exitCode = 1; });
