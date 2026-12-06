// 2026-12-05 把 hexide 供应商暴露的对话模型从 gpt-6.2-* 换成 claude-sonnet-5-5。
// 依据：gpt-6.2-sol/astra 已 402 Insufficient balance（模型分池计费），
//       claude-sonnet-5-5 实测 200、最快 ~3s、且接受 reasoning_effort + max_completion_tokens。
// 幂等：可反复执行，每次先撤同名条目再重建。写完校验 JSON 与双清单一致性。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const CONFIG_JSON = "C:/Users/Administrator/.zcode/v2/config.json";
const PROVIDER_ID = "hexide";
const MODEL_ID = "claude-sonnet-5-5";
// 保守值：918,014 只在 gpt-6.2-* 路由上实测过，claude 路由未探窗。
// 填小了只会提前压缩（无损），填大了会在超窗时直接失败，所以取小。
const CONTEXT_WINDOW = 200000;
const MAX_OUTPUT_TOKENS = 128000;
const REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backups = [`${CONFIG}.bak-swap-claude-${stamp}`, `${CONFIG_JSON}.bak-swap-claude-${stamp}`];
copyFileSync(CONFIG, backups[0]);
copyFileSync(CONFIG_JSON, backups[1]);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const providerRules = json.config.providerConfigRules.providerRules;
const rule = providerRules.find((r) => r.providerId === PROVIDER_ID);
if (!rule) throw new Error(`provider_config.json 里没有 ${PROVIDER_ID} 规则，先跑 add-hexide-to-zcode.mjs`);

rule.config.personalModelIds = [MODEL_ID];
rule.config.modelOrder = [MODEL_ID];

const modelRules = json.config.modelConfigRules.providerModelRules;
for (let i = modelRules.length - 1; i >= 0; i -= 1) {
  if (modelRules[i].providerId === PROVIDER_ID) modelRules.splice(i, 1);
}
modelRules.push({
  modelId: MODEL_ID,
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

const cfg = JSON.parse(readFileSync(CONFIG_JSON, "utf8"));
cfg.provider ??= {};
const projection = cfg.provider[PROVIDER_ID];
if (!projection) throw new Error(`config.json 里没有 provider.${PROVIDER_ID} 投影`);
projection.models = {
  [MODEL_ID]: {
    limit: { context: CONTEXT_WINDOW, output: MAX_OUTPUT_TOKENS },
    modalities: { input: ["text", "image"], output: ["text"] },
  },
};

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
writeFileSync(CONFIG_JSON, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");

// 回读校验（optionSpecs 缺 map 会让整份配置加载失败、所有模型消失）
const check = JSON.parse(readFileSync(CONFIG, "utf8"));
const cRule = check.config.providerConfigRules.providerRules.find((r) => r.providerId === PROVIDER_ID);
const cModel = check.config.modelConfigRules.providerModelRules.find(
  (r) => r.providerId === PROVIDER_ID && r.modelId === MODEL_ID,
);
if (!cModel?.config?.optionSpecs?.reasoningLevel?.map) throw new Error("reasoningLevel 缺 CEL map");
if (!cModel.config.optionSpecs.maxOutputTokens.map) throw new Error("maxOutputTokens 缺 CEL map");
if (cRule.config.personalModelIds.join() !== cRule.config.modelOrder.join()) throw new Error("双清单不一致");
const cProj = JSON.parse(readFileSync(CONFIG_JSON, "utf8")).provider[PROVIDER_ID];
console.log("providerRule personalModelIds =", cRule.config.personalModelIds.join(","));
console.log("providerModelRules ctx =", cModel.config.properties.contextWindow, "output =", cModel.config.optionSpecs.maxOutputTokens.max);
console.log("config.json projection =", Object.keys(cProj.models).join(","), JSON.stringify(cProj.models[MODEL_ID].limit));
console.log("backups:", backups.join(" | "));
