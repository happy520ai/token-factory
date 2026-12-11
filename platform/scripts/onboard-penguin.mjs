// Penguin Go（go.penguin.ooo）MMSP 托管
//
// 站点只开 MMSP：/api/v1/stream + /api/v1/models，其它协议一律 403 vip_required。
// 桥接实现见 apps/server/src/penguin.ts（OpenAI Chat ↔ MMSP 双向转换），
// 网关路径 /gw/penguin/v1，Magpie 侧 provider id = penguin-mmsp，模型别名 penguin-<model>。
//
// 用法（key 走环境变量，不要写进命令行）：
//   PENGUIN_API_KEY=ep_... node scripts/onboard-penguin.mjs [--skip-verify]
//   PENGUIN_API_KEYS="ep_a,ep_b,ep_c" node scripts/onboard-penguin.mjs
//
// 重新执行是安全的：会复用已有 gatewayKey，新 key 并进已有池（只增不删）。

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PROVIDER_ID = "penguin-mmsp";
export const CHAT_MODELS = [
  "deepseek-flash",
  "deepseek-v4-pro",
  "gemini-3.1-flash-lite",
  "gemini-3.1-pro-preview",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-4-argon",
  "gemini-4-hydrogen",
  "gemini-omni-1.2-flash",
];

function adminToken() {
  const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
  return readFileSync(join(dataDir, "admin-token.txt"), "utf8").trim();
}

function headers(token) {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function request(url, init, timeoutMs = 120_000) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

export async function onboardPenguin({ keys, platformBase = "http://127.0.0.1:8480", token, skipVerify = false }) {
  const list = (Array.isArray(keys) ? keys : [keys]).map((key) => String(key ?? "").trim()).filter(Boolean);
  if (!list.length) throw new Error("请通过 PENGUIN_API_KEY / PENGUIN_API_KEYS 环境变量提供 key");
  const configured = await request(`${platformBase}/api/penguin`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ keys: list, models: CHAT_MODELS }),
  });
  if (!configured.ok) throw new Error(`/api/penguin HTTP ${configured.status}: ${(await configured.text()).slice(0, 300)}`);
  const status = await configured.json();

  const liveTests = [];
  if (!skipVerify) {
    for (const model of CHAT_MODELS) {
      const started = Date.now();
      const response = await request(`${platformBase}/gw/v1/chat/completions`, {
        method: "POST",
        headers: headers(token),
        body: JSON.stringify({
          model: `penguin-${model}`,
          messages: [{ role: "user", content: "Reply with exactly: OK" }],
          max_tokens: 1024,
        }),
      });
      const text = await response.text();
      let content = "";
      try { content = JSON.parse(text)?.choices?.[0]?.message?.content ?? ""; } catch { /* keep empty */ }
      if (!response.ok || !String(content).trim()) {
        throw new Error(`实调 penguin-${model} 失败：HTTP ${response.status} ${text.slice(0, 200)}`);
      }
      liveTests.push({ model: `penguin-${model}`, ms: Date.now() - started, content: String(content).trim().slice(0, 20) });
    }
  }
  return {
    provider: PROVIDER_ID,
    configured: status.configured,
    providerRegistered: status.providerRegistered,
    keyCount: status.keyCount,
    keysMasked: status.keysMasked,
    models: status.models,
    aliases: status.models.map((model) => `penguin-${model}`),
    liveTests: skipVerify ? "skipped" : liveTests,
  };
}

async function main() {
  const keys = [
    ...(process.env.PENGUIN_API_KEYS ?? "").split(/[\s,]+/),
    process.env.PENGUIN_API_KEY ?? "",
  ].filter(Boolean);
  const result = await onboardPenguin({
    keys,
    token: adminToken(),
    skipVerify: process.argv.includes("--skip-verify"),
  });
  console.log(JSON.stringify(result, null, 2));
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main().catch((error) => {
    console.error(`Penguin onboarding failed: ${error.message}`);
    process.exitCode = 1;
  });
}
