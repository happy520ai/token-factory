// 给 XiaotuX Free 的别名补 ZCode 能力元数据（provider_config.json 的
// modelConfigRules.providerModelRules 里按 providerId=coding-hub 过滤的一段）。
//
// 形状照抄同族的 pool/casa-* 条目：properties 只给 8 个允许键里的
// contextWindow / inputFormat / supportsToolCall / supportsJsonSchemaOutput /
// supportsMidConversationSystem；optionSpecs 给 reasoningLevel 的档位表与
// maxOutputTokens 上限。
//
// 档位表用 minimal→max 六档（上游实测全接受）；default 取数组最后一个 = max，
// 与「网关侧绑定 reasoning=max」一致 —— 客户端即使不发档位，引擎也会注入 max。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const MODEL_ID = "pool/xiaotu-gpt-6.1-terra";

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-xiaotu-meta-${stamp}`;
copyFileSync(CONFIG, backup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const cfg = json?.config ?? (json.config = {});
cfg.modelConfigRules ??= {};
const list = cfg.modelConfigRules.providerModelRules ?? (cfg.modelConfigRules.providerModelRules = []);

const entry = {
  modelId: MODEL_ID,
  providerId: "coding-hub",
  config: {
    enabled: true,
    properties: {
      contextWindow: 1048576,
      inputFormat: { supportsImage: false },
      supportsToolCall: true,
      supportsJsonSchemaOutput: true,
      supportsMidConversationSystem: false,
    },
    optionSpecs: {
      reasoningLevel: { values: ["minimal", "low", "medium", "high", "xhigh", "max"] },
      maxOutputTokens: { max: 128000 },
    },
  },
};

const index = list.findIndex((r) => r.providerId === "coding-hub" && r.modelId === MODEL_ID);
if (index >= 0) {
  list[index] = entry;
} else {
  list.push(entry);
}

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
JSON.parse(readFileSync(CONFIG, "utf8"));

console.log(`备份：${backup}`);
console.log(`写入元数据：${MODEL_ID}`);
console.log(`providerModelRules 条数：${list.length}`);
