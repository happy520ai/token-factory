// api.fortytwo.network 接入：自定义提供商 + 多 key 账号池 + 独占别名
//
// 用法（首次建池）：
//   node scripts/onboard-fortytwo.mjs --key <sk-ft-v2-…>
// 用法（后续加 key，幂等追加账号，不重建 provider）：
//   node scripts/onboard-fortytwo.mjs --key <sk-ft-v2-…> [--key <sk-ft-v2-…> …]
//   node scripts/onboard-fortytwo.mjs --file keys.txt
//
// 设计要点（照抄 onboard-apifuli.mjs 的成熟形态）：
//  1. 一个自定义 provider（名称 "fortytwo"），名下挂 N 个账号，每把 key 一个账号，
//     引擎按账号轮转 —— 加 key 只是追加账号。
//  2. 只登记实测可调用的一款：deepseek/deepseek-v4.1-flash-1017:free。
//     其余三款（同名付费版 / qwen3.8-27b / nvidia nemotron）全 402 余额耗尽，
//     登记进去只会让轮转撞墙，所以不入清单。
//  3. 别名带 fortytwo- 前缀：裸名 deepseek/deepseek-v4.1-flash-1017 已被
//     codearts 占用，引擎按小写 ID 去重先到先得。
//  4. key 逐把向上游验证（列目录 + 实调）后再入库，废 key 不进池。
//     注意本家排队重（TTFT 5–18s），probe 超时放宽到 90s。

