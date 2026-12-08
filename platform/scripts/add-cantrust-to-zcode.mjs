// 把 CanTrust 网关侧保留的 6 款写进 ZCode 模型选择列表（三处清单一次补齐）
//
// 生效源：~/.zcode/v2/provider_config.json
//   ① config.providerConfigRules.providerRules[providerId=coding-hub].config.personalModelIds
//   ② 同上 config.modelOrder（必须与①严格同序同长）
//   ③ config.modelConfigRules.providerModelRules[]（能力元数据，缺了「出现但不可用」）
//   ④ ~/.zcode/v2/config.json 的 provider.coding-hub.models 缓存投影（惰性，填齐最稳）
//
// 6 款（2026-12-07 用户拍板，网关已收敛到此清单）：
//   付费对话 anthropic/claude-opus-5.5、openai/gpt-6-astra
//   免费对话 anthropic/claude-haiku-5.5、deepseek/deepseek-v4.1-flash
//   免费图像 bytedance-seed/seedream-5-0-flash、meta/muse-image
//
// 用法：node scripts/add-cantrust-to-zcode.mjs [--dry]

import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const CONFIG_JSON = "C:/Users/Administrator/.zcode/v2/config.json";
const PROVIDER_ID = "coding-hub";
const dry = process.argv.includes("--dry");

// [模型 id, 上下文窗口, 是否图像模型]
const MODELS = [
  ["pool/cantrust-claude-opus-5.5", 1_000_000, false],
  ["pool/cantrust-gpt-6-astra", 1_050_000, false],
  ["pool/cantrust-claude-haiku-5.5", 1_000_000, false],
  ["pool/cantrust-deepseek-v4.1-flash", 1_048_576, false],
  ["pool/cantrust-seedream-5-0-flash", 4_096, true],
  ["pool/cantrust-muse-image", 65_536, true],
];
const MAX_OUTPUT_TOKENS = 32_000;

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-cantrust-${stamp}`;
if (!dry) copyFileSync(CONFIG, backup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));

// ── ①② 选择列表 ────────────────────────────────────────────────
const rules = json?.config?.providerConfigRules?.providerRules ?? [];
const rule = rules.find((r) => r.providerId === PROVIDER_ID);
if (!rule) throw new Error(`找不到 ${PROVIDER_ID} 的 providerRule`);
rule.config ??= {};
const ids = rule.config.personalModelIds ?? (rule.config.personalModelIds = []);
const order = rule.config.modelOrder ?? (rule.config.modelOrder = []);

let appended = 0;
for (const [modelId] of MODELS) {
  if (!ids.includes(modelId)) { ids.push(modelId); appended += 1; }
  if (!order.includes(modelId)) order.push(modelId);
}
// 两处必须同序同长，否则客户端加载失败、列表整体消失
if (ids.length !== order.length) {
  throw new Error(`长度不一致：personalModelIds=${ids.length} modelOrder=${order.length}`);
}
const idSet = new Set(ids);
for (const item of order) {
  if (!idSet.has(item)) throw new Error(`modelOrder 里有 personalModelIds 没有的项：${item}`);
}

// ── ③ 能力元数据 ───────────────────────────────────────────────
const metaRules = json?.config?.modelConfigRules?.providerModelRules;
if (!Array.isArray(metaRules)) throw new Error("找不到 modelConfigRules.providerModelRules");
let metaAdded = 0, metaUpdated = 0;
for (const [modelId, contextWindow, isImage] of MODELS) {
  const existing = metaRules.find((r) => r.providerId === PROVIDER_ID && r.modelId === modelId);
  if (existing) {
    existing.config ??= {};
    existing.config.enabled = true;
    existing.config.properties ??= {};
    existing.config.properties.contextWindow = contextWindow;
    existing.config.properties.supportsToolCall = !isImage;
    existing.config.properties.supportsJsonSchemaOutput = !isImage;
    existing.config.optionSpecs ??= {};
    existing.config.optionSpecs.maxOutputTokens = { max: MAX_OUTPUT_TOKENS };
    metaUpdated += 1;
  } else {
    metaRules.push({
      modelId,
      providerId: PROVIDER_ID,
      config: {
        enabled: true,
        properties: {
          contextWindow,
          // strict Zod：inputFormat 必须是对象，properties 只允许白名单键
          inputFormat: isImage
            ? { supportsText: true, supportsImage: true }
            : { supportsText: true, supportsImage: false },
          supportsToolCall: !isImage,
          supportsJsonSchemaOutput: !isImage,
          supportsMidConversationSystem: false,
        },
        optionSpecs: { maxOutputTokens: { max: MAX_OUTPUT_TOKENS } },
      },
    });
    metaAdded += 1;
  }
}

if (dry) {
  console.log(`[dry] personalModelIds=${ids.length} modelOrder=${order.length} 同序=${ids.join() === order.join()}`);
  console.log(`[dry] 将新增列表 ${MODELS.length} 条、元数据新增 ${metaAdded} 更新 ${metaUpdated}`);
  process.exit(0);
}

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
JSON.parse(readFileSync(CONFIG, "utf8"));

// ── ④ config.json 投影（惰性，有才补）────────────────────────────
if (existsSync(CONFIG_JSON)) {
  const cfgBackup = `${CONFIG_JSON}.bak-add-cantrust-${stamp}`;
  copyFileSync(CONFIG_JSON, cfgBackup);
  const cfg = JSON.parse(readFileSync(CONFIG_JSON, "utf8"));
  const projection = cfg?.provider?.[PROVIDER_ID]?.models;
  if (projection && typeof projection === "object") {
    for (const [modelId, contextWindow, isImage] of MODELS) {
      projection[modelId] ??= {
        limit: { context: contextWindow, output: MAX_OUTPUT_TOKENS },
        modalities: { input: isImage ? ["text", "image"] : ["text"], output: ["text"] },
      };
      projection[modelId].limit = { context: contextWindow, output: MAX_OUTPUT_TOKENS };
    }
    writeFileSync(CONFIG_JSON, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    console.log(`config.json 投影已补 6 款（备份 ${cfgBackup}）`);
  } else {
    console.log("config.json 没有 provider.coding-hub.models 投影，跳过（不影响显示）");
  }
}

console.log(`\n备份：${backup}`);
console.log(`本次新增列表条目 ${appended} 条（重复的不重复加）`);
console.log(`元数据：新增 ${metaAdded} 更新 ${metaUpdated}`);
console.log(`personalModelIds=${ids.length} modelOrder=${order.length}（同序校验通过）`);
console.log("热加载生效，无需重启 ZCode（provider-config-guard 1500ms 轮询）。");
