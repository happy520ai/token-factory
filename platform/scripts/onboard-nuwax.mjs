// Nuwax 模型托管：账号会话 → AgentModel Key → Anthropic 代理 → Coding Hub 提供商。
//
// 背景（2026-12-11 实测，全部可复现）：
//   - 桌面版 savedKey / 个人 OpenApi key（targetType=OpenApi）打模型代理一律失败；
//   - 模型代理只认 /api/oauth2/model/api-key/create 签发的 AgentModel Key；
//   - 真实代理域名是 https://nuwax-api.nuwao.com（不是 agent.nuwax.com），
//     接口是 Anthropic Messages /v1/messages，OpenAI /v1/chat/completions 直接 404 Not support；
//   - 该模型清单项：id=300431，name=DeepSeek-V4.1-Flash-ali，model=deepseek-v4.1-flash-1017。
//
// 会话来源：桌面版把登录票据放在 ~/.nuwax/nuwax.db 的 settings 表
// （key = nuwax.ticket.<site>，值是一段 JWT）。脚本只读取，不打印。
// 也可用 NUWAX_TICKET 环境变量直接给。
//
// 用法：
//   node scripts/onboard-nuwax.mjs                        # 自动读桌面票据、签发新 Key、托管
//   NUWAX_MODEL_KEY=ak-... node scripts/onboard-nuwax.mjs # 用已有 Key（不新签）
//   node scripts/onboard-nuwax.mjs --verify-only          # 只验证现有凭证，不写不改

