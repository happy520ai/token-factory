#!/usr/bin/env node
// provider 健康巡检：判断库里每个 provider 是否真的还能用。
//
// 为什么需要核对 requests 表、而不是只看 HTTP 200：
//   引擎开了跨 provider 兜底（retryCrossProviderCount）。实测探测 Gonka Broker 的
//   `zai-org/GLM-5.3-Flash` 时，上游 Gonka 挂了，请求被 custom-c01ce67eb0bd 接手并
//   返回 200（attempts=3）。只看状态码会把一个从未成功过的 provider 判成「可用」。
//   所以这里以 `requests.provider` 是否等于目标 provider 为准。
//
// 判定口径（每 provider 一个代表模型，真实发一次最小请求）：
//   ok        目标 provider 自己返回 200
//   fallback  目标 provider 没成功，但别的 provider 兜底返回了 200 → 目标实际不可用
//   fail      全部失败
//   no-model  该 provider 在模型目录里没有模型，无从探测
//
// 用法：
//   node scripts/provider-health.mjs              # 巡检全部 provider
//   node scripts/provider-health.mjs --dry-run    # 只列出将探测什么，不发请求
//   node scripts/provider-health.mjs --provider=custom-a7a2450fd28b
//   node scripts/provider-health.mjs --quiet      # 只输出失败项
//
// 结果：data/logs/provider-health.log（每次追加）+ data/provider-health.json（最新快照）
// 退出码：0 全部 ok；1 有 fail/fallback；2 运行错误（如平台未启动）

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = process.env.PLATFORM_DATA_DIR || join(ROOT, "data");
const LOG_FILE = join(DATA, "logs", "provider-health.log");
const SNAPSHOT = join(DATA, "provider-health.json");
const DB_FILE = join(DATA, "engines", "agent2api", "agent2api.db");
const PLATFORM = process.env.PLATFORM_BASE || "http://127.0.0.1:8480";

const ARGV = process.argv.slice(2);
const has = (flag) => ARGV.includes("--" + flag);
const val = (name) => {
  const eq = ARGV.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : null;
};
const DRY_RUN = has("dry-run");
const QUIET = has("quiet");
const ONLY = val("provider");
const LIMIT = Number(val("limit") ?? 0); // >0 时只探测前 N 个（模型多的优先），用于快速抽查
const PROBE_TIMEOUT_MS = Number(val("timeout") ?? 90_000);

const log = (...a) => {
  if (!QUIET) console.log("[" + new Date().toLocaleTimeString("zh-CN") + "]", ...a);
};

function appendLog(line) {
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    // 日志写不进去不影响巡检结论
  }
}

function readToken() {
  for (const name of ["zcode-token.txt", "admin-token.txt"]) {
    const file = join(DATA, name);
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8").trim();
      if (text) return text;
    }
  }
  throw new Error(`找不到可用 token（${join(DATA, "zcode-token.txt")}）`);
}

/** 每个 provider 的代表模型：优先选名字里带 flash/mini/small/turbo 的，便宜且快。 */
function pickModel(models) {
  if (!models.length) return null;
  const cheap = /flash|mini|small|turbo|lite|nano|instant/i;
  const chat = models.filter((m) => !/embed|rerank|whisper|tts|asr|image|video|vision-ocr/i.test(m));
  const pool = chat.length ? chat : models;
  const preferred = pool.find((m) => cheap.test(m));
  return preferred ?? pool[0];
}

function openDb() {
  if (!existsSync(DB_FILE)) throw new Error(`找不到引擎数据库：${DB_FILE}`);
  return new DatabaseSync(DB_FILE, { readOnly: true });
}

/**
 * 探测单个 provider：发一次最小真实请求，再回查 requests 表确认是谁响应的。
 * 返回 { status, http, respondedBy, attempts, error, ms }
 */
