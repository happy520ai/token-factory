// OmniAI（sub.omniai.cc）Responses-only 站点接入 Agent2API。
//
// 站点特性（2026-12-11 实测）：
//   - /v1/chat/completions 已停用（chat_completions_disabled），只能走 /v1/responses
//   - 目录只有 gpt-6.1-sol / gpt-6-astra；gpt-5.5 不在该分组（404 model_not_found）
//   - Cloudflare 边缘偶发 TLS 连接超时，目录与实调都需要重试
//
// 用法（不要把 key 写进命令行参数）：
//   OMNIAPP_API_KEY=<sk-key> node scripts/onboard-omniai.mjs [--add] [--skip-verify]

import { createDecipheriv, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const BASE_URL = "https://sub.omniai.cc/v1";
export const PROVIDER_NAME = "omniai";
export const MODELS = ["gpt-6.1-sol", "gpt-6-astra"];
export const MODEL_ALIASES = new Map([
  ["gpt-6.1-sol", "omniai-gpt-6.1-sol"],
  ["gpt-6-astra", "omniai-gpt-6-astra"],
]);

export function selectModels(catalog) {
  const rows = Array.isArray(catalog?.data) ? catalog.data : [];
  const available = new Set(rows.map((item) => String(item?.id ?? "")));
  return MODELS.filter((model) => available.has(model));
}

export function createMappings(models) {
  return models.map((model) => ({ alias: MODEL_ALIASES.get(model), target: model, enabled: true }));
}

function engineKey() {
  const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
  const masterKey = Buffer.from(readFileSync(join(dataDir, "master.key"), "utf8").trim(), "hex");
  const db = new DatabaseSync(join(dataDir, "platform.db"), { readOnly: true });
  let envelope;
  try {
    envelope = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key")?.value;
  } finally {
    db.close();
  }
  if (!envelope) throw new Error("Agent2API 静态密钥缺失");
  const [version, iv, tag, ciphertext] = envelope.split(":");
  if (version !== "v1") throw new Error("Agent2API 密钥信封格式不受支持");
  const decipher = createDecipheriv("aes-256-gcm", masterKey, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertext, "base64url")),
    decipher.final(),
  ]);
  const value = plaintext.toString("utf8");
  plaintext.fill(0);
  masterKey.fill(0);
  return value;
}

function createRuntime({ apiKey, engineBase, engineSecret }) {
  const upstreamHeaders = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
  const engineHeaders = {
    authorization: `Bearer ${engineSecret}`,
    "x-api-key": engineSecret,
    "content-type": "application/json",
  };

  async function request(url, init, headers, timeoutMs = 30_000) {
    return fetch(url, {
      ...init,
      headers: { ...headers, ...(init?.headers ?? {}) },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  // Cloudflare 边缘偶发连接超时：上游请求统一 3 次重试。
  async function upstreamWithRetry(url, init, timeoutMs, attempts = 3) {
    let lastError;
    for (let i = 1; i <= attempts; i += 1) {
      try {
        return await request(url, init, upstreamHeaders, timeoutMs);
      } catch (error) {
        lastError = error;
        if (i < attempts) await new Promise((r) => setTimeout(r, 1500 * i));
      }
    }
    throw lastError;
  }

  async function engine(path, init = {}) {
    const response = await request(`${engineBase}${path}`, init, engineHeaders);
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* never log response bodies */ }
    if (!response.ok) throw new Error(`Agent2API ${path} HTTP ${response.status}`);
    return body;
  }

  async function verifyUpstreamCatalog() {
    const response = await upstreamWithRetry(`${BASE_URL}/models`, {}, 25_000);
    if (!response.ok) throw new Error(`OmniAI /v1/models HTTP ${response.status}`);
    const models = selectModels(await response.json());
    if (models.length !== MODELS.length) {
      throw new Error(`目录未包含预期的全部模型（${models.length}/${MODELS.length}），停止写入`);
    }
    return models;
  }

  // gpt-6.1-sol 是思考模型，慢；单次给 120s，失败重试一次。
  async function verifyModel(alias) {
    let lastError;
    for (let i = 1; i <= 2; i += 1) {
      try {
        const response = await request(`${engineBase}/v1/responses`, {
          method: "POST",
          body: JSON.stringify({
            model: alias,
            input: [{ role: "user", content: [{ type: "input_text", text: "Reply with exactly: OK" }] }],
            max_output_tokens: 2000,
          }),
        }, engineHeaders, 120_000);
        if (!response.ok) throw new Error(`Agent2API Responses 实调 ${alias} HTTP ${response.status}`);
        const result = await response.json();
        if (result?.status !== "completed") throw new Error(`Agent2API Responses 实调 ${alias} 未 completed`);
        const text = (result.output ?? [])
          .flatMap((item) => Array.isArray(item?.content) ? item.content : [])
          .filter((item) => item?.type === "output_text")
          .map((item) => item.text ?? "")
          .join("");
        if (!text.trim()) throw new Error(`Agent2API Responses 实调 ${alias} 返回空正文`);
        return { model: String(result.model ?? alias), status: result.status };
      } catch (error) {
        lastError = error;
        if (i < 2) await new Promise((r) => setTimeout(r, 3000));
      }
    }
    throw lastError;
  }

  return { engine, verifyUpstreamCatalog, verifyModel };
}

function providerList(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.providers)) return result.providers;
  if (Array.isArray(result?.data?.providers)) return result.data.providers;
  return [];
}