import { createDecipheriv, createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const site = (process.env.NUWAX_SITE || "https://agent.nuwax.com").replace(/\/+$/, "");
const credentialFile = process.env.PLATFORM_ACP_CREDENTIAL || join(dataDir, "nuwax-model.json");
const nuwaxDb = process.env.NUWAX_DB || join(homedir(), ".nuwax", "nuwax.db");
const PROVIDER_NAME = "Nuwax";

const argv = process.argv.slice(2);
function flag(name, fallback = "") {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--")) return argv[index + 1];
  const inline = argv.find((item) => item.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
}
const wantedModel = flag("model", "DeepSeek-V4.1-Flash-ali");
const verifyOnly = argv.includes("--verify-only");
const givenKey = (process.env.NUWAX_MODEL_KEY || "").trim();

function mask(value) {
  return typeof value === "string" && value.length > 10 ? `${value.slice(0, 6)}***${value.slice(-4)}` : "***";
}
function fingerprint(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
function trim(text, limit = 400) {
  const normalized = String(text).replace(/\s+/g, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized;
}

/** 读桌面登录票据（JWT）。只用于本机请求，不落盘、不打印。 */
function readDesktopTicket() {
  const fromEnv = (process.env.NUWAX_TICKET || "").trim();
  if (fromEnv) return fromEnv;
  if (!existsSync(nuwaxDb)) throw new Error(`找不到 ${nuwaxDb}；请先登录 Nuwax 桌面版，或设 NUWAX_TICKET`);
  const db = new DatabaseSync(nuwaxDb, { readOnly: true });
  try {
    const row = db.prepare("select value from settings where key = ?").get(`nuwax.ticket.${site}`);
    if (!row?.value) throw new Error(`nuwax.db 里没有 nuwax.ticket.${site}，请在桌面版重新登录`);
    const parsed = JSON.parse(row.value);
    const token = typeof parsed === "string" ? parsed : parsed?.value;
    if (!token || typeof token !== "string") throw new Error("票据格式不认识（缺 value）");
    const [, payload] = token.split(".");
    if (payload) {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (typeof claims.exp === "number" && claims.exp * 1000 < Date.now()) {
        throw new Error("桌面登录票据已过期，请在桌面版重新登录");
      }
    }
    return token;
  } finally {
    db.close();
  }
}

function sessionHeaders(ticket) {
  return { authorization: `Bearer ${ticket}`, cookie: `ticket=${ticket}`, "content-type": "application/json", accept: "application/json" };
}

async function api(path, ticket, init = {}) {
  const res = await fetch(`${site}${path}`, { ...init, headers: { ...sessionHeaders(ticket), ...(init.headers || {}) } });
  const text = await res.text().catch(() => "");
  let body = null;
  try { body = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, body, text };
}

function unwrap(result) {
  const body = result.body;
  if (!body) return null;
  if (body.success === false || (body.code && body.code !== "0000")) {
    throw new Error(`Nuwax 返回 ${body.code ?? result.status}：${body.message ?? trim(result.text, 200)}`);
  }
  return body.data ?? body;
}

async function pickModel(ticket) {
  const list = unwrap(await api("/api/oauth2/model/list", ticket));
  const models = (Array.isArray(list) ? list : []).map((item) => ({
    id: item.id,
    name: item.name,
    model: item.model,
    protocol: item.apiProtocol,
    maxTokens: item.maxTokens,
  }));
  if (models.length === 0) throw new Error("模型清单为空");
  const target = models.find((item) => item.name === wantedModel)
    ?? models.find((item) => item.name?.toLowerCase() === wantedModel.toLowerCase())
    ?? models.find((item) => item.name?.toLowerCase().includes(wantedModel.toLowerCase()));
  if (!target) throw new Error(`清单里没有 ${wantedModel}；可选：${models.map((m) => m.name).join(" / ")}`);
  if (String(target.protocol).toLowerCase() !== "anthropic") {
    throw new Error(`${target.name} 协议是 ${target.protocol}，本脚本只处理 Anthropic`);
  }
  return target;
}

async function mintKey(ticket, modelId) {
  const created = unwrap(await api("/api/oauth2/model/api-key/create", ticket, {
    method: "POST",
    body: JSON.stringify({ modelIds: [modelId], name: "coding-hub" }),
  }));
  const accessKey = created?.accessKey;
  if (!accessKey) throw new Error(`签发 Key 失败：${trim(JSON.stringify(created), 300)}`);
  console.log(`已签发模型 Key：${mask(accessKey)}（id=${created.id ?? "?"}，指纹 ${fingerprint(accessKey)}）`);
  return { accessKey, proxyBase: String(created.baseUrl || "").replace(/\/+$/, "") };
}

/** Anthropic wire 的 base：代理根 + /{modelId}；harness 自己再拼 /v1/messages。 */
function proxyRootFor(modelId, proxyBase) {
  const root = proxyBase || "https://nuwax-api.nuwao.com/api/proxy/model";
  return `${root}/${encodeURIComponent(String(modelId))}`;
}

async function probeAnthropic(credential) {
  const started = Date.now();
  const res = await fetch(`${credential.baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": credential.apiKey,
      authorization: `Bearer ${credential.apiKey}`,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: credential.model,
      max_tokens: 64,
      messages: [{ role: "user", content: [{ type: "text", text: "只回复两个字：可用" }] }],
    }),
  });
  const text = await res.text().catch(() => "");
  let reply = "";
  try {
    const body = JSON.parse(text);
    reply = (body?.content ?? []).filter((part) => part?.type === "text").map((part) => part.text).join("");
  } catch { /* 非 JSON */ }
  return { ok: res.ok && reply.length > 0, status: res.status, ms: Date.now() - started, reply, text };
}

function decryptEngineKey() {
  const masterKey = readFileSync(join(dataDir, "master.key"), "utf8").trim();
  const db = new DatabaseSync(join(dataDir, "platform.db"), { readOnly: true });
  try {
    const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
    if (!row) throw new Error("platform.db 里没有 secret:agent2api_api_key");
    const [prefix, iv, tag, ct] = row.value.split(":");
    if (prefix !== "v1") throw new Error("未知的密钥信封格式");
    const dc = createDecipheriv("aes-256-gcm", Buffer.from(masterKey, "hex"), Buffer.from(iv, "base64url"));
    dc.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
  } finally {
    db.close();
  }
}

async function engine(path, init) {
  const key = decryptEngineKey();
  const res = await fetch(`${ENGINE_BASE}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${key}`, "x-api-key": key, "content-type": "application/json" },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: trim(text, 200) }; }
  return { status: res.status, body };
}

async function registerProvider(credential) {
  const listed = await engine("/api/custom-providers");
  const providers = listed.body?.providers ?? listed.body?.data?.providers ?? [];
  // 引擎拼 URL 的规则已由日志确认：{baseUrl}/v1/messages，不会补模型段。
  // 所以 baseUrl 必须精确到 /api/proxy/model/<数字 modelId>；同名旧提供商 baseUrl 不对就先删后建。
  let existing = providers.find((item) => item.baseUrl === credential.baseUrl);
  const stale = providers.filter((item) => item.name === PROVIDER_NAME && item.baseUrl !== credential.baseUrl);
  for (const item of stale) {
    const removed = await engine("/api/custom-providers/remove", {
      method: "POST",
      // 引擎这边收的是 { id }，不是 { providerId }（packages/engines/src/agent2api.ts:684）。
      body: JSON.stringify({ id: String(item.id) }),
    });
    console.log(`清理 baseUrl 不对的旧提供商 ${item.id}：HTTP ${removed.status}`);
  }
  let providerId = existing ? String(existing.id) : "";
  if (!providerId) {
    const created = await engine("/api/custom-providers", {
      method: "POST",
      body: JSON.stringify({
        name: PROVIDER_NAME,
        protocol: "anthropic",
        baseUrl: credential.baseUrl,
        apiKey: credential.apiKey,
      }),
    });
    if (created.status !== 200) {
      throw new Error(`创建引擎提供商失败：${created.body?.error || `HTTP ${created.status}`}`);
    }
    const provider = created.body?.provider ?? created.body?.data?.provider ?? {};
    providerId = String(provider.id ?? "");
    if (!providerId) throw new Error("提供商已建但没返回 id");
  }
  console.log(`引擎提供商：${PROVIDER_NAME}（${providerId}）${existing ? "复用" : "新建"} ${credential.baseUrl}`);

  const alias = `nuwax-${credential.model.toLowerCase().replace(/[^a-z0-9.]+/g, "-")}`;
  const saved = await engine("/api/custom-providers/models", {
    method: "POST",
    body: JSON.stringify({
      providerId,
      models: [{ id: credential.model, enabled: true }],
      mappings: [{ alias, target: credential.model, enabled: true }],
    }),
  });
  if (saved.status !== 200) throw new Error(`登记模型失败：${saved.body?.error || `HTTP ${saved.status}`}`);
  console.log(`已登记模型 ${credential.model} → 别名 pool/${alias}`);

  const test = await engine("/api/models/test", {
    method: "POST",
    body: JSON.stringify({ provider: providerId, model: credential.model, prompt: "只回复两个字：可用" }),
  });
  const result = test.body?.data ?? test.body ?? {};
  const ok = result.success === true && Number(result.status ?? 200) < 400;
  console.log(ok
    ? `引擎实调成功（${result.duration_ms ?? "?"}ms，账号 ${result.account_name ?? "?"}）`
    : `引擎实调失败：${trim(JSON.stringify(result), 300)}`);
  return ok;
}

async function main() {
  const stored = existsSync(credentialFile) ? JSON.parse(readFileSync(credentialFile, "utf8")) : null;

  if (verifyOnly) {
    if (!stored) throw new Error(`没有凭证文件 ${credentialFile}`);
    const probe = await probeAnthropic(stored);
    console.log(`凭证验证：${probe.ok ? `通过（${probe.ms}ms，回复 "${probe.reply}"）` : `失败 HTTP ${probe.status} ${trim(probe.text, 200)}`}`);
    return probe.ok ? 0 : 1;
  }

  let credential;
  if (givenKey) {
    const ticket = readDesktopTicket();
    const target = await pickModel(ticket);
    credential = {
      baseUrl: proxyRootFor(target.id, stored?.proxyBase),
      proxyBase: stored?.proxyBase || "https://nuwax-api.nuwao.com/api/proxy/model",
      modelId: String(target.id),
      model: target.model,
      modelName: target.name,
      protocol: "anthropic",
      apiKey: givenKey,
      at: new Date().toISOString(),
    };
    console.log(`使用给定 Key ${mask(givenKey)}，模型 ${target.name}（${target.model}）`);
  } else if (stored && stored.apiKey) {
    // 已有凭证先用着：还能调就不新签 Key（避免模型 Key 列表膨胀）。
    const probe = await probeAnthropic(stored);
    if (probe.ok) {
      console.log(`复用已有凭证（${mask(stored.apiKey)}，${probe.ms}ms）`);
      credential = stored;
    } else {
      console.log(`已有凭证失效（HTTP ${probe.status} ${trim(probe.text, 120)}），重新签发`);
    }
  }

  if (!credential) {
    const ticket = readDesktopTicket();
    const target = await pickModel(ticket);
    const minted = await mintKey(ticket, target.id);
    credential = {
      baseUrl: proxyRootFor(target.id, minted.proxyBase),
      proxyBase: minted.proxyBase || "https://nuwax-api.nuwao.com/api/proxy/model",
      modelId: String(target.id),
      model: target.model,
      modelName: target.name,
      protocol: "anthropic",
      apiKey: minted.accessKey,
      at: new Date().toISOString(),
    };
  }

  const probe = await probeAnthropic(credential);
  console.log(`Anthropic 实调：${probe.ok ? `成功（${probe.ms}ms，回复 "${probe.reply}"）` : `失败 HTTP ${probe.status} ${trim(probe.text, 240)}`}`);
  if (!probe.ok) throw new Error("模型 Key 实调失败，未写凭证、未改引擎");

  mkdirSync(dirname(credentialFile), { recursive: true });
  writeFileSync(credentialFile, `${JSON.stringify(credential, null, 2)}\n`, "utf8");
  try { chmodSync(credentialFile, 0o600); } catch { /* Windows 忽略 */ }
  console.log(`凭证已写入 ${credentialFile}`);

  const engineOk = await registerProvider(credential);
  return engineOk ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = typeof code === "number" ? code : 0; })
  .catch((error) => { console.error(`错误：${error.message}`); process.exitCode = 1; });
