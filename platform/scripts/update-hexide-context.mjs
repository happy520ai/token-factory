// 按实测值更新 Hexide 模型的 contextWindow。
//
// 背景：接入时上游 /v1/models 没有任何上下文长度字段，400000 是保守占位值。
// 2026-12-04 用大 prompt 阶梯实测（gpt-6.2-sol，串行单发以避开 TPM 限流）：
//   222,640 / 426,639 / 498,639 / 738,640 token 均返回 200；
//   ~1.04M token 首次返回 503（瞬时），复测结果见 CHANGELOG / 记忆。
// 这里按实测确认过的下界填，不用猜测值。
//
// 三处都要改：providerModelRules.properties.contextWindow、
// config.json 投影里的 limit.context。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const CONFIG_JSON = "C:/Users/Administrator/.zcode/v2/config.json";
const PROVIDER_ID = "hexide";

// 实测确认可用的最大 prompt_tokens（见文件头）。改这里必须同步改上方注释。
const CONTEXT_WINDOW = Number(process.argv[2] ?? 0);

if (!Number.isInteger(CONTEXT_WINDOW) || CONTEXT_WINDOW < 1000) {
  throw new Error(
    `用法：node update-hexide-context.mjs <contextWindow 整数>\n` +
      `例：node update-hexide-context.mjs 738640`,
  );
}

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
copyFileSync(CONFIG, `${CONFIG}.bak-hexide-ctx-${stamp}`);
copyFileSync(CONFIG_JSON, `${CONFIG_JSON}.bak-hexide-ctx-${stamp}`);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const rules = json.config.modelConfigRules.providerModelRules.filter(
  (rule) => rule.providerId === PROVIDER_ID,
);
if (!rules.length) throw new Error(`找不到 providerId=${PROVIDER_ID} 的模型规则`);

for (const rule of rules) {
  rule.config.properties ??= {};
  rule.config.properties.contextWindow = CONTEXT_WINDOW;
  console.log(`${rule.modelId}: contextWindow=${CONTEXT_WINDOW}`);
}

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
JSON.parse(readFileSync(CONFIG, "utf8"));

// config.json 缓存投影同步，避免两处数字打架。
const cfg = JSON.parse(readFileSync(CONFIG_JSON, "utf8"));
const projection = cfg.provider?.[PROVIDER_ID]?.models;
if (projection) {
  for (const [modelId, entry] of Object.entries(projection)) {
    entry.limit ??= {};
    entry.limit.context = CONTEXT_WINDOW;
    console.log(`projection ${modelId}: context=${CONTEXT_WINDOW}`);
  }
  writeFileSync(CONFIG_JSON, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  JSON.parse(readFileSync(CONFIG_JSON, "utf8"));
} else {
  console.log("config.json 没有 hexide 投影，跳过（不影响显示）");
}

console.log(`\n备份：${CONFIG}.bak-hexide-ctx-${stamp}`);
