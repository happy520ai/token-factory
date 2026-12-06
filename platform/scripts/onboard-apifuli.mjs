// apifuli.com 接入：自定义提供商 + 多 key 账号池 + 独占别名
//
// 用法：
//   node scripts/onboard-apifuli.mjs --key <sk-…> [--key <sk-…> …]
//   node scripts/onboard-apifuli.mjs --key <sk-…> --models gpt-6-sol,gpt-6-astra
//
// 设计要点：
//  1. 一个自定义 provider（名称 "apifuli"），名下挂 N 个账号，每把 key 一个账号，
//     引擎按账号轮转 —— 后续加 key 只是追加账号，不用重建 provider。
//  2. 模型清单只登记实测通过的三档速度模型；别名统一带 apifuli- 前缀。
//     裸名 gpt-6-sol / gpt-6-astra / gpt-5.6-luna 已被 workbuddy-intl 占用
//     （引擎按小写 ID 去重，先到先得），不挂别名会落到别家。
//  3. key 逐把向上游验证后再入库，废 key 不进池。

import { createDecipheriv, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const UPSTREAM = "https://apifuli.com/v1";
const PROVIDER_NAME = "apifuli";

// 托管的模型（2026-12-03 用户指定三款，2026-12-04 加 gpt-6.2-sol 成四款，
// 见 platform/bench-apifuli-report.json 的实测速度与上下文标定）
//
// 2026-12-06：上游下架 gpt-6.2-astra / gpt-6.2-sol（/v1/models 已无 6.2 系），
// 按「活的可用的都挂上去」改为七款——全部满足「12-04 基准 12/12 全通」
// 且「仍在当前上游目录」，其中 gpt-6-sol / gpt-5.6-luna 是 12-03 换下后恢复。
const DEFAULT_MODELS = [
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
];

// 独占别名 → 目标模型
// 裸名必须带 apifuli- 前缀：这些裸 ID 已被 LLM7.io / codexrelay / Nov Apis /
// apikey.casa 占用，引擎按小写 ID 去重先到先得。
const ALIASES = Object.fromEntries(DEFAULT_MODELS.map((id) => [id, `apifuli-${id}`]));
ALIASES["gpt-6-astra"] = "apifuli-gpt-6-astra";
ALIASES["gpt-6.1-sol"] = "apifuli-gpt-6.1-sol";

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
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  return { status: res.status, body };
}

function mask(value) {
  return typeof value === "string" && value.length > 8 ? `${value.slice(0, 6)}***${value.slice(-4)}` : "***";
}

// ── key 台账（只存指纹，不存明文）────────────────────────────────
//
// 引擎的账号列表不回传 apiKey 明文（只有 hasApiKey 布尔位），所以无法在引擎侧
// 按 key 值去重。这里在本地记一份 sha256 指纹台账，重跑同一把 key 时跳过，
// 避免重复建账号把池子灌满同一把 key。
const LEDGER_FILE =
  process.env.APIFULI_LEDGER_FILE || "F:/token管理工厂/platform/data/apifuli-keys.json";

