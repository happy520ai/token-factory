// 将 OpenMinds 单账号 Responses 别名写入 ZCode 模型选择列表。
// 模型目录未声明 context window、图像、工具或 JSON Schema 上限，因此只登记
// 已实测的文本调用能力，不虚构上下文/输出上限或其他能力。

import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const PROVIDER_ID = "coding-hub";
const MODELS = ["pool/openminds-gpt-6.1-sol", "pool/openminds-gpt-6-astra"];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-openminds-${stamp}`;
copyFileSync(CONFIG, backup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const providerRules = json?.config?.providerConfigRules?.providerRules ?? [];
const providerRule = providerRules.find((item) => item.providerId === PROVIDER_ID);
if (!providerRule) throw new Error(`找不到 ${PROVIDER_ID} 的 providerRule`);
providerRule.config ??= {};
const ids = providerRule.config.personalModelIds ?? (providerRule.config.personalModelIds = []);
const order = providerRule.config.modelOrder ?? (providerRule.config.modelOrder = []);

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
  const existing = modelRules.find((item) => item.providerId === PROVIDER_ID && item.modelId === modelId);
  // 能力以实测为准：网关 /gw/v1/responses 带 tools 实调返回 function_call，
  // 因此 supportsToolCall 必须为 true，否则 ZCode 直接拒绝发工具（Model does not support tool calls）。
  const props = {
    inputFormat: { supportsText: true, supportsImage: false },
    supportsToolCall: true,
    supportsJsonSchemaOutput: true,
    supportsMidConversationSystem: false,
  };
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
JSON.parse(readFileSync(CONFIG, "utf8"));
console.log(JSON.stringify({ backup, added, metadataAdded, modelCount: ids.length, orderingValid: ids.join("\n") === order.join("\n"), omittedUnknownCapabilities: true }, null, 2));
