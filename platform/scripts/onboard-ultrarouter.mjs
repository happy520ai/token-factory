// UltraRouter（ultrarouter.org）接入 Agent2API / Coding Hub。
//
// 站点特性（2026-12-19 实测）：
//   - new-api 架构的 OpenAI 兼容站，鉴权 Bearer sk-...；/v1/models 列 4 个模型
//   - 只托管实调通过的 3 个：codex-auto-review / gpt-6.1-sol / gpt-6.2-sol
//   - 目录里的 deepseek-v4.1-flash 不托管：回包 usage 泄漏 quota.model=hy4flash-free、
//     4 个词的提问 prompt_tokens 却是 8573（上游注入隐藏提示词）、response_format=json_schema 不生效
//   - 裸名 gpt-6.1-sol / gpt-6.2-sol 在网关已被别家占用，别名一律加 ultrarouter- 前缀
//   - 同一 key 最多 3 个并发，第 4 个 429 concurrency_limit_exceeded（retry-after: 5）→ 本脚本全部串行
//   - 协议 chat_completions；实测 supportsToolCall(true)、supportsJsonSchemaOutput(true)；
//     reasoning_effort 被接受但短题上测不出档位差异 → 不绑思考等级
//   - 上下文/输出上限未实测 → 不写死
//
// 用法（不要把 key 写进命令行参数）：
//   ULTRAROUTER_API_KEY=<sk-...> node scripts/onboard-ultrarouter.mjs [--add] [--skip-verify]

import { createDecipheriv, createHash } from "node:crypto";
import { setDefaultResultOrder } from "node:dns";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const BASE_URL = "https://ultrarouter.org/v1";
export const PROVIDER_NAME = "ultrarouter";
export const MODELS = ["codex-auto-review", "gpt-6.1-sol", "gpt-6.2-sol"];
export const MODEL_ALIASES = new Map([
  ["codex-auto-review", "ultrarouter-codex-auto-review"],
  ["gpt-6.1-sol", "ultrarouter-gpt-6.1-sol"],
  ["gpt-6.2-sol", "ultrarouter-gpt-6.2-sol"],
]);
// 上下文/输出上限未实测，不写死，避免误导网关预算
export const MODEL_CAPABILITIES = {};

export function selectModels(catalog) {
  const rows = Array.isArray(catalog?.data) ? catalog.data : [];
  const available = new Set(rows.map((item) => (typeof item === "string" ? item : String(item?.id ?? ""))));
  return MODELS.filter((model) => available.has(model));
}

export function createMappings(models) {
  return models.map((model) => ({ alias: MODEL_ALIASES.get(model), target: model, enabled: true, reasoning: "" }));
}

function modelRows(models) {
  return models.map((id) => ({
    id,
    enabled: true,
    ...(MODEL_CAPABILITIES[id] ? { capabilities: MODEL_CAPABILITIES[id] } : {}),
  }));
}

// 引擎的 POST /api/custom-providers/models 是整表替换：先回读再按 id/alias 合并，
// 别的脚本挂进同一 provider 的模型原样保留，本脚本管理的条目以脚本为准
export function mergeModels(provider, models) {
  const managed = new Set(models);
  const aliases = new Set(models.map((model) => MODEL_ALIASES.get(model)));
  const foreignModels = (provider?.models ?? []).filter((item) => !managed.has(String(item?.id ?? "")));
  const foreignMappings = (provider?.mappings ?? []).filter((item) => !aliases.has(String(item?.alias ?? "")));
  return {
    models: [...foreignModels, ...modelRows(models)],
    mappings: [...foreignMappings, ...createMappings(models)],
  };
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

  async function engine(path, init = {}) {
    const response = await request(`${engineBase}${path}`, init, engineHeaders);
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* never log response bodies */ }
    if (!response.ok) throw new Error(`Agent2API ${path} HTTP ${response.status}`);
    return body;
  }

  async function verifyUpstreamCatalog() {
    const response = await request(`${BASE_URL}/models`, {}, upstreamHeaders, 25_000);
    if (!response.ok) throw new Error(`UltraRouter /models HTTP ${response.status}`);
    const models = selectModels(await response.json());
    if (models.length !== MODELS.length) {
      throw new Error(`目录未包含预期的全部模型（${models.length}/${MODELS.length}），停止写入`);
    }
    return models;
  }

  // 正文可能落在 reasoning_content，两者取其一即算成功；同 key 并发上限 3，这里只串行
  async function verifyModel(alias) {
    let lastError;
    for (let i = 1; i <= 3; i += 1) {
      try {
        const response = await request(`${engineBase}/v1/chat/completions`, {
          method: "POST",
          body: JSON.stringify({
            model: alias,
            messages: [{ role: "user", content: "Reply with exactly: OK" }],
            max_tokens: 300,
          }),
        }, engineHeaders, 120_000);
        if (!response.ok) throw new Error(`Agent2API Chat 实调 ${alias} HTTP ${response.status}`);
        const result = await response.json();
        const message = result?.choices?.[0]?.message ?? {};
        const text = message.content || message.reasoning_content;
        if (!text || !String(text).trim()) throw new Error(`Agent2API Chat 实调 ${alias} 返回空正文`);
        return { model: String(result.model ?? alias), content: String(text).trim().slice(0, 40) };
      } catch (error) {
        lastError = error;
        if (i < 3) await new Promise((r) => setTimeout(r, 3000));
      }
    }
    throw lastError;
  }

  return { engine, verifyUpstreamCatalog, verifyModel };
}

