// 每日模型目录刷新 + 冷账号唤醒
//
// 背景（都在本机实测过）：
//   · 引擎自己每小时刷一次各家上游目录，但只会用「那一家**启用**且带凭证的账号」
//     去打目录接口，取不到账号就整家 `skipped`（Agent2API
//     `core/providers/catalog_refresh.rs`）。插件类 provider 没有可用账号时，它的
//     清单就停在最后一次成功那一版。
//   · 另一类更常见的「模型用不了」是**账号被禁用**：模型清单还在（custom-* 的清单
//     是用户自己声明的），但一个可用账号都没有，路由打到它就是失败。本机现在有
//     11 家 provider 处于「账号全禁用」状态，涉及 20 个账号。
//
// 所以这个脚本做两件事：
//   1. 让控制面强制刷一遍全部家的目录；
//   2. 对「账号全禁用」的 provider 做一次带凭证探针的唤醒：先用 `POST
//      /api/models/test` **固定账号**打一次（探针记 `is_test=1`，不进账号流量），
//      答得上来才启用；启用后再验一次，仍不通就原样禁用回去。探针响应里的
//      `account_id` 必须等于点名那条账号 —— 不相等说明引擎把请求转给了别家账号，
//      那一次成功不算这条账号的证据。
//
// 为什么要脚本版：8480 是 `node --import tsx` 直接跑源码、没有 watch，内置定时
// （apps/server/src/catalog-sync.ts）要等平台重启才生效。脚本只走已有接口 +
// 只读引擎库，当场就能把「每天刷」跑起来；两边逻辑一致，同时存在也无害
// （引擎自带排期闸门，同一窗口重复刷新只会得到「沿用缓存」）。
//
// 用法：
//   node scripts/daily-model-sync.mjs                  # 刷新 + 唤醒
//   node scripts/daily-model-sync.mjs --dry-run        # 只刷新，不动账号
//   node scripts/daily-model-sync.mjs --no-revive      # 同上
//   node scripts/daily-model-sync.mjs --provider custom-48aa346d07aa   # 只试某一家
//   node scripts/daily-model-sync.mjs --no-revert      # 探针失败也保持启用
// 环境变量：PLATFORM_URL / PLATFORM_DATA_DIR / AGENT2API_PORT / MODEL_SYNC_REVIVE_LIMIT
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.PLATFORM_DATA_DIR?.trim() || resolve(scriptDir, "..", "data");
const baseUrl = (process.env.PLATFORM_URL?.trim() || "http://127.0.0.1:8480").replace(/\/$/, "");
const engineUrl = `http://127.0.0.1:${process.env.AGENT2API_PORT ?? 3065}`;
const adminToken = readFileSync(join(dataDir, "admin-token.txt"), "utf8").trim();

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const option = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
};
const dryRun = flag("dry-run");
const revive = !dryRun && !flag("no-revive");
const revert = !flag("no-revert");
const onlyProvider = option("provider");
const reviveLimit = Math.max(1, Number(process.env.MODEL_SYNC_REVIVE_LIMIT ?? 12));

/** 引擎逐家结果里「这家没有可用的目录账号」的原文（前后端契约字符串）。 */
const NO_CATALOG_ACCOUNT = "当前没有可用的目录账号";

async function hub(path, init = {}) {
  return request(baseUrl + path, {
    ...init,
    headers: { authorization: `Bearer ${adminToken}`, ...(init.headers ?? {}) },
    timeoutMs: init.timeoutMs ?? 180_000,
  });
}

async function engine(path, init = {}) {
  const key = await engineApiKey();
  return request(`${engineUrl}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${key}`, "x-api-key": key, ...(init.headers ?? {}) },
    timeoutMs: init.timeoutMs ?? 90_000,
  });
}

async function request(url, { timeoutMs = 60_000, ...init }) {
  const response = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { raw: text.slice(0, 300) };
  }
  if (!response.ok) {
    throw new Error(`${new URL(url).pathname} → HTTP ${response.status}: ${payload.error ?? payload.raw ?? ""}`);
  }
  return payload.data ?? payload;
}

/** 引擎 API key：控制面用 master.key 加密存在 platform.db 的 kv 里。 */
async function engineApiKey() {
  const envelope = await readKv("platform.db", "secret:agent2api_api_key");
  if (!envelope) throw new Error("platform.db 里没有 secret:agent2api_api_key");
  const [prefix, iv, tag, ciphertext] = envelope.split(":");
  if (prefix !== "v1") throw new Error("不支持的密钥封装格式");
  const key = readFileSync(join(dataDir, "master.key"), "utf8").trim();
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "hex"), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

async function withDb(file, run) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dataDir, file), { readOnly: true });
  try {
    return run(db);
  } finally {
    db.close();
  }
}

