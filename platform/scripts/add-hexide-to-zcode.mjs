// 把 Hexide 网关（gateway.hexide.fun）接进 ZCode 的自定义供应商。
//
// 生效源：~/.zcode/v2/provider_config.json
//   ① config.providerConfigRules.providerRules[]  → 新建 hexide 规则
//      （personalModelIds + modelOrder 双清单，必须同序同长）
//   ② config.modelConfigRules.providerModelRules[] → 两个对话模型的档位元数据
//   ③ ~/.zcode/v2/config.json 的 provider.<id>.models → 缓存投影（填齐最稳）
//
// 2026-12-04 直连实测结论（决定下面每一项取值）：
//   - 上游是 OpenAI 兼容，chat/completions 与 responses 都通；选 chat/completions，
//     因为内置规则里 openai-chat-completions 的通配 map 会同时发
//     thinking/enable_thinking/reasoning_effort/reasoning 四个字段，上游能吃下。
//   - reasoning_effort 只接受 low / medium / high / xhigh / max，
//     传 none / minimal 会被上游 400 拒掉。
//   - 工具调用、json_schema 输出、图片输入均实测通过。
//   - 生图模型（gpt-image-*）在对话端点返回 unsupported_endpoint，
//     ZCode 客户端也没有自定义供应商的生图协议，所以**不进 ZCode 对话列表**，
//     改走平台自己的生图入口（见 add-hexide-image-to-platform.mjs）。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const CONFIG_JSON = "C:/Users/Administrator/.zcode/v2/config.json";
const PROVIDER_ID = "hexide";
const PROVIDER_NAME = "Hexide 网关";
const BASE_URL = "https://gateway.hexide.fun/v1";
// 密钥不得入库：从环境变量读取，未设置时直接报错退出。
const API_KEY = process.env.HEXIDE_API_KEY?.trim();
if (!API_KEY) {
  console.error("缺少环境变量 HEXIDE_API_KEY，请先导出 Hexide 密钥再运行本脚本。");
  process.exit(1);
}

// 对话模型：上游实测评过 reasoning_effort 五档全通。
const CHAT_MODELS = ["gpt-6.2-astra", "gpt-6.2-sol"];

const CONTEXT_WINDOW = 400000;
const MAX_OUTPUT_TOKENS = 128000;
// 上游只接受这五档，写 none/minimal 会被 400 拒。
const REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-hexide-${stamp}`;
copyFileSync(CONFIG, backup);
const cfgBackup = `${CONFIG_JSON}.bak-add-hexide-${stamp}`;
copyFileSync(CONFIG_JSON, cfgBackup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const config = json.config;
const providerRules = config.providerConfigRules.providerRules;

// 幂等：同名规则先撤掉再重建，避免出现两条同名供应商。
const existing = providerRules.findIndex((rule) => rule.providerId === PROVIDER_ID);
if (existing >= 0) {
  providerRules.splice(existing, 1);
  console.log("已移除旧的 hexide 规则（幂等重建）");
}

providerRules.push({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  config: {
    group: "standard-personal",
    access: { type: "api-key", apiKey: API_KEY },
    api: { type: "openai-chat-completions", baseUrl: BASE_URL },
    personalModelIds: [...CHAT_MODELS],
    modelOrder: [...CHAT_MODELS],
  },
});
console.log(`已写入供应商规则 ${PROVIDER_ID}：${CHAT_MODELS.join(", ")}`);

// providerOrder：把 hexide 放在 coding-hub 后面，不动其它供应商的相对顺序。
if (!config.providerOrder.includes(PROVIDER_ID)) {
  const anchor = config.providerOrder.indexOf("coding-hub");
  config.providerOrder.splice(anchor >= 0 ? anchor + 1 : config.providerOrder.length, 0, PROVIDER_ID);
  console.log(`providerOrder 已插入 hexide（位置 ${config.providerOrder.indexOf(PROVIDER_ID)}）`);
}

// 第三处：档位元数据。map 必须自带，否则整份配置加载失败会让所有模型消失。
const modelRules = config.modelConfigRules.providerModelRules;
const target = modelRules.filter((rule) => rule.providerId === PROVIDER_ID);
for (let i = modelRules.length - 1; i >= 0; i -= 1) {
  if (modelRules[i].providerId === PROVIDER_ID) modelRules.splice(i, 1);
}

for (const modelId of CHAT_MODELS) {
  modelRules.push({
    modelId,
    providerId: PROVIDER_ID,
    config: {
      enabled: true,
      properties: {
        contextWindow: CONTEXT_WINDOW,
        inputFormat: { supportsImage: true, supportsVideo: false, supportsPdf: false },
        supportsToolCall: true,
        supportsJsonSchemaOutput: true,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: false,
      },
      optionSpecs: {
        reasoningLevel: {
          values: [...REASONING_LEVELS],
          map: '{"reasoning_effort": reasoningLevel}',
        },
        maxOutputTokens: {
          max: MAX_OUTPUT_TOKENS,
          map: "{'max_completion_tokens': maxOutputTokens}",
        },
      },
    },
  });
}
console.log(`已写入 ${CHAT_MODELS.length} 条档位元数据（${target.length} 条旧条目已替换）`);

// 第四处：config.json 的缓存投影。
const cfg = JSON.parse(readFileSync(CONFIG_JSON, "utf8"));
cfg.provider ??= {};
const projection = cfg.provider[PROVIDER_ID] ?? {
  name: PROVIDER_NAME,
  kind: "openai-compatible",
  options: { apiKey: API_KEY, baseURL: BASE_URL, apiKeyRequired: true },
  source: "custom",
  models: {},
};
projection.options ??= {};
projection.options.apiKey = API_KEY;
projection.options.baseURL = BASE_URL;
projection.options.apiKeyRequired = true;
projection.models ??= {};
for (const modelId of CHAT_MODELS) {
  projection.models[modelId] = {
    limit: { context: CONTEXT_WINDOW, output: MAX_OUTPUT_TOKENS },
    modalities: { input: ["text", "image"], output: ["text"] },
  };
}
cfg.provider[PROVIDER_ID] = projection;
writeFileSync(CONFIG_JSON, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
console.log("config.json 投影已补");

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
JSON.parse(readFileSync(CONFIG, "utf8")); // 写完校验 JSON 合法

const ids = providerRules.find((rule) => rule.providerId === PROVIDER_ID).config.personalModelIds;
const order = providerRules.find((rule) => rule.providerId === PROVIDER_ID).config.modelOrder;
if (ids.length !== order.length) throw new Error("personalModelIds 与 modelOrder 长度不一致");
for (const model of order) {
  if (!ids.includes(model)) throw new Error(`modelOrder 有 personalModelIds 没有的项：${model}`);
}

console.log(`\n备份：${backup}`);
console.log(`备份：${cfgBackup}`);
console.log(`personalModelIds=${ids.length} modelOrder=${order.length}（同序已校验）`);
