// apifuli 号池探针守卫：上游宕机时保持账号停用（请求快速失败），
// 上游恢复后自动重新启用全部账号。
//
// 背景（2026-12-06）：apifuli 站级 503 期间，引擎对每个请求仍会顺延 3 个账号、
// 连接挂起吃满 30s connect 超时，单请求累计 100-300s，表现为「一直重试」。
// 已把 582 个账号全部停用止血；本守卫负责在恢复后把它们拉回来，避免人工盯梢。
//
// 判定：
//   - 每轮取 2 把不同位置的 key 直连上游小请求（max_tokens=8，30s 超时）。
//   - 任一成功 → 池子处于停用则全部启用（恢复即用）。
//   - 全部失败 → 池子处于启用则累计失败轮数；连续 DISABLE_AFTER 轮
//     （默认 2 轮 = 10 分钟）才停用，避免站点抖动时反复横跳。
//
// 环境变量：APIFULI_PROBE_KEYS_FILE / APIFULI_PROVIDER_ID / APIFULI_GUARD_MODEL /
//           APIFULI_GUARD_DISABLE_AFTER / APIFULI_GUARD_DRYRUN
// 停用守卫：新建空文件 data/logs/.apifuli-guard-off
import { createDecipheriv, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const PROVIDER_ID = process.env.APIFULI_PROVIDER_ID || "custom-ce8a59e92a40";
const PROBE_KEYS_FILE =
  process.env.APIFULI_PROBE_KEYS_FILE || "F:/apifuli-accounts/keys-1206.txt";
const MODEL = process.env.APIFULI_GUARD_MODEL || "gpt-6.1-sol";
const DISABLE_AFTER = Math.max(1, Number(process.env.APIFULI_GUARD_DISABLE_AFTER || "2"));
const DRYRUN = process.env.APIFULI_GUARD_DRYRUN === "1";
const LOG_FILE = join(dataDir, "logs", "apifuli-guard.log");
const STATE_FILE = join(dataDir, "apifuli-guard-state.json");
const OFF_SWITCH = join(dataDir, "logs", ".apifuli-guard-off");
const UPSTREAM = "https://apifuli.com/v1";

function log(line) {
  const text = `${new Date().toISOString()} ${line}`;
  console.log(text);
  try { appendFileSync(LOG_FILE, `${text}\n`, "utf8"); } catch { /* 日志失败不阻断判定 */ }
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

function readState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch { return {}; }
}

function writeState(state) {
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

const engineKey = decryptEngineKey();
const headers = { authorization: `Bearer ${engineKey}`, "x-api-key": engineKey, "content-type": "application/json" };

async function engine(path, init) {
  const res = await fetch(`${ENGINE_BASE}${path}`, { ...init, headers, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 200) }; }
  return { status: res.status, body };
}

// 台账里标记 disabled 的账号（401/403 等硬失效）永远不复用：
// 守卫在「整池停用后恢复」时会全量启用所有账号，若不排除这些硬失效账号，
// 它们会被立刻复活并重新开始 401 —— 那正是本次要修的问题。
// 台账：platform/data/apifuli-keys.json，条目 { accountId, disabled: true, reason }
const LEDGER_FILE = process.env.APIFULI_LEDGER_FILE || join(dataDir, "apifuli-keys.json");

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

function readDisabledAccountIds() {
  const parsed = readLedger();
  return new Set(
    Object.values(parsed)
      .filter((entry) => entry && entry.disabled === true && entry.accountId)
      .map((entry) => String(entry.accountId)),
  );
}

async function apifuliAccounts() {
  const res = await engine("/api/accounts");
  const accounts = res.body?.accounts ?? res.body?.data?.accounts ?? [];
  return accounts.filter((item) => String(item.provider) === PROVIDER_ID);
}

async function setEnabled(accounts, enabled) {
  // 启用时跳过台账标记为硬失效的账号；停用时不受此限制（整池止血要覆盖全部）。
  const disabledIds = enabled ? readDisabledAccountIds() : new Set();
  const targets = accounts.filter((item) => {
    if (disabledIds.has(String(item.id))) return false;
    return enabled ? item.enabled === false : item.enabled !== false;
  });
  let ok = 0;
  let failed = 0;
  let skipped = accounts.length - targets.length;
  for (const item of targets) {
    const res = await engine(`/api/accounts/${encodeURIComponent(item.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    });
    if (res.status === 200) ok += 1; else failed += 1;
  }
  return { targets: targets.length, ok, failed, skipped };
}

async function probe(key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  const started = Date.now();
  try {
    const res = await fetch(`${UPSTREAM}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 8, stream: false }),
      signal: controller.signal,
    });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { /* 非 JSON 视为失败 */ }
    const content = body?.choices?.[0]?.message?.content;
    return {
      ok: res.status === 200 && typeof content === "string" && content.length > 0,
      status: res.status,
      ms: Date.now() - started,
      err: res.status === 200 ? "" : String(body?.error?.message ?? "").slice(0, 60),
    };
  } catch (error) {
    return { ok: false, status: 0, ms: Date.now() - started, err: error.message.slice(0, 60) };
  } finally {
    clearTimeout(timer);
  }
}

// 探测用的 key 必须来自「引擎里真实持有、且台账未标记硬失效」的账号。
// 12-07 之前这里读的是 PROBE_KEYS_FILE 的固定两把；那批 key 在站方作废后全部 401，
// 于是守卫把「站方作废了 581 把 key」误判成「整站挂了」，
// 连仅存的那把活 key 也一起停用 —— 池子从 1/582 变成 0/582。
const ENGINE_DB = join(dataDir, "engines", "agent2api", "agent2api.db");
const ACCOUNT_KEY_FILE = join(dataDir, "engines", "agent2api", "account.key");

