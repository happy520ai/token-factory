// api.kimi.com/coding 接入 Coding Hub：自定义提供商 + 多 key 账号池 + 独占别名
//
// 用法（首次建池 / 后续加 key 均幂等）：
//   node scripts/onboard-kimi.mjs --key <sk-kimi-…> [--key <sk-kimi-…> …]
//   node scripts/onboard-kimi.mjs --file keys.txt
//
// 设计要点（照抄 onboard-fortytwo.mjs 的成熟形态）：
//  1. 一个自定义 provider（名称 "kimi"），每把 key 一个账号，引擎按账号轮转。
//  2. 只登记最强一款：kimi-for-coding（K2.8 Preview，1M ctx，low 档实测最快）。
//  3. 别名 kimi-k2.8-preview → 网关模型名 pool/kimi-k2.8-preview。
//  4. Kimi 契约坑：temperature 只能 1（不带即可）；全模型强制思考，max_tokens
//     给小了正文为空，探测必须给足预算 + reasoning_effort=low。
//  5. 403 有两种：401/402 是 key 坏/欠费；403 多为并发限额
//     （access_terminated_error "concurrent request limit"），属瞬时，重试即可。

import { createDecipheriv, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const UPSTREAM = "https://api.kimi.com/coding/v1";
const PROVIDER_NAME = "kimi";
const LEDGER_FILE = process.env.KIMI_LEDGER_FILE || join(dataDir, "kimi-keys.json");

const DEFAULT_MODELS = ["kimi-for-coding"];

// 别名 → 上游模型 id（网关对外名 pool/<alias>）
// 注意：kimi-for-coding 这个裸名在引擎里唯一，模型直接以 pool/kimi-for-coding 暴露，
// 不需要额外别名；曾试过 kimi-k2.8-preview 但已被 workbuddy 占用（先到先得）。
const ALIASES = {};

function decryptEngineKey() {
  const masterKey = readFileSync(join(dataDir, "master.key"), "utf8").trim();
  const db = new DatabaseSync(join(dataDir, "platform.db"), { readOnly: true });
  const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
  db.close();
  if (!row) throw new Error("platform.db 里没有 secret:agent2api_api_key");
  const parts = row.value.split(":");
  const [prefix, iv, tag, ct] = parts;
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
  return typeof value === "string" && value.length > 8 ? `${value.slice(0, 10)}***${value.slice(-4)}` : "***";
}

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
  }, 30_000);
  if (!res.ok) throw new Error(`上游 /v1/models 返回 HTTP ${res.status}`);
  const body = await res.json().catch(() => ({}));
  const ids = Array.isArray(body?.data) ? body.data.map((m) => m?.id).filter(Boolean) : [];
  if (ids.length === 0) throw new Error("未返回任何模型");
  return ids;
}

/**
 * 真调一次模型。Kimi 全模型强制思考：
 *  - max_tokens 必须给足（默认 effort 下小预算正文为空）；
 *  - reasoning_effort=low 降低烧钱与延迟；
 *  - 403 access_terminated_error 是并发限额（瞬时），重试；
 *  - 200 但 content/reasoning/usage 全空也重试。
 */