async function readKv(file, key) {
  return withDb(file, (db) => {
    const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
    return row ? String(row.value) : null;
  });
}

function providerRows(result) {
  return Array.isArray(result?.results) ? result.results : [];
}

function summarize(result) {
  const counts = { refreshed: 0, skipped: 0, failed: 0 };
  for (const row of providerRows(result)) {
    if (row.status in counts) counts[row.status] += 1;
  }
  // 控制面的刷新接口只回条数（`total`），引擎原始响应才带 `models` 数组
  const models = Array.isArray(result?.models) ? result.models.length : Number(result?.total ?? 0);
  const gaps = providerRows(result)
    .filter((row) => row.status === "skipped" && String(row.message ?? "").includes(NO_CATALOG_ACCOUNT))
    .map((row) => String(row.provider));
  return { ...counts, models, gaps };
}

async function main() {
  const startedAt = Date.now();
  const report = { at: new Date(startedAt).toISOString(), dryRun, revive, catalog: null, revival: [], notes: [], error: null };

  // ① 目录刷新
  const refreshed = await hub("/api/agent2api/models/refresh", { method: "POST", body: "{}" });
  report.catalog = summarize(refreshed);
  console.log(
    `目录刷新：成功 ${report.catalog.refreshed}、跳过 ${report.catalog.skipped}、失败 ${report.catalog.failed}，`
      + `清单 ${report.catalog.models} 条；无目录账号的家 ${report.catalog.gaps.length} 家`,
  );

  // ② 冷账号唤醒：目标是「账号全禁用」的 provider（不是插件目录刷不到的那批）
  if (revive) {
    const dead = await starvedProviders();
    const targets = (onlyProvider ? dead.filter((row) => row.provider === onlyProvider) : dead).slice(0, reviveLimit);
    console.log(`账号全禁用的家：${dead.length} 家，本轮试 ${targets.length} 家`);
    if (dead.length > targets.length && !onlyProvider) {
      report.notes.push(`只试了前 ${reviveLimit} 家，其余留到下一轮`);
    }
    for (const target of targets) {
      report.revival.push(await reviveProvider(target));
    }
  } else if (dryRun) {
    report.notes.push("dry-run：未改动任何账号");
  }

  report.durationMs = Date.now() - startedAt;
  const revived = report.revival.filter((row) => row.outcome === "revived").length;
  const reverted = report.revival.filter((row) => row.outcome === "reverted").length;
  report.summary = `清单 ${report.catalog?.models ?? 0} 条；唤醒 ${revived} 家、探针不通回滚 ${reverted} 家`;
  writeFileSync(join(dataDir, "logs", "model-sync-report.json"), JSON.stringify(report, null, 2), "utf8");
  appendFileSync(
    join(dataDir, "logs", "model-sync.log"),
    `${report.at}\t${report.summary}\t${report.error ?? ""}\n`,
    "utf8",
  );
  console.log(`完成：${report.summary}（耗时 ${(report.durationMs / 1000).toFixed(1)}s）`);
}

/** provider → 一个可用于探针的模型名（自定义清单里第一个启用的）。 */
async function modelOfProvider(provider) {
  const declared = await readKv("engines/agent2api/agent2api.db", "customProviders");
  if (declared) {
    try {
      const list = JSON.parse(declared);
      const entry = (Array.isArray(list) ? list : []).find((item) => item?.id === provider);
      const model = (entry?.models ?? []).find((item) => item?.enabled !== false && item?.id);
      if (model) return String(model.id);
    } catch {
      // 清单读不成再走引擎目录
    }
  }
  return null;
}

async function engineModelsOf(provider) {
  const listed = await engine("/v1/models", { timeoutMs: 30_000 });
  const rows = Array.isArray(listed?.data) ? listed.data : [];
  const hit = rows.find((row) => String(row.provider ?? row.owned_by ?? "") === provider);
  return hit ? String(hit.id ?? "") : "";
}

/** 一个账号都没有启用的 provider，连带它最近加入的禁用账号。 */
async function starvedProviders() {
  return withDb("engines/agent2api/agent2api.db", (db) => {
    const rows = db
      .prepare(
        "SELECT provider, SUM(CASE WHEN enabled = 0 THEN 1 ELSE 0 END) AS disabled, "
          + "MAX(CASE WHEN enabled = 0 THEN added_at ELSE 0 END) AS newest "
          + "FROM accounts GROUP BY provider HAVING SUM(enabled) = 0 AND disabled > 0 ORDER BY disabled DESC",
      )
      .all();
    return rows.map((row) => ({ provider: String(row.provider), disabled: Number(row.disabled) }));
  });
}