function providerList(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.providers)) return result.providers;
  if (Array.isArray(result?.data)) return result.data;
  if (Array.isArray(result?.data?.providers)) return result.data.providers;
  return [];
}

function accountList(result) {
  if (Array.isArray(result?.accounts)) return result.accounts;
  if (Array.isArray(result?.data?.accounts)) return result.data.accounts;
  return [];
}

export async function onboardUltraRouter({ apiKey, engineBase, engineSecret, addOnly = false, skipVerify = false }) {
  if (!String(apiKey ?? "").trim()) throw new Error("API key required");
  const runtime = createRuntime({ apiKey: String(apiKey).trim(), engineBase, engineSecret });
  const models = skipVerify ? MODELS : await runtime.verifyUpstreamCatalog();
  const findProvider = async (match) => providerList(await runtime.engine("/api/custom-providers")).find(match);
  let provider = await findProvider((item) => item?.baseUrl === BASE_URL);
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
  const listProviderAccounts = async () => accountList(await runtime.engine("/api/accounts"))
    .filter((item) => String(item?.provider) === providerId);
  const addAccount = (name) => runtime.engine("/api/accounts", {
    method: "POST",
    body: JSON.stringify({
      provider: providerId,
      apiKey: String(apiKey).trim(),
      name,
      fields: { apiKey: String(apiKey).trim() },
    }),
  });
  const providerAccounts = await listProviderAccounts();

  if (addOnly) {
    if (created) throw new Error("addOnly 模式要求 provider 已存在，但实际新建了 provider");
    await addAccount(`ultrarouter ${providerAccounts.length + 1}`);
  } else {
    if (!created && providerAccounts.length > 0) {
      throw new Error("UltraRouter provider 已有账号；增量加 key 请用 --add，避免覆盖凭据");
    }
    // 新建 provider 时引擎会用 apiKey 自动建首账号；回读确认，没建成再显式补一个
    if (created && providerAccounts.length === 0) await addAccount("ultrarouter personal");
  }
  const enabledAccounts = (await listProviderAccounts()).filter((item) => item?.enabled !== false);
  if (enabledAccounts.length === 0) throw new Error(`provider ${providerId} 没有可用账号，托管未生效`);

  // 新建 provider 时整表以脚本为准（不保留引擎可能预填的裸名）；复用时与回读结果合并
  const current = created ? null : await findProvider((item) => item?.id === providerId);
  const table = created
    ? { models: modelRows(models), mappings: createMappings(models) }
    : mergeModels(current, models);
  await runtime.engine("/api/custom-providers/models", {
    method: "POST",
    body: JSON.stringify({ providerId, ...table }),
  });

  const saved = await findProvider((item) => item?.id === providerId);
  for (const model of models) {
    const mapping = saved?.mappings?.find((item) => item?.target === model);
    if (!mapping?.enabled || mapping.alias !== MODEL_ALIASES.get(model)) {
      throw new Error(`模型 ${model} 回读缺失或未启用，托管未生效`);
    }
  }

  if (skipVerify) {
    return {
      provider: providerId,
      created,
      protocol: "chat_completions",
      aliases: models.map((model) => `pool/${MODEL_ALIASES.get(model)}`),
      liveTests: "skipped",
      credentialFingerprint: createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 12),
      credentialStorage: "Agent2API encrypted account store",
    };
  }

  const liveTests = [];
  for (const model of models) liveTests.push(await runtime.verifyModel(MODEL_ALIASES.get(model)));
  return {
    provider: providerId,
    created,
    protocol: "chat_completions",
    models: models.length,
    aliases: models.map((model) => `pool/${MODEL_ALIASES.get(model)}`),
    liveTests,
    credentialFingerprint: createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 12),
    credentialStorage: "Agent2API encrypted account store",
  };
}

async function main() {
  setDefaultResultOrder("ipv4first");
  const apiKey = String(process.env.ULTRAROUTER_API_KEY ?? "").trim();
  if (!apiKey) throw new Error("请通过 ULTRAROUTER_API_KEY 环境变量提供 key，不要使用命令行参数或提交凭据文件");
  const result = await onboardUltraRouter({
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
    console.error(`UltraRouter onboarding failed: ${error.message}`);
    process.exitCode = 1;
  });
}
