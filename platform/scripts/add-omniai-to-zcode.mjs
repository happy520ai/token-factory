// 将 OmniAI 别名写入 ZCode 模型选择列表。
// 能力均以 2026-12-11 网关实测为准：
//   - /gw/v1/responses 工具实调返回 function_call → supportsToolCall: true
//   - text.format=json_schema 实调返回合法 JSON → supportsJsonSchemaOutput: true
//   - 未验证图像输入与上下文/输出上限，不登记（不虚构能力）

import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const PROVIDER_ID = "coding-hub";
const MODELS = ["pool/omniai-gpt-6.1-sol", "pool/omniai-gpt-6-astra"];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-omniai-${stamp}`;
copyFileSync(CONFIG, backup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const providerRules = json?.config?.providerConfigRules?.providerRules ?? [];
const providersBefore = providerRules.length;
const providerRule = providerRules.find((item) => item.providerId === PROVIDER_ID);
if (!providerRule) throw new Error(`找不到 ${PROVIDER_ID} 的 providerRule`);
providerRule.config ??= {};
const ids = providerRule.config.personalModelIds ?? (providerRule.config.personalModelIds = []);
const order = providerRule.config.modelOrder ?? (providerRule.config.modelOrder = []);
const idsBefore = ids.length;

let added = 0;
for (const modelId of MODELS) {
  if (!ids.includes(modelId)) { ids.push(modelId); added += 1; }
  if (!order.includes(modelId)) order.push(modelId);
}
if (ids.length !== order.length || order.some((modelId) => !ids.includes(modelId))) {
  throw new Error("personalModelIds / modelOrder 不一致");
}

const modelRules = json?.config?.modelConfigRules?.providerModelRules;
if (!Array.isArray(modelRules)) throw new Error("找不到 modelConfigRules.providerModelRules");
let metadataAdded = 0;
for (const modelId of MODELS) {
  const props = {
    inputFormat: { supportsText: true, supportsImage: false },
    supportsToolCall: true,
    supportsJsonSchemaOutput: true,
    supportsMidConversationSystem: false,
  };
  const existing = modelRules.find((item) => item.providerId === PROVIDER_ID && item.modelId === modelId);
  if (existing) {
    existing.config ??= {};
    existing.config.enabled = true;
    existing.config.properties = { ...(existing.config.properties ?? {}), ...props };
    continue;
  }
  modelRules.push({
    modelId,
    providerId: PROVIDER_ID,
    config: {
      enabled: true,
      properties: props,
      optionSpecs: {},
    },
  });
  metadataAdded += 1;
}

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");

// 改后必查：可解析、schemaVersion=1、供应商与模型数量不减少、顺序一致。
const check = JSON.parse(readFileSync(CONFIG, "utf8"));
const checkRules = check?.config?.providerConfigRules?.providerRules ?? [];
if (check?.schemaVersion !== 1) throw new Error("schemaVersion 不是 1");
if (checkRules.length < providersBefore) throw new Error("供应商数量减少");
const checkIds = checkRules.find((item) => item.providerId === PROVIDER_ID)?.config?.personalModelIds ?? [];
if (checkIds.length < idsBefore) throw new Error("模型数量减少");

console.log(JSON.stringify({ backup, added, metadataAdded, modelCount: ids.length, orderingValid: ids.join("\n") === order.join("\n"), omittedUnknownCapabilities: true }, null, 2));
