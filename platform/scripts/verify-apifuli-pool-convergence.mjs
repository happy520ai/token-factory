// apifuli 号池收敛验收：验证「引擎别名 / 网关目录 / ZCode 四处清单」三侧一致，
// 且失效 key 已剔除、硬失效账号保持停用。
//
// 用法：node platform/scripts/verify-apifuli-pool-convergence.mjs
// 退出码：0 全部通过；1 有断言失败。
//
// 为什么需要这个脚本：
//   上游目录会变（12-06 从 10 个缩到 3 个），网关曾仍宣称 7 个模型，
//   死别名每次要打满 4 次尝试才失败 —— 单看网关 /v1/models 无法证明
//   「别名真的对应上游活模型」，必须三侧对账。

import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const dataDir = "F:/token管理工厂/platform/data";
const engineBase = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const gatewayBase = process.env.GATEWAY_BASE || "http://127.0.0.1:8480";
const providerId = process.env.APIFULI_PROVIDER_ID || "custom-ce8a59e92a40";
const zcodeProviderConfig =
  process.env.ZCODE_PROVIDER_CONFIG || "C:/Users/Administrator/.zcode/v2/provider_config.json";
const zcodeConfig = process.env.ZCODE_CONFIG || "C:/Users/Administrator/.zcode/v2/config.json";
const keyFile = process.env.APIFULI_KEYS_FILE || "F:/apifuli-accounts/keys-1206.txt";

// 上游 2026-12-06 实测目录只有 3 个模型（上游按 group 下发模型授权）。
const EXPECTED_UPSTREAM_MODELS = ["gpt-6.1-sol", "gpt-6.2-sol", "codex-auto-review"];
const EXPECTED_ALIASES = [
  "pool/apifuli-gpt-6.1-sol",
  "pool/apifuli-gpt-6.2-sol",
  "pool/apifuli-codex-auto-review",
];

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
  const masterKey = readFileSync(`${dataDir}/master.key`, "utf8").trim();
  const db = new DatabaseSync(`${dataDir}/platform.db`, { readOnly: true });
  const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
  db.close();
  if (!row) throw new Error("platform.db 里没有 secret:agent2api_api_key");
  const [prefix, iv, tag, ct] = row.value.split(":");
  if (prefix !== "v1") throw new Error("未知的密钥信封格式");
  const dc = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(masterKey, "hex"),
    Buffer.from(iv, "base64url"),
  );
  dc.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
}

const engineKey = decryptEngineKey();
const engineHeaders = {
  authorization: `Bearer ${engineKey}`,
  "x-api-key": engineKey,
  "content-type": "application/json",
};