function accountList(result) {
  if (Array.isArray(result?.accounts)) return result.accounts;
  if (Array.isArray(result?.data?.accounts)) return result.data.accounts;
  return [];
}

export async function onboardOmniAi({ apiKey, engineBase, engineSecret, addOnly = false, skipVerify = false }) {
  if (!String(apiKey ?? "").trim()) throw new Error("API key required");
  const runtime = createRuntime({ apiKey: String(apiKey).trim(), engineBase, engineSecret });
  const models = skipVerify ? MODELS : await runtime.verifyUpstreamCatalog();
  const listed = await runtime.engine("/api/custom-providers");
  const existing = providerList(listed).find((item) => item?.baseUrl === BASE_URL);
  let provider = existing;
  let created = false;

  if (!provider) {
    const result = await runtime.engine("/api/custom-providers", {
      method: "POST",
      body: JSON.stringify({
        name: PROVIDER_NAME,
        protocol: "responses",
        baseUrl: BASE_URL,
        apiKey: String(apiKey).trim(),
      }),
    });
    provider = result?.provider ?? result?.data?.provider;
    if (!provider?.id) throw new Error("Agent2API 未返回新建 provider id");
    created = true;
  }

  const providerId = String(provider.id);
  const accounts = accountList(await runtime.engine("/api/accounts"));
  const providerAccounts = accounts.filter((item) => String(item?.provider) === providerId);

  if (addOnly) {
    if (created) throw new Error("addOnly 模式要求 provider 已存在，但实际新建了 provider");
    await runtime.engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({
        provider: providerId,
        apiKey: String(apiKey).trim(),
        name: `omniai ${providerAccounts.length + 1}`,
        fields: { apiKey: String(apiKey).trim() },
      }),
    });
    const verify = createMappings(models);
    if (!skipVerify) for (const item of verify) await runtime.verifyModel(item.alias);
    return {
      provider: providerId,
      created: false,
      addedAccount: true,
      protocol: "responses",
      aliases: verify.map((item) => `pool/${item.alias}`),
      liveTests: skipVerify ? "skipped" : "ok",
      credentialFingerprint: createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 12),
      credentialStorage: "Agent2API encrypted account store",
    };
  }

  if (!created && providerAccounts.length > 0) {
    throw new Error("OmniAI provider 已有账号；增量加 key 请用 --add，避免覆盖凭据");
  }
  if (!created) {
    await runtime.engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({
        provider: providerId,
        apiKey: String(apiKey).trim(),
        name: "omniai personal",
        fields: { apiKey: String(apiKey).trim() },
      }),
    });
  }

  const mappings = createMappings(models);
  await runtime.engine("/api/custom-providers/models", {
    method: "POST",
    body: JSON.stringify({
      providerId,
      models: models.map((id) => ({ id, enabled: true })),
      mappings,
    }),
  });

  const liveTests = [];
  for (const model of models) liveTests.push(await runtime.verifyModel(MODEL_ALIASES.get(model)));
  return {
    provider: providerId,
    created,
    protocol: "responses",
    models: models.length,
    aliases: mappings.map((item) => `pool/${item.alias}`),
    liveTests,
    credentialFingerprint: createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 12),
    credentialStorage: "Agent2API encrypted account store",
  };
}

async function main() {
  const apiKey = String(process.env.OMNIAPP_API_KEY ?? "").trim();
  if (!apiKey) throw new Error("请通过 OMNIAPP_API_KEY 环境变量提供 key，不要使用命令行参数或提交凭据文件");
  const result = await onboardOmniAi({
    apiKey,
    engineBase: process.env.ENGINE_BASE || "http://127.0.0.1:3065",
    engineSecret: engineKey(),
    addOnly: process.argv.includes("--add"),
    skipVerify: process.argv.includes("--skip-verify"),
  });
  console.log(JSON.stringify(result, null, 2));
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main().catch((error) => {
    console.error(`OmniAI onboarding failed: ${error.message}`);
    process.exitCode = 1;
  });
}