async function probeModel(key, model, attempts = 4) {
  let last = { ok: false, status: 0, err: "未执行" };
  for (let i = 1; i <= attempts; i += 1) {
    const res = await fetchWithTimeout(`${UPSTREAM}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "只回复两个字：可用" }],
        max_tokens: 4000,
        reasoning_effort: "low",
        stream: false,
      }),
    }, 90_000);
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      last = { ok: false, status: res.status, err: t.slice(0, 200) };
      if (res.status === 401 || res.status === 402) return last; // key 坏 / 欠费，重试无意义
      await new Promise((r) => setTimeout(r, 1500 * i));
      continue;
    }
    const body = await res.json().catch(() => ({}));
    const message = body?.choices?.[0]?.message ?? {};
    const content = typeof message.content === "string" ? message.content : "";
    const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : "";
    const tokens = Number(body?.usage?.completion_tokens ?? 0);
    last = {
      ok: content.length > 0 || reasoning.length > 0 || tokens > 0,
      content,
      status: res.status,
      empty200: content.length === 0 && reasoning.length === 0 && tokens === 0,
    };
    if (last.ok) {
      if (i > 1) console.log(`  （第 ${i} 次才拿到响应）`);
      return last;
    }
    await new Promise((r) => setTimeout(r, 1200 * i));
  }
  return last;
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
  if (!provider.id) throw new Error("提供商创建成功但未返回 id，请检查引擎日志");
  return { provider, created: true };
}

/** 删掉该 provider 名下没有凭证的账号（轮到它就 401）。 */
async function dropCredentialLessAccounts(providerId) {
  const res = await engine("/api/accounts");
  const accounts = res.body?.accounts ?? res.body?.data?.accounts ?? [];
  const junk = accounts.filter(
    (item) => String(item.provider) === providerId && item.hasCredentials !== true && item.hasApiKey !== true,
  );
  for (const item of junk) {
    const del = await engine(`/api/accounts/${encodeURIComponent(item.id)}`, { method: "DELETE" });
    console.log(del.status === 200 ? `已清理无凭证账号 ${item.name || item.id}` : `清理 ${item.name || item.id} 失败：HTTP ${del.status}`);
  }
  return junk.length;
}

/** 入池一个账号；顶层 apiKey 若被丢弃则回退 fields.apiKey 重建。 */
async function addAccount(providerId, key, name) {
  let res = await engine("/api/accounts", {
    method: "POST",
    body: JSON.stringify({ provider: providerId, apiKey: key, name }),
  });
  if (res.status !== 200) return { ok: false, error: res.body?.error || `HTTP ${res.status}` };
  let account = res.body?.account ?? res.body?.data?.account ?? {};
  const listed = await engine("/api/accounts");
  const all = listed.body?.accounts ?? listed.body?.data?.accounts ?? [];
  const found = all.find((item) => String(item.id) === String(account.id));
  if (found && found.hasApiKey !== true && found.hasCredentials !== true) {
    // 顶层 apiKey 没落库：删掉重建，改用 fields.apiKey
    await engine(`/api/accounts/${encodeURIComponent(account.id)}`, { method: "DELETE" });
    res = await engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({ provider: providerId, fields: { apiKey: key }, name }),
    });
    if (res.status !== 200) return { ok: false, error: res.body?.error || `HTTP ${res.status}` };
    account = res.body?.account ?? res.body?.data?.account ?? {};
  }
  return { ok: true, account };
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
  const modelArg = collectFlagValues(argv, "models")[0];
  const models = (modelArg ? modelArg.split(",") : DEFAULT_MODELS).map((m) => m.trim()).filter(Boolean);
  const force = argv.includes("--force");

  if (keys.length === 0) {
    console.log("用法：node scripts/onboard-kimi.mjs --key <sk-kimi-…> [--file keys.txt] [--models a,b]");
    return 1;
  }

  // ① 台账去重，只验新 key
  const ledger = readLedger();
  const freshKeys = [];
  for (const key of keys) {
    const fp = fingerprint(key);
    if (ledger[fp]) {
      console.log(`key ${mask(key)} 已在池中（台账记录于 ${ledger[fp].at}），跳过`);
      continue;
    }
    freshKeys.push({ key, fp });
  }
  if (freshKeys.length === 0) {
    console.log("没有需要入库的新 key。");
    return 0;
  }

  // ② 逐把验证：目录通 + 实调拿到正文才算活的
  const validated = [];
  for (const item of freshKeys) {
    let ids;
    try {
      ids = await verifyKey(item.key);
    } catch (error) {
      console.error(`key ${mask(item.key)} 校验失败：${error.message}`);
      continue;
    }
    if (!ids.includes(models[0])) {
      console.error(`key ${mask(item.key)} 目录里没有 ${models[0]}`);
      continue;
    }
    const probe = await probeModel(item.key, models[0]);
    if (!probe.ok) {
      // --force：目录校验已通过就先入库，403 并发限额 / 429 窗口配额
      // 交给引擎轮转与 failover 自然淘汰，不在接入阶段逐把探活拒收。
      if (force && (probe.status === 403 || probe.status === 429 || probe.status === 0)) {
        console.log(`key ${mask(item.key)} 目录通过，实调 HTTP ${probe.status}（瞬时状态），--force 仍入库`);
        validated.push({ ...item, ids, pending: true });
        continue;
      }
      if (force) {
        console.log(`key ${mask(item.key)} 目录通过，实调 HTTP ${probe.status}，--force 仍入库`);
        validated.push({ ...item, ids, pending: true });
        continue;
      }
      console.error(`key ${mask(item.key)} 模型调用失败（HTTP ${probe.status}）：${probe.err ?? "空响应"}`);
      continue;
    }
    validated.push({ ...item, ids });
    console.log(`key ${mask(item.key)} 校验通过（目录 ${ids.length} 个模型，实调返回 "${String(probe.content).slice(0, 16)}"）`);
  }
  if (validated.length === 0) throw new Error("没有一把 key 通过验证，未做任何改动");

  // provider 是否复用决定首把 key 要不要单独建号
  const providerProbe = await engine("/api/custom-providers");
  const providerExisted = (providerProbe.body?.providers ?? providerProbe.body?.data?.providers ?? [])
    .some((item) => item.baseUrl === UPSTREAM);

  const { provider, created } = await ensureProvider(validated[0].key);
  const providerId = String(provider.id);
  console.log(`提供商：${PROVIDER_NAME}（${providerId}）${created ? "已新建" : "已存在"}`);
  await dropCredentialLessAccounts(providerId);

  // ③ 模型清单 + 别名（整表幂等覆盖）
  const allIds = [...new Set(validated.flatMap((item) => item.ids))];
  const wanted = models.filter((id) => allIds.includes(id));
  if (wanted.length === 0) throw new Error(`上游目录里没有目标模型 ${models.join(", ")}`);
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

  // ④ key 入池为账号（provider 新建时首把已随号落库，别重复建）
  const existingAccounts = await engine("/api/accounts");
  const allAccounts = existingAccounts.body?.accounts ?? existingAccounts.body?.data?.accounts ?? [];
  const mine = allAccounts.filter((item) => String(item.provider) === providerId);
  let added = 0;
  for (const item of validated) {
    if (created && item === validated[0]) {
      ledger[item.fp] = { at: new Date().toISOString(), note: "provider 创建时随账号落库" };
      console.log(`key ${mask(item.key)} 已随 provider 创建落库为账号，跳过重复添加`);
      continue;
    }
    const name = `${PROVIDER_NAME} ${mine.length + added + 1}`;
    const result = await addAccount(providerId, item.key, name);
    if (!result.ok) {
      console.error(`key ${mask(item.key)} 入池失败：${result.error}`);
      continue;
    }
    ledger[item.fp] = { at: new Date().toISOString(), accountId: result.account?.id ?? null };
    added += 1;
    console.log(`key ${mask(item.key)} 已入池为账号 ${result.account?.id ?? name}`);
  }
  writeLedger(ledger);

  // ⑤ 回读确认凭据真的落库
  const after = await engine("/api/accounts");
  const afterMine = (after.body?.accounts ?? after.body?.data?.accounts ?? [])
    .filter((item) => String(item.provider) === providerId);
  const withCred = afterMine.filter((item) => item.hasApiKey === true || item.hasCredentials === true);
  const noCred = afterMine.filter((item) => item.hasApiKey !== true && item.hasCredentials !== true);

  // ⑥ 经引擎真调一次
  const test = await engine("/api/models/test", {
    method: "POST",
    body: JSON.stringify({ provider: providerId, model: wanted[0], prompt: "只回复两个字：可用" }),
  });
  const testProbe = test.body?.data ?? test.body ?? {};
  const innerOk = testProbe.success === true && Number(testProbe.status ?? 200) < 400;
  console.log(
    `引擎实调 ${wanted[0]}：${innerOk ? `成功（${testProbe.duration_ms ?? "?"}ms，账号 ${testProbe.account_name ?? "?"}）`
      : `失败 inner=${testProbe.status ?? "?"} HTTP=${test.status} ${String(testProbe.error ?? JSON.stringify(test.body)).slice(0, 180)}`}`,
  );

  console.log(
    `\n✅ kimi 托管状态：\n` +
      `  提供商：${PROVIDER_NAME}（${providerId}）\n` +
      `  账号数：${afterMine.length}（带凭据 ${withCred.length}，无凭据 ${noCred.length}，本次新增 ${added}）\n` +
      `  模型：${wanted.join(", ")}\n` +
      `  别名：${mappings.map((m) => `pool/${m.alias}`).join(", ")}\n` +
      `  上游已存在的 provider：${providerExisted ? "是" : "否（新建）"}\n` +
      (noCred.length ? `  ⚠️ 无凭据账号：${noCred.map((i) => i.name || i.id).join(", ")}\n` : "") +
      `  台账：${LEDGER_FILE}`,
  );
  return noCred.length === 0 && innerOk ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