async function engine(path) {
  const res = await fetch(`${engineBase}${path}`, { headers: engineHeaders });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function main() {
  // ① 引擎 provider 清单
  const listed = await engine("/api/custom-providers");
  const providers = listed.body?.providers ?? listed.body?.data?.providers ?? [];
  const provider = providers.find((item) => String(item.id) === providerId);
  if (!provider) throw new Error(`引擎里找不到 provider ${providerId}`);

  const engineModels = (provider.models ?? []).filter((m) => m.enabled !== false).map((m) => m.id).sort();
  const engineAliases = (provider.mappings ?? [])
    .filter((m) => m.enabled !== false)
    .map((m) => `pool/apifuli-${m.alias.replace(/^apifuli-/, "")}`)
    .sort();

  check("引擎模型清单 == 上游实测目录", engineModels, [...EXPECTED_UPSTREAM_MODELS].sort());
  check("引擎别名清单", engineAliases, [...EXPECTED_ALIASES].sort());

  // ② 网关目录（8480）必须只剩这 3 个 apifuli 别名
  const token = readFileSync(`${dataDir}/zcode-token.txt`, "utf8").trim();
  const gw = await fetch(`${gatewayBase}/gw/v1/models`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const gwBody = await gw.json();
  const gwModels = (gwBody.data ?? gwBody.models ?? []).map((m) => m.id ?? m);
  const gwApifuli = gwModels.filter((id) => String(id).includes("apifuli")).sort();
  check("网关目录 apifuli 别名", gwApifuli, [...EXPECTED_ALIASES].sort());

  // ③ ZCode 四处清单
  const pc = JSON.parse(readFileSync(zcodeProviderConfig, "utf8"));
  const providerRule = pc.config.providerConfigRules.providerRules.find(
    (rule) => String(rule.providerId) === "coding-hub",
  );
  const personal = providerRule.config.personalModelIds.filter((m) => String(m).includes("apifuli"));
  const order = providerRule.config.modelOrder.filter((m) => String(m).includes("apifuli"));
  check("ZCode personalModelIds", personal, [...EXPECTED_ALIASES]);
  check("ZCode modelOrder 与 personalModelIds 同序", order, personal);

  const ruleIds = pc.config.modelConfigRules.providerModelRules
    .filter((r) => String(r.modelId).includes("apifuli"))
    .map((r) => r.modelId)
    .sort();
  check("ZCode providerModelRules 能力元数据", ruleIds, [...EXPECTED_ALIASES].sort());

  const zc = JSON.parse(readFileSync(zcodeConfig, "utf8"));
  const projection = Object.keys(zc.provider?.["coding-hub"]?.models ?? {}).filter((k) =>
    k.includes("apifuli"),
  );
  check("ZCode config.json 投影", projection, [...EXPECTED_ALIASES]);

  // ④ 硬失效 key 不得回到 key 文件与台账启用位
  const ledger = JSON.parse(readFileSync(`${dataDir}/apifuli-keys.json`, "utf8"));
  const hardFailed = Object.entries(ledger)
    .filter(([, entry]) => entry?.disabled === true && entry.accountId)
    .map(([, entry]) => String(entry.accountId));
  check("台账硬失效账号数（12-06 conn-check 401）", hardFailed.length, 6);

  const keyLines = readFileSync(keyFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const { createHash } = await import("node:crypto");
  const fingerprint = (key) => createHash("sha256").update(key).digest("hex").slice(0, 16);
  const stillPresent = hardFailed.filter((accountId) => {
    const entry = Object.entries(ledger).find(([, v]) => String(v.accountId) === accountId);
    if (!entry) return false;
    return keyLines.includes(entry[0]);
  });
  // 台账键是指纹，key 文件是明文，两者不可直接比对 —— 改为核对指纹集合。
  const keyFingerprints = new Set(keyLines.map(fingerprint));
  const revived = hardFailed.filter((accountId) => {
    const entry = Object.entries(ledger).find(([, v]) => String(v.accountId) === accountId);
    return entry ? keyFingerprints.has(entry[0]) : false;
  });
  check("失效 key 未回到 key 文件", revived, []);
  void stillPresent;

  // ⑤ 硬失效账号在引擎里必须保持停用
  const accountsRes = await engine("/api/accounts");
  const accounts = accountsRes.body?.accounts ?? accountsRes.body?.data?.accounts ?? [];
  const mine = accounts.filter((a) => String(a.provider) === providerId);
  const stillEnabled = hardFailed.filter((id) => {
    const acc = mine.find((a) => String(a.id) === id);
    return acc && acc.enabled !== false;
  });
  check("硬失效账号保持停用", stillEnabled, []);

  const enabledCount = mine.filter((a) => a.enabled !== false).length;
  console.log(`\n池内账号：${mine.length}（启用 ${enabledCount}，停用 ${mine.length - enabledCount}）`);
  console.log(`key 文件：${keyLines.length} 把`);

  if (failures.length) {
    console.error(`\n✗ ${failures.length} 项断言失败：${failures.join("、")}`);
    return 1;
  }
  console.log("\n✓ 全部通过：别名/目录/清单三侧一致，失效 key 已剔除且不会被守卫复活。");
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