async function disabledAccountOf(provider) {
  return withDb("engines/agent2api/agent2api.db", (db) => {
    const row = db
      .prepare("SELECT id, data FROM accounts WHERE provider = ? AND enabled = 0 ORDER BY added_at DESC LIMIT 1")
      .all(provider)[0];
    if (!row) return null;
    let name = String(row.id);
    try {
      const parsed = JSON.parse(String(row.data ?? "{}"));
      name = String(parsed.nickname ?? parsed.name ?? row.id);
    } catch {
      // data 不是 JSON 就用 id
    }
    return { id: String(row.id), name };
  });
}

/**
 * 唤醒一家：禁用态先点名探针（引擎可能转给别人，故比对 account_id）；
 * 证据不足才临时启用重测；仍不通就禁用回去。
 */
async function reviveProvider(target) {
  const account = await disabledAccountOf(target.provider);
  const base = { provider: target.provider, accountId: account?.id ?? "", accountName: account?.name ?? "" };
  if (!account) return { ...base, outcome: "no-candidate", detail: "该家没有禁用账号（从未导入或已删除）" };

  const model = (await modelOfProvider(target.provider)) || (await engineModelsOf(target.provider));
  if (!model) return { ...base, outcome: "no-model", detail: "目录里没有该家的模型，无法探针" };

  const first = await probe(target.provider, model, account.id);
  if (first.answered) return { ...base, model, outcome: "revived", category: "ok", detail: `禁用态探针即通过（${first.detail}）` };

  try {
    await hub(`/api/agent2api/accounts/${encodeURIComponent(account.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: true }),
      timeoutMs: 30_000,
    });
  } catch (error) {
    return { ...base, model, outcome: "enable-failed", category: "unknown", detail: error.message };
  }
  const second = await probe(target.provider, model, account.id);
  if (second.answered) {
    console.log(`唤醒成功：${target.provider} / ${account.name} → ${model} 可用`);
    return { ...base, model, outcome: "revived", category: "ok", detail: `启用后探针通过（${second.detail}）` };
  }
  if (second.category === "egress") {
    console.log(`出口不通（非账号坏）：${target.provider} / ${account.name} ← ${second.detail}`);
  }
  if (revert) {
    try {
      await hub(`/api/agent2api/accounts/${encodeURIComponent(account.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
        timeoutMs: 30_000,
      });
      console.log(`探针不通已回滚：${target.provider} / ${account.name}（${second.detail}）`);
      return { ...base, model, outcome: "reverted", category: second.category, detail: second.detail };
    } catch (error) {
      return { ...base, model, outcome: "revert-failed", category: second.category, detail: error.message };
    }
  }
  return { ...base, model, outcome: "kept", category: second.category, detail: `探针不通但按 --no-revert 保持启用（${second.detail}）` };
}

/** 固定账号打一次；只有「成功 + 实际由该账号承载」才算证据。 */
async function probe(provider, model, accountId) {
  try {
    const result = await engine("/api/models/test", {
      method: "POST",
      body: JSON.stringify({ provider, model, account_id: accountId, prompt: "只回复两个字：可用" }),
      timeoutMs: 120_000,
    });
    const served = String(result.account_id ?? "");
    const answered = result.success === true && served === accountId;
    const errorText = typeof result.error === "string" ? result.error : result.error ? JSON.stringify(result.error) : "";
    const detail = `HTTP ${result.status ?? "?"}${served && served !== accountId ? ` 实际由 ${served} 承载` : ""}${
      errorText ? ` ${errorText}` : ""
    }`;
    return { answered, detail, category: answered ? "ok" : classifyProbe(errorText, result.status) };
  } catch (error) {
    return { answered: false, detail: error.message, category: classifyProbe(error.message) };
  }
}

/**
 * 探针不通的原因分类：`egress` = 本机出口/代理不通（v2rayN 没开就是这样），
 * 不是账号坏；`credential` = 凭证/余额/权限；`upstream` = 上游 5xx。
 * 混在一起就会把「代理没开」误记成「这批账号都死了」。
 */
function classifyProbe(errorText, status) {
  const haystack = `${errorText ?? ""} ${status ?? ""}`.toLowerCase();
  if (/401|402|403|unauthorized|forbidden|invalid (api )?key|blocked|余额|quota/.test(haystack)) return "credential";
  if (/tunnel error|tcp connect error|dns error|connection refused|10061|11001|proxy|经代理|直连|econnrefused|fetch failed/.test(haystack)) return "egress";
  if (/5\d\d|timeout|timed out/.test(haystack)) return "upstream";
  return "unknown";
}

main().catch((error) => {
  console.error(`模型目录同步失败：${error.message}`);
  try {
    appendFileSync(join(dataDir, "logs", "model-sync.log"), `${new Date().toISOString()}\t失败\t${error.message}\n`, "utf8");
  } catch {
    // 日志写不进去不该掩盖真正的原因
  }
  process.exitCode = 1;
});