// agent2api 账号 payload 是 enc1 信封：nonce(12B) || ciphertext || tag(16B)，AES-256-GCM，
// 密钥是 account.key 的前 32 字节裸用（非 hex/base64）。
function decryptAccountPayload(encrypted) {
  const raw = Buffer.from(encrypted.slice(5), "base64");
  const master = readFileSync(ACCOUNT_KEY_FILE).subarray(0, 32);
  const decipher = createDecipheriv("aes-256-gcm", master, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([
    decipher.update(raw.subarray(12, raw.length - 16)),
    decipher.final(),
  ]).toString("utf8");
}

// 从引擎库里取本 provider 的账号 key；accounts 表结构：id, provider, priority, enabled, added_at, data
function readEngineAccountKeys(providerId) {
  let db;
  try {
    db = new DatabaseSync(ENGINE_DB, { readOnly: true });
    const rows = db
      .prepare("select id, data from accounts where provider = ?")
      .all(providerId);
    const out = [];
    for (const row of rows) {
      try {
        const payload = JSON.parse(decryptAccountPayload(String(row.data)));
        if (payload?.apiKey) out.push({ accountId: String(row.id), key: String(payload.apiKey) });
      } catch {
        /* 单条解密失败不影响其余 */
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* 忽略关闭异常 */
    }
  }
}

// 候选探针 key：引擎账号里未标记硬失效的全部 key，启用的优先。
// 只探活着的候选 —— 用已死 key 探测等于自己骗自己。
function pickProbeKeys(accounts) {
  const ledger = readLedger();
  const disabledIds = readDisabledAccountIds();
  const engineKeys = readEngineAccountKeys(PROVIDER_ID);
  const enabledIds = new Set(accounts.filter((a) => a.enabled !== false).map((a) => String(a.id)));

  const candidates = engineKeys
    .filter((item) => {
      if (disabledIds.has(item.accountId)) return false;
      const entry = ledger[fingerprint(item.key)];
      if (entry && entry.disabled === true) return false;
      return true;
    })
    .sort((a, b) => Number(enabledIds.has(b.accountId)) - Number(enabledIds.has(a.accountId)));

  if (candidates.length) {
    // 探针最多 3 把，间隔取样，避免只测同一把而漏判
    const step = Math.max(1, Math.floor(candidates.length / 3));
    return [candidates[0], candidates[step], candidates[step * 2]].filter(Boolean).map((c) => c.key);
  }

  // 引擎库读不到（结构变了/文件缺失）→ 退回旧的文件来源
  try {
    const keys = readFileSync(PROBE_KEYS_FILE, "utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return [keys[0], keys[Math.floor(keys.length / 2)]].filter(Boolean);
  } catch {
    return [];
  }
}

async function main() {
  if (existsSync(OFF_SWITCH)) { log("skip：守卫停用开关 .apifuli-guard-off 存在"); return; }

  const state = readState();
  const accounts = await apifuliAccounts();
  const poolEnabled = accounts.some((item) => item.enabled !== false);

  const picks = pickProbeKeys(accounts);
  if (!picks.length) { log("skip：没有可用的探针 key（引擎账号台账与密钥文件都取不到）"); return; }

  const results = [];
  for (const key of picks) results.push(await probe(key));
  const successCount = results.filter((item) => item.ok).length;
  const summary = results
    .map((item) => `HTTP${item.status}/${item.ms}ms${item.err ? ` ${item.err}` : ""}`)
    .join(" | ");

  if (successCount > 0) {
    state.failStreak = 0;
    if (!poolEnabled) {
      const outcome = DRYRUN ? { dryrun: true } : await setEnabled(accounts, true);
      log(`上游恢复（${successCount}/${results.length} 通，${summary}）→ 启用 ${outcome.targets ?? accounts.length} 个账号${outcome.dryrun ? "（dryrun 未执行）" : `，成功 ${outcome.ok} 失败 ${outcome.failed}${outcome.skipped ? ` 跳过硬失效 ${outcome.skipped}` : ""}`}`);
    } else {
      log(`上游正常（${successCount}/${results.length} 通，${summary}），池子保持启用`);
    }
  } else {
    if (poolEnabled) {
      const streak = Number(state.failStreak ?? 0) + 1;
      state.failStreak = streak;
      if (streak >= DISABLE_AFTER) {
        const outcome = DRYRUN ? { dryrun: true } : await setEnabled(accounts, false);
        state.failStreak = 0;
        log(`上游连续 ${streak} 轮全失败（${summary}）→ 停用 ${outcome.targets ?? accounts.length} 个账号${outcome.dryrun ? "（dryrun 未执行）" : `，成功 ${outcome.ok} 失败 ${outcome.failed}`}（请求改为快速失败）`);
      } else {
        log(`上游失败第 ${streak}/${DISABLE_AFTER} 轮（${summary}），暂不停用`);
      }
    } else {
      state.failStreak = 0;
      log(`上游仍不可用（${summary}），池子保持停用`);
    }
  }
  writeState(state);
}

main()
  .then((code) => { process.exitCode = code ?? 0; })
  .catch((error) => {
    log(`错误：${error.message}`);
    process.exitCode = 1;
  });
