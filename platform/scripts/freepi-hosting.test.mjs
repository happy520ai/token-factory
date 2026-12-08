// free-pi 托管回归（纯 ESM，node --test，不依赖 tsx）
//
// 覆盖：托管落地的静态契约——
//   ① 引擎 kv `customProviders` 里 freepi 家的协议与固定头
//      （注意：GET /api/custom-providers 的读侧不回显 headers，实测恒为 {}，
//        持久层才是事实来源，故这里直读 agent2api.db）
//   ② 模型清单与 freepi-* 独占别名（alias 不带 pool/ 前缀，网关自动加命名空间，ADR-029）
//   ③ 账号带凭据（读 GET /api/accounts 的 data.accounts）
//   ④ 8480 网关目录已发布 pool/freepi-* 三款（连不上则跳过）
// 真实推理探活不进回归（烧每日额度）；手动探活用 scripts/onboard-freepi.mjs 或引擎 /api/models/test。
// free-pi 托管回归（纯 ESM，node --test，不依赖 tsx）
//
// 覆盖：托管落地的静态契约——
//   ① 引擎 kv `customProviders` 里 freepi 家的协议与固定头
//      （注意：GET /api/custom-providers 的读侧不回显 headers，实测恒为 {}，
//        持久层才是事实来源，故这里直读 agent2api.db）
//   ② 模型清单与 freepi-* 独占别名（alias 不带 pool/ 前缀，网关自动加命名空间，ADR-029）
//   ③ 账号带凭据（读 GET /api/accounts 的 data.accounts）
//   ④ 8480 网关目录已发布 pool/freepi-* 三款（连不上则跳过）
// 真实推理探活不进回归（烧每日额度）；手动探活用 scripts/onboard-freepi.mjs 或引擎 /api/models/test。
import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const GATEWAY_BASE = process.env.GATEWAY_BASE || "http://127.0.0.1:8480";
const DATA_DIR = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_DB = process.env.ENGINE_DB || `${DATA_DIR}/engines/agent2api/agent2api.db`;
const UPSTREAM = "https://api.freepi.ai/v1";
const PROVIDER_ID = "custom-d63ac9878c1f";
const EXPECT_MODELS = ["particle", "deepseek-v4.1-flash", "glm-5.3-flash"];

async function fetchJson(url, init = {}, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = null; }
    return { status: res.status, body };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function providerFromDb() {
  const db = new DatabaseSync(ENGINE_DB, { readOnly: true });
  try {
    const row = db.prepare("select value from kv where key = 'customProviders'").get();
    if (!row) return null;
    return (JSON.parse(row.value) ?? []).find((p) => p.baseUrl === UPSTREAM || p.id === PROVIDER_ID) ?? null;
  } finally {
    db.close();
  }
}

test("freepi provider 契约：协议、固定头、模型与别名", () => {
  let provider;
  try { provider = providerFromDb(); } catch { return; } // 库不可读时由其它用例兜底
  assert.ok(provider, "agent2api.db 里应有 freepi 提供商");
  assert.equal(provider.name, "freepi");
  assert.equal(provider.protocol, "chat_completions");
  assert.equal(provider.enabled, true);
  // 上游 CLI 契约三件套：会话绑定 + 客户端版本 + 免广告上下文
  assert.equal(provider.headers?.["x-ad-context"], "none");
  assert.match(String(provider.headers?.["x-client-version"] || ""), /^\d+\.\d+\.\d+$/);
  assert.match(String(provider.headers?.["x-session-id"] || ""), /^[0-9a-f-]{36}$/);

  const modelIds = (provider.models ?? []).map((m) => m.id).sort();
  assert.deepEqual(modelIds, [...EXPECT_MODELS].sort());
  for (const id of EXPECT_MODELS) {
    const mapping = (provider.mappings ?? []).find((m) => m.alias === `freepi-${id}`);
    assert.ok(mapping, `缺别名 freepi-${id}`);
    assert.equal(mapping.target, id);
    assert.ok(!mapping.alias.startsWith("pool/"), "alias 不能带 pool/ 前缀（ADR-029）");
  }
});

test("freepi 账号带凭据", async (t) => {
  const res = await fetchJson("http://127.0.0.1:3065/api/accounts", { headers: engineAuth(t) });
  if (!res || res.status !== 200) { t.skip("引擎 3065 不在线或密钥不可读"); return; }
  const accounts = (res.body?.data?.accounts ?? []).filter((a) => String(a.provider) === PROVIDER_ID);
  assert.ok(accounts.length >= 1, "至少 1 个 freepi 账号");
  for (const a of accounts) {
    assert.ok(a.hasApiKey === true || a.hasCredentials === true, `账号 ${a.name || a.id} 无凭据`);
  }
});

test("8480 网关已发布 pool/freepi-* 目录", async (t) => {
  let adminToken = "";
  try { adminToken = readFileSync(`${DATA_DIR}/admin-token.txt`, "utf8").trim(); } catch { /* 匿名试一次 */ }
  const res = await fetchJson(`${GATEWAY_BASE}/api/models`, {
    headers: adminToken ? { authorization: `Bearer ${adminToken}` } : {},
  });
  if (!res || res.status !== 200) { t.skip("网关 8480 不在线或目录不可读"); return; }
  const ids = (res.body?.data ?? res.body?.models ?? []).map((m) => (typeof m === "string" ? m : m.id));
  for (const id of EXPECT_MODELS) {
    assert.ok(ids.includes(`pool/freepi-${id}`), `网关目录缺 pool/freepi-${id}`);
  }
});

// 引擎管理端密钥是 AES-256-GCM 信封，与 onboard-freepi.mjs 同一解法
function engineAuth() {
  try {
    const masterKey = readFileSync(`${DATA_DIR}/master.key`, "utf8").trim();
    const db = new DatabaseSync(`${DATA_DIR}/platform.db`, { readOnly: true });
    const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
    db.close();
    const [prefix, iv, tag, ct] = row.value.split(":");
    if (prefix !== "v1") return {};
    const dc = createDecipheriv("aes-256-gcm", Buffer.from(masterKey, "hex"), Buffer.from(iv, "base64url"));
    dc.setAuthTag(Buffer.from(tag, "base64url"));
    const key = Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
    return { authorization: `Bearer ${key}`, "x-api-key": key };
  } catch {
    return {};
  }
}
