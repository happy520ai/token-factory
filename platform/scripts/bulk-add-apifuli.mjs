// apifuli 批量入池：免逐把探活，直接把 key 灌成账号
//
// 用法：
//   node scripts/bulk-add-apifuli.mjs --file <key文件，一行一把>
//   node scripts/bulk-add-apifuli.mjs --key <sk-…> [--key <sk-…> …]
//
// 与 onboard-apifuli.mjs 的区别：那个脚本逐把向上游验证（每把 2 次请求）。
// 批量导入时逐把探活既慢又会制造额外请求量，无效 key 留在池里也无妨——
// rotate 撞到坏 key 会自动切下一把。所以这里只做：去重 → 建账号 → 回读凭据。
//
// 引擎 API 是扁平 apiKey（顶层），不是 fields.apiKey；那个是控制面
// POST /api/agent2api/accounts 的形态，两者不通用。

import { createDecipheriv, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const PROVIDER_ID = process.env.APIFULI_PROVIDER_ID || "custom-ce8a59e92a40";
const LEDGER_FILE =
  process.env.APIFULI_LEDGER_FILE || "F:/token管理工厂/platform/data/apifuli-keys.json";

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
const headers = {
  authorization: `Bearer ${apiKey}`,
  "x-api-key": apiKey,
  "content-type": "application/json",
};

async function engine(path, init) {
  const res = await fetch(`${ENGINE_BASE}${path}`, { ...init, headers });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  return { status: res.status, body };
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

function mask(value) {
  return typeof value === "string" && value.length > 8 ? `${value.slice(0, 6)}***${value.slice(-4)}` : "***";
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

async function main() {
  const argv = process.argv.slice(2);
  let keys = collectFlagValues(argv, "key").map((v) => v.trim()).filter(Boolean);
  for (const file of collectFlagValues(argv, "file")) {
    const text = readFileSync(file, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const value = line.trim();
      if (value && !value.startsWith("#")) keys.push(value);
    }
  }
  if (keys.length === 0) {
    console.log("用法：node scripts/bulk-add-apifuli.mjs --file <key文件> | --key <sk-…>");
    return 1;
  }

  // 去重：同一批里重复的、已经在台账里的，都不重复建号。
  const ledger = readLedger();
  const unique = [];
  const seen = new Set();
  for (const key of keys) {
    const fp = fingerprint(key);
    if (seen.has(fp)) continue;
    seen.add(fp);
    unique.push({ key, fp });
  }
  const fresh = unique.filter((item) => !ledger[item.fp]);
  const skippedKnown = unique.length - fresh.length;
  console.log(`收到 ${keys.length} 把，去重后 ${unique.length} 把，台账已有 ${skippedKnown} 把，待入库 ${fresh.length} 把`);

  // 引擎侧也有 apiKey 去重，同 key 重复 POST 不会产生第二个账号。
  const existing = await engine("/api/accounts");
  const accounts = existing.body?.accounts ?? existing.body?.data?.accounts ?? [];
  const mine = accounts.filter((item) => String(item.provider) === PROVIDER_ID);
  let nameIndex = mine.length;

  let created = 0;
  let failed = 0;
  const createdIds = [];
  for (const item of fresh) {
    nameIndex += 1;
    const name = `apifuli ${nameIndex}`;
    const res = await engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({ provider: PROVIDER_ID, apiKey: item.key, name }),
    });
    if (res.status !== 200) {
      failed += 1;
      console.error(`key ${mask(item.key)} 入池失败：${res.body?.error || `HTTP ${res.status}`}`);
      continue;
    }
    const account = res.body?.account ?? res.body?.data?.account ?? {};
    const id = account.id ?? null;
    ledger[item.fp] = { at: new Date().toISOString(), accountId: id };
    created += 1;
    if (id) createdIds.push(id);
    if (created % 10 === 0) console.log(`已建 ${created}/${fresh.length} 个账号`);
  }
  writeLedger(ledger);

  // 回读确认凭据真的落库（接口返回 200 不等于 key 挂上了）。
  const after = await engine("/api/accounts");
  const afterAccounts = after.body?.accounts ?? after.body?.data?.accounts ?? [];
  const afterMine = afterAccounts.filter((item) => String(item.provider) === PROVIDER_ID);
  const withCredentials = afterMine.filter((item) => item.hasApiKey === true || item.hasCredentials === true);
  const credentialLess = afterMine.filter((item) => item.hasApiKey !== true && item.hasCredentials !== true);

  console.log(`\n入池完成：新建 ${created} 个，失败 ${failed} 个`);
  console.log(`apifuli 账号总数：${afterMine.length}（带凭据 ${withCredentials.length}，无凭据 ${credentialLess.length}）`);
  if (credentialLess.length) {
    console.log(`⚠️ 无凭据账号：${credentialLess.map((item) => item.name || item.id).join(", ")}`);
  }
  console.log(`本次新建账号 ID 列表已记入台账 ${LEDGER_FILE}`);
  return failed > 0 || credentialLess.length > 0 ? 1 : 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
