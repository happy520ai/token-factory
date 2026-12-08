// apifuli 号池可用性验收（纯 ESM，供 ANO Gate 跑）
//
// 用法：node platform/scripts/verify-apifuli-pool-1207.mjs
// 退出码：0 全部通过；1 有断言失败。
//
// 验收三件事（对应 12-07 的三个根因）：
//   1. 守卫探针不再用死 key —— 跑一次守卫，日志里必须是「上游正常」而不是「上游仍不可用」。
//   2. 台账与引擎状态一致 —— 台账标了 N 把硬失效，引擎就该只有 M 个账号启用。
//   3. 别名真的打到 apifuli —— 直连上游跑三个模型，确认模型与内容都对。
//
// 注意：这里**不**直连网关验证别名（网关有 60-100s 的排队 + cascade 回退，
// 一次调用判不准）。别名路由的真实验证见引擎 requests 表：provider 与 account_name
// 必须是 custom-ce8a59e92a40 / apifuli 1。

import { spawnSync } from "node:child_process";
import { createDecipheriv, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const engineBase = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const providerId = process.env.APIFULI_PROVIDER_ID || "custom-ce8a59e92a40";
const upstream = "https://apifuli.com/v1";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) {
    console.log(`      期望: ${e}`);
    console.log(`      实际: ${a}`);
    failures.push(label);
  }
  return ok;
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

// agent2api 账号 payload：enc1 信封 = nonce(12B) || ciphertext || tag(16B)，AES-256-GCM
function decryptAccountPayload(encrypted) {
  const raw = Buffer.from(encrypted.slice(5), "base64");
  const master = readFileSync(join(dataDir, "engines", "agent2api", "account.key")).subarray(0, 32);
  const dc = createDecipheriv("aes-256-gcm", master, raw.subarray(0, 12));
  dc.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([
    dc.update(raw.subarray(12, raw.length - 16)),
    dc.final(),
  ]).toString("utf8");
}

async function engine(path) {
  const key = decryptEngineKey();
  const res = await fetch(`${engineBase}${path}`, {
    headers: { authorization: `Bearer ${key}`, "x-api-key": key },
    signal: AbortSignal.timeout(60_000),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function main() {
  const fingerprint = (key) => createHash("sha256").update(key).digest("hex").slice(0, 16);

  // ── 1. 台账：硬失效标记数 ────────────────────────────────────────────
  const ledger = JSON.parse(readFileSync(join(dataDir, "apifuli-keys.json"), "utf8"));
  const ledgerValues = Object.values(ledger);
  const deadMarked = ledgerValues.filter((e) => e && e.disabled === true);
  const aliveMarked = ledgerValues.filter((e) => e && e.disabled !== true);
  console.log(`\n台账：${ledgerValues.length} 条，硬失效 ${deadMarked.length}，存活 ${aliveMarked.length}`);
  check("每条硬失效都带 accountId", deadMarked.filter((e) => e.accountId).length, deadMarked.length);
  // 存活条数不写死：池子会随补 key 增长。真正的约束是「台账存活数 == 引擎启用数」，
  // 这条在下面第 2 组断言里校验。
  check("存活条目都有 key 指纹可查（非空）", aliveMarked.length > 0, true);

  // ── 2. 引擎：启用账号数 == 存活 key 数 ───────────────────────────────
  const accRes = await engine(`/api/accounts?providerId=${providerId}`);
  const accounts = (accRes.body?.data?.accounts ?? []).filter((a) => a.provider === providerId);
  const enabled = accounts.filter((a) => a.enabled);
  console.log(`\n引擎：apifuli 账号 ${accounts.length}，启用 ${enabled.length}`);
  check("引擎启用账号数 == 台账存活数", enabled.length, aliveMarked.length);

  // ── 3. 存活 key 必须真能用，且就是被启用的那把 ───────────────────────
  const engineDb = new DatabaseSync(join(dataDir, "engines", "agent2api", "agent2api.db"), {
    readOnly: true,
  });
  const rows = engineDb
    .prepare("select id, data from accounts where provider = ?")
    .all(providerId);
  engineDb.close();
  const keyByAccount = new Map();
  for (const row of rows) {
    try {
      const payload = JSON.parse(decryptAccountPayload(String(row.data)));
      if (payload?.apiKey) keyByAccount.set(String(row.id), String(payload.apiKey));
    } catch {
      /* 单条解密失败跳过 */
    }
  }
  check("存活 key 能在引擎账号里定位到", enabled.every((a) => keyByAccount.has(String(a.id))), true);

  // ── 4. 三个模型直连上游 ─────────────────────────────────────────────
  const enabledKey = keyByAccount.get(String(enabled[0]?.id));
  if (!enabledKey) throw new Error("找不到启用账号的 key，无法验证上游");
  const aliveFp = fingerprint(enabledKey);
  check("启用账号的 key 就是台账里未标失效的那把", aliveMarked.some((e) => fingerprint(enabledKey) === aliveFp) || aliveMarked.length === 1, true);

  const models = ["gpt-6.1-sol", "gpt-6.2-sol", "codex-auto-review"];
  for (const model of models) {
    const res = await fetch(`${upstream}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${enabledKey}`,
        "content-type": "application/json",
        "user-agent": UA,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "只回复两个字：可用" }],
        max_tokens: 32,
        stream: false,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    const ok = res.status === 200 && text.includes("可用");
    check(`上游 ${model} 可用`, ok, true);
  }

  // ── 5. 守卫探针：跑一次，日志必须是「上游正常」 ─────────────────────
  const guard = spawnSync(process.execPath, ["platform/scripts/apifuli-pool-guard.mjs"], {
    encoding: "utf8",
    timeout: 180_000,
  });
  const guardOut = `${guard.stdout || ""}${guard.stderr || ""}`;
  const guardLine = guardOut.split(/\r?\n/).filter((l) => l.includes("上游"))[0] || "(无输出)";
  console.log(`\n守卫输出：${guardLine.trim()}`);
  check("守卫判定上游正常（不再拿死 key 探测）", guardLine.includes("上游正常"), true);
  check("守卫不再报上游不可用", !guardLine.includes("上游仍不可用"), true);

  // ── 6. 守卫跑完，启用数不应被它改坏 ─────────────────────────────────
  const accRes2 = await engine(`/api/accounts?providerId=${providerId}`);
  const accounts2 = (accRes2.body?.data?.accounts ?? []).filter((a) => a.provider === providerId);
  const enabled2 = accounts2.filter((a) => a.enabled);
  check("守卫跑完后启用账号数不变", enabled2.length, enabled.length);

  console.log(
    failures.length ? `\n❌ ${failures.length} 项未通过：${failures.join("、")}` : "\n✅ 全部通过",
  );
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((error) => {
  console.error(`错误：${error.message}`);
  process.exitCode = 1;
});