async function probe(db, token, providerId, model) {
  const startedAt = Date.now();
  let http = 0;
  let bodyError = "";
  try {
    const response = await fetch(`${PLATFORM}/gw/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model, input: "OK", stream: false, max_output_tokens: 8 }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    http = response.status;
    const text = await response.text();
    if (http !== 200) {
      try {
        const parsed = JSON.parse(text);
        bodyError = String(parsed?.error?.message ?? parsed?.error ?? text).slice(0, 200);
      } catch {
        bodyError = text.slice(0, 200);
      }
    }
  } catch (error) {
    return { status: "fail", http: 0, respondedBy: "", attempts: 0, error: `请求异常: ${error.message}`, ms: Date.now() - startedAt };
  }

  // 引擎写 requests 表有短暂延迟，轮询几次再判定。
  // 注意：这个库时刻有 ZCode 自己的并发请求在写入，所以不能只按 ts 取「最新一条」
  // —— 那样会抓到别人的记录（实测把 trae 的成功请求误判成 fail）。必须用
  // model + ts 双条件锁定本次探测，且优先取 status=200 的那条。
  const shortModel = model.startsWith("pool/") ? model.slice(5) : model;
  let row = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await new Promise((r) => setTimeout(r, 500));
    row = db
      .prepare(
        "SELECT provider, status, attempts, error FROM requests WHERE ts >= ? AND (model = ? OR model = ?) ORDER BY status=200 DESC, ts DESC LIMIT 1",
      )
      .get(startedAt - 2_000, shortModel, model);
    if (row) break;
  }

  const ms = Date.now() - startedAt;
  if (!row) {
    return { status: http === 200 ? "unknown" : "fail", http, respondedBy: "", attempts: 0, error: bodyError || "requests 表无对应记录", ms };
  }
  const respondedBy = String(row.provider ?? "");
  if (respondedBy === providerId && row.status === 200) {
    return { status: "ok", http, respondedBy, attempts: row.attempts ?? 0, error: "", ms };
  }
  if (respondedBy && respondedBy !== providerId) {
    return {
      status: "fallback",
      http,
      respondedBy,
      attempts: row.attempts ?? 0,
      error: `目标未成功，被 ${respondedBy} 兜底`,
      ms,
    };
  }
  return {
    status: "fail",
    http,
    respondedBy,
    attempts: row.attempts ?? 0,
    error: String(row.error ?? bodyError ?? `上游返回 ${row.status}`).slice(0, 200),
    ms,
  };
}

async function main() {
  const token = readToken();
  const db = openDb();

  // 模型目录：优先用平台合并后的列表（与 ZCode 实际看到的一致）
  let catalog = [];
  try {
    const response = await fetch(`${PLATFORM}/gw/v1/models`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    catalog = ((await response.json()).data ?? []).filter((m) => m.id?.startsWith("pool/"));
  } catch (error) {
    throw new Error(`取模型目录失败（平台未启动？${PLATFORM}）：${error.message}`);
  }

  // 按 ownedBy 分组；账号数从库里读，用来跳过没有任何账号的 provider
  const accounts = db
    .prepare("SELECT provider, COUNT(*) AS total, SUM(CASE WHEN enabled=1 THEN 1 ELSE 0 END) AS enabled FROM accounts GROUP BY provider")
    .all();
  const accountMap = new Map(accounts.map((a) => [String(a.provider), { total: a.total, enabled: a.enabled ?? 0 }]));

  const byProvider = new Map();
  for (const model of catalog) {
    const owner = String(model.ownedBy ?? "");
    if (!owner) continue;
    if (!byProvider.has(owner)) byProvider.set(owner, []);
    byProvider.get(owner).push(model.id);
  }

  const targets = [...byProvider.entries()]
    .filter(([id]) => (ONLY ? id === ONLY : true))
    .map(([id, models]) => ({
      id,
      model: pickModel(models),
      modelCount: models.length,
      accounts: accountMap.get(id) ?? { total: 0, enabled: 0 },
    }))
    .sort((a, b) => b.modelCount - a.modelCount);

  if (LIMIT > 0) targets.splice(LIMIT);

  if (!targets.length) {
    console.log(ONLY ? `没有找到 provider：${ONLY}` : "模型目录里没有可探测的 provider");
    return 2;
  }

  if (DRY_RUN) {
    console.log(`将探测 ${targets.length} 个 provider（dry-run，不发请求）：`);
    for (const t of targets) {
      console.log(`  ${t.id.padEnd(24)} 账号 ${t.accounts.enabled}/${t.accounts.total} 模型 ${String(t.modelCount).padStart(4)}  代表模型 ${t.model}`);
    }
    return 0;
  }

  log(`开始巡检 ${targets.length} 个 provider（每个发一次真实请求）`);
  const results = [];
  for (const target of targets) {
    if (!target.model) {
      results.push({ ...target, status: "no-model", http: 0, respondedBy: "", attempts: 0, error: "该 provider 没有模型", ms: 0 });
      if (!QUIET) console.log(`  ⚪ ${target.id.padEnd(24)} 无模型可探测`);
      continue;
    }
    const outcome = await probe(db, token, target.id, target.model);
    const record = { ...target, ...outcome };
    results.push(record);
    const icon = outcome.status === "ok" ? "✅" : outcome.status === "fallback" ? "🟡" : outcome.status === "unknown" ? "⚪" : "❌";
    const detail = outcome.status === "ok" ? `${outcome.ms}ms` : `${outcome.error}（${outcome.ms}ms）`;
    if (!QUIET || outcome.status !== "ok") {
      console.log(`  ${icon} ${target.id.padEnd(24)} ${String(outcome.http || "-").padStart(3)} ${detail}`);
    }
    appendLog(`${outcome.status.toUpperCase()} ${target.id} model=${target.model} http=${outcome.http} by=${outcome.respondedBy || "-"} attempts=${outcome.attempts} ${outcome.error}`);
  }

  const summary = {
    checkedAt: new Date().toISOString(),
    platform: PLATFORM,
    total: results.length,
    ok: results.filter((r) => r.status === "ok").length,
    fallback: results.filter((r) => r.status === "fallback").length,
    fail: results.filter((r) => r.status === "fail").length,
    unknown: results.filter((r) => r.status === "unknown").length,
    noModel: results.filter((r) => r.status === "no-model").length,
    results,
  };
  mkdirSync(dirname(SNAPSHOT), { recursive: true });
  writeFileSync(SNAPSHOT, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

  log(`巡检完成：ok ${summary.ok} / fallback ${summary.fallback} / fail ${summary.fail} / unknown ${summary.unknown} / 无模型 ${summary.noModel}`);
  appendLog(`SUMMARY ok=${summary.ok} fallback=${summary.fallback} fail=${summary.fail} unknown=${summary.unknown} no-model=${summary.noModel} total=${summary.total}`);
  log(`快照 -> ${SNAPSHOT}`);

  return summary.ok === summary.total ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    appendLog(`ERROR ${error.message}`);
    process.exitCode = 2;
  });
