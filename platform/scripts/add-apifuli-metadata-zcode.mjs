// 给 apifuli 三个别名补 ZCode 的模型元数据（第三处清单）
//
// ZCode 侧模型要真正出现在选择列表，需要三处齐备：
//   ① providerConfigRules.providerRules[].config.personalModelIds  （有哪些）
//   ② 同上的 config.modelOrder                                      （什么顺序）
//   ③ modelConfigRules.providerModelRules[]                          （能力元数据）
// ①② 已由 add-apifuli-to-zcode.mjs 写过；③ 缺了会拿不到上下文/工具能力，
// 表现为模型不出现或出现后不可用。casa 三模型有 ③，可直接照抄形状。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const PROVIDER_ID = "coding-hub";

// 能力位来自实测：
//   tool call  → function calling 返回 finish_reason: tool_calls（gpt-6.2-sol）
//   json_schema→ response_format json_schema 返回合法 JSON（gpt-6-sol）
//   reasoning  → reasoning_effort 被接受但响应无 reasoning 字段，按不支持处理
//
// 上下文长度 2026-12-04 实测标定（此前 256000/32000 是「上游未声明取保守值」，
// 导致 ZCode 侧过早压缩会话，用户反馈「上下文太短」）：
//   · gpt-6.1-sol：917,649 / 919,051 tokens 通过，~925K 起报「exceeds the
//     context window」，边界 919K–925K
//   · gpt-6.2-astra：918,551 tokens 通过
//   · gpt-6-astra：按自家 tokenizer 计数 2,999,191 tokens 仍通过（计数口径不同，
//     约按字节，实际容量远大于另两个），按同一字符体量口径与家族值一致
//   · 三款 max_tokens=128000 均被接受
// 取家族标定值 918014（另两个 provider 对同家族模型也用这个数），对三款都安全。
const CONTEXT_WINDOW = 918014;
const MAX_OUTPUT_TOKENS = 128000;

const MODELS = [
  { id: "pool/apifuli-gpt-6-astra" },
  { id: "pool/apifuli-gpt-6.1-sol" },
  { id: "pool/apifuli-gpt-6-sol" },
  { id: "pool/apifuli-gpt-6-luna" },
  { id: "pool/apifuli-gpt-5.6-sol" },
  { id: "pool/apifuli-gpt-5.6-terra" },
  { id: "pool/apifuli-gpt-5.6-luna" },
];
// 换模型后要撤下的旧别名元数据，否则 ZCode 侧仍留着已不存在的模型。
// 2026-12-06：gpt-6.2-astra / gpt-6.2-sol 已被上游下架，元数据一并撤掉。
const RETIRED = [
  "pool/apifuli-gpt-6.2-astra",
  "pool/apifuli-gpt-6.2-sol",
];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-apifuli-meta-${stamp}`;
copyFileSync(CONFIG, backup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const rules = json?.config?.modelConfigRules?.providerModelRules;
if (!Array.isArray(rules)) throw new Error("找不到 modelConfigRules.providerModelRules");

let added = 0;
// 先撤掉旧别名的元数据（只撤本 provider 的 apifuli-*，不动别家模型）。
for (let i = rules.length - 1; i >= 0; i -= 1) {
  const rule = rules[i];
  if (rule.providerId === PROVIDER_ID && RETIRED.includes(rule.modelId)) {
    console.log(`已移除旧别名元数据 ${rule.modelId}`);
    rules.splice(i, 1);
  }
}

for (const model of MODELS) {
  const existing = rules.find((r) => r.providerId === PROVIDER_ID && r.modelId === model.id);
  if (existing) {
    // 已存在就更新容量数值（旧条目是 256000/32000 的保守估值，必须覆盖）。
    existing.config ??= {};
    existing.config.enabled = true;
    existing.config.properties ??= {};
    existing.config.properties.contextWindow = CONTEXT_WINDOW;
    existing.config.optionSpecs ??= {};
    existing.config.optionSpecs.maxOutputTokens = { max: MAX_OUTPUT_TOKENS };
    console.log(`${model.id} 元数据已更新：contextWindow=${CONTEXT_WINDOW} maxOutput=${MAX_OUTPUT_TOKENS}`);
    continue;
  }
  rules.push({
    modelId: model.id,
    providerId: PROVIDER_ID,
    config: {
      enabled: true,
      properties: {
        contextWindow: CONTEXT_WINDOW,
        // strict Zod 校验：inputFormat 必须是对象，不是字符串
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
  added += 1;
  console.log(`${model.id} 已补元数据`);
}

// 顺手把 config.json 的模型投影补上（记忆里记的是「投影不同步也不丢」，但填齐最稳）
const CONFIG_JSON = "C:/Users/Administrator/.zcode/v2/config.json";
const cfgBackup = `${CONFIG_JSON}.bak-add-apifuli-${stamp}`;
copyFileSync(CONFIG_JSON, cfgBackup);
const cfg = JSON.parse(readFileSync(CONFIG_JSON, "utf8"));
const projection = cfg?.provider?.[PROVIDER_ID]?.models;
if (projection && typeof projection === "object") {
  // 撤掉旧别名的投影，避免 ZCode 侧还留着已不存在的模型。
  for (const stale of RETIRED) {
    if (projection[stale]) {
      delete projection[stale];
      console.log(`config.json 投影已移除 ${stale}`);
    }
  }
  for (const model of MODELS) {
    if (projection[model.id]) {
      // 已存在就更新容量（旧的 256000/32000 必须覆盖）。
      projection[model.id].limit = { context: CONTEXT_WINDOW, output: MAX_OUTPUT_TOKENS };
      console.log(`config.json 投影已更新 ${model.id}`);
      continue;
    }
    projection[model.id] = {
      limit: { context: CONTEXT_WINDOW, output: MAX_OUTPUT_TOKENS },
      modalities: { input: ["text"], output: ["text"] },
    };
    console.log(`config.json 投影已补 ${model.id}`);
  }
  writeFileSync(CONFIG_JSON, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
} else {
  console.log("config.json 没有 provider.coding-hub.models 投影，跳过（不影响显示）");
}

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
JSON.parse(readFileSync(CONFIG, "utf8"));

console.log(`\n备份：${backup}`);
console.log(`本次新增元数据 ${added} 条`);
console.log(
  `providerModelRules 中 coding-hub 现有 ${
    rules.filter((r) => r.providerId === PROVIDER_ID).length
  } 条`,
);