import { createDecipheriv, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const UPSTREAM = "https://api.fortytwo.network/v1";
const PROVIDER_NAME = "fortytwo";
const LEDGER_FILE = process.env.FORTYTWO_LEDGER_FILE || join(dataDir, "fortytwo-keys.json");

const DEFAULT_MODELS = ["deepseek/deepseek-v4.1-flash-1017:free"];

// 独占别名 → 上游模型 id
const ALIASES = {
  "deepseek/deepseek-v4.1-flash-1017:free": "fortytwo-deepseek-flash-free",
};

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

/** 收集重复出现的 --flag 值。 */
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
 * 真调一次模型，确认 key 不只是能列目录、而是真的能推理。
 *
 * 本家存在偶发「HTTP 200 + 空正文」的上游抖动（同一条请求重跑即正常，
 * 见 2026-12-04 实测），单次空响应不能判定 key 坏，所以最多试 3 次；
 * 正文或 reasoning_content 任一非空、或 completion_tokens>0，都算活着。
 */
async function probeModel(key, model, attempts = 3) {
  let last = { ok: false, status: 0, err: "未执行" };
  for (let i = 1; i <= attempts; i += 1) {
    const res = await fetchWithTimeout(`${UPSTREAM}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "只回复两个字：可用" }], max_tokens: 300 }),
    }, 90_000);
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      last = { ok: false, status: res.status, err: t.slice(0, 160) };
      // 鉴权/额度类错误重试无意义，直接返回
      if ([401, 402, 403].includes(res.status)) return last;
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
      if (i > 1) console.log(`  （第 ${i} 次才拿到响应，前 ${i - 1} 次为 200 空正文）`);
      return last;
    }
  }
  return last;
}

async function ensureProvider(firstKey) {
  const listed = await engine("/api/custom-providers");
  const providers = listed.body?.providers ?? listed.body?.data?.providers ?? [];
  // 只按 baseUrl 匹配：引擎没有改 baseUrl 的接口，指别处的同名提供商不能复用。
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
    (item) => String(item.provider) === providerId && item.hasCredentials !== true,
  );
  for (const item of junk) {
    const del = await engine(`/api/accounts/${encodeURIComponent(item.id)}`, { method: "DELETE" });
    console.log(del.status === 200 ? `已清理无凭证账号 ${item.name || item.id}` : `清理 ${item.name || item.id} 失败：HTTP ${del.status}`);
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
  const modelArg = collectFlagValues(argv, "models")[0];
  const models = (modelArg ? modelArg.split(",") : DEFAULT_MODELS).map((m) => m.trim()).filter(Boolean);

  if (keys.length === 0) {
    console.log("用法：node scripts/onboard-fortytwo.mjs --key <sk-ft-v2-…> [--file keys.txt] [--models a,b]");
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

  // ② 逐把验证：目录通 = key 有效；实调 429 只是滚动配额窗口关闭，
  //     不能当成废 key 拒掉（否则配额期内一把都进不了池）。401/402/403 才算真坏。
  const validated = [];
  for (const item of freshKeys) {
    let ids;
    try {
      ids = await verifyKey(item.key);
    } catch (error) {
      console.error(`key ${mask(item.key)} 校验失败：${error.message}`);
      continue;
    }
    const probe = await probeModel(item.key, models[0]);
    if (!probe.ok) {
      if (probe.status === 429) {
        console.log(`key ${mask(item.key)} 目录通过，实调撞滚动配额 429（配额窗口内），仍入库`);
        item.quotaLimitedAtImport = true;
      } else {
        console.error(`key ${mask(item.key)} 模型调用失败（HTTP ${probe.status}）：${probe.err ?? "空响应"}`);
        continue;
      }
    } else if (probe.quotaWarn) {
      console.log(`key ${mask(item.key)} 实调返回 429 但重试后拿到正文`);
    }
    validated.push({ ...item, ids });
    console.log(`key ${mask(item.key)} 校验通过（目录 ${ids.length} 个模型${probe.ok ? `，实调返回 "${String(probe.content).slice(0, 16)}"` : ""}）`);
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
  let mine = allAccounts.filter((item) => String(item.provider) === providerId);
  let added = 0;
  for (const item of validated) {
    if (created && item === validated[0]) {
      ledger[item.fp] = { at: new Date().toISOString(), note: "provider 创建时随账号落库" };
      console.log(`key ${mask(item.key)} 已随 provider 创建落库为账号，跳过重复添加`);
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
    ledger[item.fp] = { at: new Date().toISOString(), accountId: res.body?.account?.id ?? null };
    added += 1;
    console.log(`key ${mask(item.key)} 已入池为账号 ${res.body?.account?.id ?? name}`);
  }
  writeLedger(ledger);

  // ⑤ 回读确认凭据真的落库（200 不等于挂上了 key）
  const after = await engine("/api/accounts");
  const afterMine = (after.body?.accounts ?? after.body?.data?.accounts ?? [])
    .filter((item) => String(item.provider) === providerId);
  const withCred = afterMine.filter((item) => item.hasApiKey === true || item.hasCredentials === true);
  const noCred = afterMine.filter((item) => item.hasApiKey !== true && item.hasCredentials !== true);

  // ⑥ 经引擎真调一次，确认整条链路通
  //
  // 坑：引擎 /api/models/test 永远回 HTTP 200，真实结果在 body.data 里
  // （success / status / error）。只看 HTTP 码会把 429 误报成「实调成功」。
  const test = await engine("/api/models/test", {
    method: "POST",
    body: JSON.stringify({ provider: providerId, model: wanted[0], prompt: "只回复两个字：可用" }),
  });
  const testProbe = test.body?.data ?? test.body ?? {};
  const innerOk = testProbe.success === true && Number(testProbe.status ?? 200) < 400;
  const quotaHit = Number(testProbe.status ?? 0) === 429 || /rolling token quota/i.test(String(testProbe.error ?? ""));
  console.log(
    `引擎实调 ${wanted[0]}：${innerOk ? `成功（${testProbe.duration_ms ?? "?"}ms，账号 ${testProbe.account_name ?? "?"}）`
      : quotaHit ? `链路已通，上游回 429 滚动配额（attempts=${testProbe.attempts ?? "?"}，窗口恢复前该池会 failover）`
      : `失败 inner=${testProbe.status ?? "?"} HTTP=${test.status} ${String(testProbe.error ?? JSON.stringify(test.body)).slice(0, 180)}`}`,
  );

  console.log(
    `\n✅ fortytwo 托管状态：\n` +
      `  提供商：${PROVIDER_NAME}（${providerId}）\n` +
      `  账号数：${afterMine.length}（带凭据 ${withCred.length}，无凭据 ${noCred.length}，本次新增 ${added}）\n` +
      `  模型：${wanted.join(", ")}\n` +
      `  别名：pool/${mappings.map((m) => m.alias).join(", pool/")}\n` +
      (noCred.length ? `  ⚠️ 无凭据账号：${noCred.map((i) => i.name || i.id).join(", ")}\n` : "") +
      `  台账：${LEDGER_FILE}`,
  );
  return noCred.length === 0 && (innerOk || quotaHit) ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
