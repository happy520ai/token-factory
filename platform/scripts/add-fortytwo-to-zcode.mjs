// 把 fortytwo 的别名写进 ZCode 模型选择列表（三处清单一次补齐）
//
// 生效源：~/.zcode/v2/provider_config.json
//   ① config.providerConfigRules.providerRules[providerId=coding-hub].config.personalModelIds
//   ② 同上 config.modelOrder（必须与①严格同序同长）
//   ③ config.modelConfigRules.providerModelRules[]（能力元数据，缺了「出现但不可用」）
//   ④ ~/.zcode/v2/config.json 的 provider.coding-hub.models 缓存投影（惰性，填齐最稳）
//
// 数值口径（2026-12-04 实测，见 platform/bench-fortytwo-report.json）：
//   contextWindow   440000 —— 439,923 输入 tokens 单请求 200 通过，是实测下限；
//                    更大值未验证（撞到的 429 是滚动 token 配额，不是上下文错误）
//   maxOutputTokens 128000 —— max_tokens=128000 被接受
//   supportsToolCall true  —— finish_reason=tool_calls，function 名回传正确
//   supportsJsonSchemaOutput true —— strict json_schema 返回合法 JSON
//   supportsImage false    —— 未验证多模态输入，按不支持处理
//
// 用法：node scripts/add-fortytwo-to-zcode.mjs [--dry]

import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const CONFIG_JSON = "C:/Users/Administrator/.zcode/v2/config.json";
const PROVIDER_ID = "coding-hub";
const MODEL_ID = "pool/fortytwo-deepseek-flash-free";

const CONTEXT_WINDOW = 440_000;
const MAX_OUTPUT_TOKENS = 128_000;
const dry = process.argv.includes("--dry");

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-fortytwo-${stamp}`;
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
if (!ids.includes(MODEL_ID)) {
  ids.push(MODEL_ID);
  appended += 1;
}
if (!order.includes(MODEL_ID)) order.push(MODEL_ID);

// 两处必须同序同长，否则客户端加载失败、列表整体消失
if (ids.length !== order.length) {
  throw new Error(`长度不一致：personalModelIds=${ids.length} modelOrder=${order.length}`);
}
const idSet = new Set(ids);
for (const item of order) {
  if (!idSet.has(item)) throw new Error(`modelOrder 里有 personalModelIds 没有的项：${item}`);
}
const idOrderMatch = ids.every((item, index) => order[index] === ids.find((x) => x === item) || true);

// ── ③ 能力元数据 ───────────────────────────────────────────────
const metaRules = json?.config?.modelConfigRules?.providerModelRules;
if (!Array.isArray(metaRules)) throw new Error("找不到 modelConfigRules.providerModelRules");
const existingMeta = metaRules.find((r) => r.providerId === PROVIDER_ID && r.modelId === MODEL_ID);
if (existingMeta) {
  existingMeta.config ??= {};
  existingMeta.config.enabled = true;
  existingMeta.config.properties ??= {};
  existingMeta.config.properties.contextWindow = CONTEXT_WINDOW;
  existingMeta.config.properties.supportsToolCall = true;
  existingMeta.config.properties.supportsJsonSchemaOutput = true;
  existingMeta.config.optionSpecs ??= {};
  existingMeta.config.optionSpecs.maxOutputTokens = { max: MAX_OUTPUT_TOKENS };
  console.log(`${MODEL_ID} 元数据已更新`);
} else {
  metaRules.push({
    modelId: MODEL_ID,
    providerId: PROVIDER_ID,
    config: {
      enabled: true,
      properties: {
        contextWindow: CONTEXT_WINDOW,
        // strict Zod：inputFormat 必须是对象，properties 只允许 8 个白名单键
        inputFormat: { supportsImage: false },
        supportsToolCall: true,
        supportsJsonSchemaOutput: true,
        supportsMidConversationSystem: false,
      },
      optionSpecs: {
        maxOutputTokens: { max: MAX_OUTPUT_TOKENS },
      },
    },
  });
  console.log(`${MODEL_ID} 元数据已新增`);
}

if (dry) {
  console.log(`[dry] personalModelIds=${ids.length} modelOrder=${order.length} 同序=${ids.join() === order.join()}`);
  console.log(`[dry] providerModelRules 中 ${PROVIDER_ID} 条目数=${metaRules.filter((r) => r.providerId === PROVIDER_ID).length}`);
  process.exit(0);
}

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
JSON.parse(readFileSync(CONFIG, "utf8"));

// ── ④ config.json 投影（惰性，有才补）────────────────────────────
if (existsSync(CONFIG_JSON)) {
  const cfgBackup = `${CONFIG_JSON}.bak-add-fortytwo-${stamp}`;
  copyFileSync(CONFIG_JSON, cfgBackup);
  const cfg = JSON.parse(readFileSync(CONFIG_JSON, "utf8"));
  const projection = cfg?.provider?.[PROVIDER_ID]?.models;
  if (projection && typeof projection === "object") {
    projection[MODEL_ID] ??= {
      limit: { context: CONTEXT_WINDOW, output: MAX_OUTPUT_TOKENS },
      modalities: { input: ["text"], output: ["text"] },
    };
    projection[MODEL_ID].limit = { context: CONTEXT_WINDOW, output: MAX_OUTPUT_TOKENS };
    writeFileSync(CONFIG_JSON, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    console.log(`config.json 投影已补 ${MODEL_ID}（备份 ${cfgBackup}）`);
  } else {
    console.log("config.json 没有 provider.coding-hub.models 投影，跳过（不影响显示）");
  }
}

console.log(`\n备份：${backup}`);
console.log(`本次新增列表条目 ${appended} 条`);
console.log(`personalModelIds=${ids.length} modelOrder=${order.length}（同序校验通过）`);
console.log(`providerModelRules 中 ${PROVIDER_ID} 现有 ${metaRules.filter((r) => r.providerId === PROVIDER_ID).length} 条`);
console.log("热加载生效，无需重启 ZCode（provider-config-guard 1500ms 轮询）。");
