// Asari（prod.asari.ai）接入 Agent2API / Coding Hub。
//
// 站点特性（2026-12-11 实测）：
//   - 目录只有 deepseek-v4.1-flash-1017（root deepseek-ai/DeepSeek-V4.1-Flash-1017）
//   - base 必须带 /serving 段：https://prod.asari.ai/api/v1/serving
//   - 上下文 1,048,576 / 输出 393,216；vLLM 后端（system_fingerprint vllm-0.0.0+local-tp4）
//   - 支持 流式+usage、工具调用、response_format=json_schema、图像输入、会话中间 system
//   - reasoning 走消息里的 `reasoning` 字段（不是 reasoning_content）；reasoning_effort 接受 none/low/medium/high/max
//   - 无余额/用量自助端点（/api/v1/usage 等全部 403），只有 serving 路径可调
//
// 用法（不要把 key 写进命令行参数）：
//   ASARI_API_KEY=<ak-key> node scripts/onboard-asari.mjs [--add] [--skip-verify]

import { createDecipheriv, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const BASE_URL = "https://prod.asari.ai/api/v1/serving";
export const PROVIDER_NAME = "asari";
export const MODELS = ["deepseek-v4.1-flash-1017"];
export const MODEL_ALIASES = new Map([["deepseek-v4.1-flash-1017", "asari-deepseek-v4.1-flash-1017"]]);
export const MODEL_CAPABILITIES = {
  "deepseek-v4.1-flash-1017": { maxInputTokens: 1048576, maxOutputTokens: 393216 },
};

export function selectModels(catalog) {
  const rows = Array.isArray(catalog?.data) ? catalog.data : [];
  const available = new Set(rows.map((item) => String(item?.id ?? "")));
  return MODELS.filter((model) => available.has(model));
}

export function createMappings(models) {
  return models.map((model) => ({ alias: MODEL_ALIASES.get(model), target: model, enabled: true, reasoning: "" }));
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

  async function request(url, init, headers, timeoutMs = 40_000) {
    return fetch(url, {
      ...init,
      headers: { ...headers, ...(init?.headers ?? {}) },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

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
    if (!response.ok) throw new Error(`Asari /models HTTP ${response.status}`);
    const models = selectModels(await response.json());
    if (models.length !== MODELS.length) {
      throw new Error(`目录未包含预期的全部模型（${models.length}/${MODELS.length}），停止写入`);
    }
    return models;
  }

  async function verifyModel(alias) {
    let lastError;
    for (let i = 1; i <= 2; i += 1) {
      try {
        const response = await request(`${engineBase}/v1/chat/completions`, {
          method: "POST",
          body: JSON.stringify({
            model: alias,
            messages: [{ role: "user", content: "Reply with exactly: OK" }],
            max_tokens: 200,
          }),
        }, engineHeaders, 120_000);
        if (!response.ok) throw new Error(`Agent2API Chat 实调 ${alias} HTTP ${response.status}`);
        const result = await response.json();
        const text = result?.choices?.[0]?.message?.content;
        if (!text || !String(text).trim()) throw new Error(`Agent2API Chat 实调 ${alias} 返回空正文`);
        return { model: String(result.model ?? alias), content: String(text).trim().slice(0, 40) };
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

export async function onboardAsari({ apiKey, engineBase, engineSecret, addOnly = false, skipVerify = false }) {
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
        protocol: "chat_completions",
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
        name: `asari ${providerAccounts.length + 1}`,
        fields: { apiKey: String(apiKey).trim() },
      }),
    });
    const verify = createMappings(models);
    if (!skipVerify) for (const item of verify) await runtime.verifyModel(item.alias);
    return {
      provider: providerId,
      created: false,
      addedAccount: true,
      protocol: "chat_completions",
      aliases: verify.map((item) => `pool/${item.alias}`),
      liveTests: skipVerify ? "skipped" : "ok",
      credentialFingerprint: createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 12),
      credentialStorage: "Agent2API encrypted account store",
    };
  }

  if (!created && providerAccounts.length > 0) {
    throw new Error("Asari provider 已有账号；增量加 key 请用 --add，避免覆盖凭据");
  }
  if (!created) {
    await runtime.engine("/api/accounts", {
      method: "POST",
      body: JSON.stringify({
        provider: providerId,
        apiKey: String(apiKey).trim(),
        name: "asari personal",
        fields: { apiKey: String(apiKey).trim() },
      }),
    });
  }

  const mappings = createMappings(models);
  await runtime.engine("/api/custom-providers/models", {
    method: "POST",
    body: JSON.stringify({
      providerId,
      models: models.map((id) => ({ id, enabled: true, capabilities: MODEL_CAPABILITIES[id] })),
      mappings,
    }),
  });

  const liveTests = [];
  for (const model of models) liveTests.push(await runtime.verifyModel(MODEL_ALIASES.get(model)));
  return {
    provider: providerId,
    created,
    protocol: "chat_completions",
    models: models.length,
    aliases: mappings.map((item) => `pool/${item.alias}`),
    liveTests,
    credentialFingerprint: createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 12),
    credentialStorage: "Agent2API encrypted account store",
  };
}

async function main() {
  const apiKey = String(process.env.ASARI_API_KEY ?? "").trim();
  if (!apiKey) throw new Error("请通过 ASARI_API_KEY 环境变量提供 key，不要使用命令行参数或提交凭据文件");
  const result = await onboardAsari({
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
    console.error(`Asari onboarding failed: ${error.message}`);
    process.exitCode = 1;
  });
}
