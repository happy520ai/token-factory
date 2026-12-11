// 将 Asari 别名写入 ZCode 模型选择列表（原子写 + 改后必查 + 失败自动回滚）。
// 能力均以 2026-12-11 上游与网关实测为准：
//   - 流式含 usage、工具调用（网关流式回 function_call）→ supportsToolCall: true
//   - response_format=json_schema 实调返回合法 JSON → supportsJsonSchemaOutput: true
//   - 图像输入实调返回正确描述（1px 红图 → "Red"）→ supportsImage: true
//   - 会话中间 system 消息 200 → supportsMidConversationSystem: true
//   - reasoning_effort 接受 low/medium/high/xhigh/max/minimal/none；
//     传 ultra/disabled/未知值上游回 502 "inference backend unreachable"（不是站点宕机），故不登记
//   - 目录标 max_model_len=1048576 / max_output_tokens=393216
import { copyFileSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const PROVIDER_ID = "coding-hub";
const MODELS = ["pool/asari-deepseek-v4.1-flash-1017"];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-asari-${stamp}`;
copyFileSync(CONFIG, backup);

const original = readFileSync(CONFIG, "utf8");
const json = JSON.parse(original);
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
if (ids.length !== order.length || order.some((m) => !ids.includes(m))) {
  throw new Error("personalModelIds / modelOrder 不一致");
}

const modelRules = json?.config?.modelConfigRules?.providerModelRules;
if (!Array.isArray(modelRules)) throw new Error("找不到 modelConfigRules.providerModelRules");
let metadataAdded = 0;
for (const modelId of MODELS) {
  const props = {
    contextWindow: 1048576,
    inputFormat: { supportsText: true, supportsImage: true },
    supportsToolCall: true,
    supportsJsonSchemaOutput: true,
    supportsMidConversationSystem: true,
  };
  const specs = {
    reasoningLevel: { values: ["low", "medium", "high", "xhigh", "max"] },
    maxOutputTokens: { max: 393216 },
  };
  const existing = modelRules.find((item) => item.providerId === PROVIDER_ID && item.modelId === modelId);
  if (existing) {
    existing.config ??= {};
    existing.config.enabled = true;
    existing.config.properties = { ...(existing.config.properties ?? {}), ...props };
    existing.config.optionSpecs = { ...(existing.config.optionSpecs ?? {}), ...specs };
    continue;
  }
  modelRules.push({
    modelId,
    providerId: PROVIDER_ID,
    config: { enabled: true, properties: props, optionSpecs: specs },
  });
  metadataAdded += 1;
}

// 原子写：临时文件 -> 回读可解析 -> rename 覆盖
const tmp = `${CONFIG}.tmp-add-asari-${stamp}`;
const next = `${JSON.stringify(json, null, 2)}\n`;
try {
  writeFileSync(tmp, next, "utf8");
  const check = JSON.parse(readFileSync(tmp, "utf8"));
  const checkRules = check?.config?.providerConfigRules?.providerRules ?? [];
  if (check?.schemaVersion !== 1) throw new Error("schemaVersion 不是 1");
  if (checkRules.length < providersBefore) throw new Error("供应商数量减少");
  const checkIds = checkRules.find((item) => item.providerId === PROVIDER_ID)?.config?.personalModelIds ?? [];
  if (checkIds.length < idsBefore) throw new Error("模型数量减少");
  const checkModelRules = check?.config?.modelConfigRules?.providerModelRules ?? [];
  const missing = MODELS.filter((m) => !checkModelRules.some((r) => r.providerId === PROVIDER_ID && r.modelId === m));
  if (missing.length) throw new Error(`模型规则缺失：${missing.join(",")}`);
  renameSync(tmp, CONFIG);
} catch (error) {
  try { unlinkSync(tmp); } catch { /* temp may not exist */ }
  writeFileSync(CONFIG, original, "utf8");
  throw new Error(`写入失败已回滚原配置：${error.message}`);
}

const after = JSON.parse(readFileSync(CONFIG, "utf8"));
const afterRules = after?.config?.providerConfigRules?.providerRules ?? [];
if (after?.schemaVersion !== 1) { writeFileSync(CONFIG, original, "utf8"); throw new Error("落盘后 schemaVersion 异常，已回滚"); }
if (afterRules.length < providersBefore) { writeFileSync(CONFIG, original, "utf8"); throw new Error("落盘后供应商减少，已回滚"); }

console.log(JSON.stringify({
  backup,
  added,
  metadataAdded,
  providerCount: afterRules.length,
  modelCount: ids.length,
  orderingValid: ids.join("\n") === order.join("\n"),
}, null, 2));
