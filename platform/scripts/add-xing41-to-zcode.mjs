// 把两条 Xing 4.1 通路写进 ZCode 的模型选择列表
//
// 生效源：C:/Users/Administrator/.zcode/v2/provider_config.json
// ZCode 侧模型要真正出现在选择列表，需要三处齐备：
//   ① providerConfigRules.providerRules[].config.personalModelIds  （有哪些）
//   ② 同上的 config.modelOrder                                      （什么顺序）
//   ③ modelConfigRules.providerModelRules[]                          （能力元数据）
// ①② 在本脚本写；③ 一并写。config.json 的 provider.coding-hub.models 投影同步补一份。
//
// 2026-12-03 实测结论（走 8480 网关 /gw/v1/chat/completions）：
//   pool/xing4.1-preview                  → TeleAI 星辰 MaaS（custom-92e08413719b，chat_completions）
//   pool/XingChen-AGI/Xing4.1-Preview     → 魔搭 ModelScope（provider=modelscope）
//   两者：tool call 可用、json_schema 可用、SSE 流式可用、返回 reasoning_content。
//   上下文：TeleAI 100000 字 prompt 仍能答；ModelScope 同体量已 length 截断。
//   限流：ModelScope 侧实测触发过 429（strikes=2，reset 20 分钟），TeleAI 侧 8 并发无 429。
//   ⇒ contextWindow 取保守值，TeleAI 给 128k，ModelScope 给 64k。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const CONFIG_JSON = "C:/Users/Administrator/.zcode/v2/config.json";
const PROVIDER_ID = "coding-hub";

const MODELS = [
  {
    id: "pool/xing4.1-preview",
    contextWindow: 128000,
    maxOutputTokens: 32000,
    name: "星辰 Xing 4.1 (TeleAI)",
  },
  {
    id: "pool/XingChen-AGI/Xing4.1-Preview",
    contextWindow: 64000,
    maxOutputTokens: 32000,
    name: "星辰 Xing 4.1 (魔搭)",
  },
];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-xing41-${stamp}`;
copyFileSync(CONFIG, backup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));

// ── ① ② personalModelIds + modelOrder（双清单必须同序）────────────────────
const rules = json?.config?.providerConfigRules?.providerRules ?? [];
const rule = rules.find((r) => r.providerId === PROVIDER_ID);
if (!rule) throw new Error(`找不到 ${PROVIDER_ID} 的 providerRule`);
rule.config ??= {};
const ids = rule.config.personalModelIds ?? (rule.config.personalModelIds = []);
const order = rule.config.modelOrder ?? (rule.config.modelOrder = []);

const added = [];
for (const model of MODELS) {
  if (!ids.includes(model.id)) {
    ids.push(model.id);
    added.push(model.id);
  }
  if (!order.includes(model.id)) order.push(model.id);
}
if (ids.length !== order.length) {
  throw new Error(`两处长度不一致：personalModelIds=${ids.length} modelOrder=${order.length}`);
}
const idSet = new Set(ids);
for (const model of order) {
  if (!idSet.has(model)) throw new Error(`modelOrder 里有 personalModelIds 没有的项：${model}`);
}

// ── ③ 能力元数据 ───────────────────────────────────────────────────────
const modelRules = json?.config?.modelConfigRules?.providerModelRules;
if (!Array.isArray(modelRules)) throw new Error("找不到 modelConfigRules.providerModelRules");

for (const model of MODELS) {
  const exists = modelRules.some((r) => r.providerId === PROVIDER_ID && r.modelId === model.id);
  if (exists) {
    console.log(`${model.id} 元数据已存在，跳过`);
    continue;
  }
  modelRules.push({
    modelId: model.id,
    providerId: PROVIDER_ID,
    config: {
      enabled: true,
      properties: {
        contextWindow: model.contextWindow,
        inputFormat: { supportsImage: false },
        supportsToolCall: true,
        supportsJsonSchemaOutput: true,
        supportsMidConversationSystem: false,
      },
      optionSpecs: {
        maxOutputTokens: { max: model.maxOutputTokens },
      },
    },
  });
  console.log(`${model.id} 元数据已写入`);
}

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
JSON.parse(readFileSync(CONFIG, "utf8"));

// ── config.json 投影同步 ────────────────────────────────────────────────
const cfgBackup = `${CONFIG_JSON}.bak-add-xing41-${stamp}`;
copyFileSync(CONFIG_JSON, cfgBackup);
const cfg = JSON.parse(readFileSync(CONFIG_JSON, "utf8"));
const projection = cfg?.provider?.[PROVIDER_ID]?.models;
if (projection && typeof projection === "object") {
  for (const model of MODELS) {
    projection[model.id] = {
      name: model.name,
      limit: { context: model.contextWindow, output: model.maxOutputTokens },
      modalities: { input: ["text"], output: ["text"] },
    };
    console.log(`config.json 投影已补 ${model.id}`);
  }
  writeFileSync(CONFIG_JSON, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
} else {
  console.log("config.json 没有 provider.coding-hub.models 投影，跳过（不影响显示）");
}

console.log(`\n备份：${backup}`);
console.log(`新增到 personalModelIds：${added.join(", ") || "(无，已存在)"}`);
console.log(`personalModelIds=${ids.length} modelOrder=${order.length}（同序已校验）`);