function fingerprint(key) {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function readLedger() {
  try {
    const parsed = JSON.parse(readFileSync(LEDGER_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeLedger(ledger) {
  mkdirSync(dirname(LEDGER_FILE), { recursive: true });
  writeFileSync(LEDGER_FILE, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

/** 收集重复出现的 --flag 值（onboard.mjs 的 parseArgs 只保留最后一个）。 */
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
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 向上游验证 key 并取回模型清单。 */
async function verifyKey(key) {
  const res = await fetchWithTimeout(`${UPSTREAM}/models`, {
    headers: { authorization: `Bearer ${key}` },
  }, 20_000);
  if (!res.ok) throw new Error(`上游 /v1/models 返回 HTTP ${res.status}`);
  const body = await res.json().catch(() => ({}));
  const ids = Array.isArray(body?.data) ? body.data.map((m) => m?.id).filter(Boolean) : [];
  if (ids.length === 0) throw new Error("未返回任何模型");
  return ids;
}

/** 真调一次模型，确认 key 不只是能列目录、而是真的能推理。 */
async function probeModel(key, model) {
  const res = await fetchWithTimeout(`${UPSTREAM}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "只回复两个字：可用" }], max_tokens: 16 }),
  }, 90_000);
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    return { ok: false, status: res.status, err: t.slice(0, 120) };
  }
  const body = await res.json().catch(() => ({}));
  const content = body?.choices?.[0]?.message?.content;
  return { ok: typeof content === "string" && content.length > 0, content, status: res.status };
}

async function ensureProvider(firstKey) {
  const listed = await engine("/api/custom-providers");
  const providers = listed.body?.providers ?? listed.body?.data?.providers ?? [];
  // 只按 baseUrl 匹配：同名但指向上游直连的旧提供商不能复用（引擎没有改 baseUrl 的接口）
  const existing = providers.find((item) => item.baseUrl === UPSTREAM);
  if (existing) return { provider: existing, created: false };

  // 引擎语义：创建自定义提供商会用这把 apiKey 同时建好该家第一个账号。
  // 传空串会留下一个无凭证账号（轮转到它就是 401），所以这里必须带上首把 key。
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
  if (!provider.id) throw new Error("提供商创建成功但未返回 id，请检查引擎日志");
  return { provider, created: true };
}

/**
 * 删掉该 provider 名下没有凭证的账号。
 * 引擎在创建自定义提供商时会顺带建首个账号；若那次 apiKey 为空就会留下
 * 一个 hasCredentials=false 的账号，它照样参与轮转，轮到就 401。
 */
async function dropCredentialLessAccounts(providerId) {
  const res = await engine("/api/accounts");
  const accounts = res.body?.accounts ?? res.body?.data?.accounts ?? [];
  const junk = accounts.filter(
    (item) => String(item.provider) === providerId && item.hasCredentials !== true,
  );
  for (const item of junk) {
    const del = await engine(`/api/accounts/${encodeURIComponent(item.id)}`, { method: "DELETE" });
    if (del.status === 200) {
      console.log(`已清理无凭证账号 ${item.name || item.id}`);
    } else {
      console.error(`清理无凭证账号 ${item.name || item.id} 失败：HTTP ${del.status}`);
    }
  }
  return junk.length;
}

async function main() {
  const argv = process.argv.slice(2);
  const keys = collectFlagValues(argv, "key").map((v) => v.trim()).filter(Boolean);
  const modelArg = collectFlagValues(argv, "models")[0];
  const models = (modelArg ? modelArg.split(",") : DEFAULT_MODELS).map((m) => m.trim()).filter(Boolean);

  if (keys.length === 0) {
    console.log("用法：node scripts/onboard-apifuli.mjs --key <sk-…> [--key <sk-…> …] [--models a,b,c]");
    return 1;
  }

  // ① 逐把验证（拿模型清单 + 真调一次）
  const validated = [];
  for (const key of keys) {
    let ids;
    try {
      ids = await verifyKey(key);
    } catch (error) {
      console.error(`key ${mask(key)} 校验失败：${error.message}`);
      continue;
    }
    const probe = await probeModel(key, models[0]);
    if (!probe.ok) {
      console.error(`key ${mask(key)} 模型调用失败（HTTP ${probe.status}）：${probe.err ?? "空响应"}`);
      continue;
    }
    validated.push({ key, ids });
    console.log(`key ${mask(key)} 校验通过（目录 ${ids.length} 个模型，实调返回 "${String(probe.content).slice(0, 16)}"）`);
  }
  if (validated.length === 0) throw new Error("没有一把 key 通过验证，未做任何改动");

  const allIds = [...new Set(validated.flatMap((item) => item.ids))];
  const wanted = models.filter((id) => allIds.includes(id));
  if (wanted.length === 0) throw new Error(`上游目录里没有目标模型 ${models.join(", ")}`);
  const missing = models.filter((id) => !allIds.includes(id));
  if (missing.length) console.log(`⚠️ 上游目录缺少：${missing.join(", ")}（已跳过）`);

  // ② 确保 provider 存在
  const { provider, created } = await ensureProvider(validated[0].key);
  const providerId = String(provider.id);
  console.log(`提供商：${PROVIDER_NAME}（${providerId}）${created ? "已新建" : "已存在"}`);

  // ②b 清掉历史上可能残留的无凭证账号
  await dropCredentialLessAccounts(providerId);

  // ③ 整表保存模型清单 + 别名（幂等覆盖）
  const mappings = wanted
    .map((id) => (ALIASES[id] ? { alias: ALIASES[id], target: id, enabled: true } : null))
    .filter(Boolean);
  const saved = await engine("/api/custom-providers/models", {
    method: "POST",
    body: JSON.stringify({
      providerId,
      models: wanted.map((id) => ({ id, enabled: true })),
      mappings,
    }),
  });
  if (saved.status !== 200) {
    throw new Error(`写入模型清单失败：${saved.body?.error || `HTTP ${saved.status}`}`);
  }
  console.log(`已登记 ${wanted.length} 个模型，别名：${mappings.map((m) => m.alias).join(", ") || "(无)"}`);

  // ④ key 逐把入池为账号（引擎按账号轮转）
  //
  // 引擎不回传 apiKey 明文（账号列表里只有 hasApiKey），所以去重靠本地台账：
  // 记录每把 key 的 sha256 前 16 位，重跑同一把 key 时跳过，不会重复建账号。
  const ledger = readLedger();
  const existingAccounts = await engine("/api/accounts");
  const allAccounts = existingAccounts.body?.accounts ?? existingAccounts.body?.data?.accounts ?? [];
  let mine = allAccounts.filter((item) => String(item.provider) === providerId);

  let added = 0;
  for (const item of validated) {
    const fp = fingerprint(item.key);
    // 新建 provider 时引擎已用首把 key 建好第一个账号，别再重复建。
    if (created && item === validated[0]) {
      ledger[fp] = { at: new Date().toISOString(), note: "provider 创建时随账号落库" };
      console.log(`key ${mask(item.key)} 已随 provider 创建落库为账号，跳过重复添加`);
      continue;
    }
    if (ledger[fp]) {
      console.log(`key ${mask(item.key)} 已在池中（台账记录于 ${ledger[fp].at}），跳过`);
      continue;
    }
    const name = `${PROVIDER_NAME} ${mine.length + added + 1}`;
    const res = await engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({ provider: providerId, apiKey: item.key, name }),
    });
    if (res.status !== 200) {
      console.error(`key ${mask(item.key)} 入池失败：${res.body?.error || `HTTP ${res.status}`}`);
      continue;
    }
    ledger[fp] = { at: new Date().toISOString(), accountId: res.body?.account?.id ?? null };
    added += 1;
    console.log(`key ${mask(item.key)} 已入池为账号 ${res.body?.account?.id ?? name}`);
  }
  writeLedger(ledger);
  mine = allAccounts.filter((item) => String(item.provider) === providerId);
  const totalAccounts = mine.length + added;

  // ⑤ 经引擎真调一次，确认整条链路通
  const test = await engine("/api/models/test", {
    method: "POST",
    body: JSON.stringify({
      provider: providerId,
      model: wanted[0],
      prompt: "只回复两个字：可用",
    }),
  });
  const testOk = test.status === 200;
  console.log(`引擎实调 ${wanted[0]}：${testOk ? "成功" : `失败 HTTP ${test.status} ${JSON.stringify(test.body).slice(0, 160)}`}`);

  console.log(
    `\n✅ apifuli 已接入托管：\n` +
      `  提供商：${PROVIDER_NAME}（${providerId}）\n` +
      `  账号数：${totalAccounts}（本次新增 ${added} 把 key）\n` +
      `  模型：${wanted.join(", ")}\n` +
      `  别名：${mappings.map((m) => m.alias).join(", ") || "(无)"}\n` +
      `  调用示例：pool/apifuli-gpt-6-sol（走 apifuli），pool/gpt-6-sol（走 workbuddy-intl）`,
  );
  return testOk ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
