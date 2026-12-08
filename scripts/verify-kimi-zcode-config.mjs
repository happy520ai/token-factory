// 校验 kimi 在 ZCode 侧已切换为 coding-hub 池入口（pool/kimi-for-coding），
// 且直连 provider kimi 已撤除。四处：provider_config.json 三处 + config.json 无 kimi 投影。
// 用法: node scripts/verify-kimi-zcode-config.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const v2 = path.join(os.homedir(), '.zcode', 'v2');
const pj = read(path.join(v2, 'provider_config.json'));
const cj = read(path.join(v2, 'config.json'));

const fail = (msg) => {
  console.error('KIMI_ZCODE_CONFIG_FAIL ' + msg);
  process.exit(1);
};

const MODEL = 'pool/kimi-for-coding';

// ① 直连 provider 已撤
if (pj.config.providerConfigRules.providerRules.some((r) => r.providerId === 'kimi')) fail('直连 provider kimi 仍存在');
if (pj.config.providerOrder.includes('kimi')) fail('providerOrder 仍含 kimi');
if (pj.config.modelConfigRules.providerModelRules.some((x) => x.providerId === 'kimi')) fail('providerModelRules 仍含 kimi');
if (cj.provider?.kimi) fail('config.json 仍含 provider.kimi 投影');

// ② coding-hub 双清单含 pool/kimi-for-coding 且同序等长
const hub = pj.config.providerConfigRules.providerRules.find((r) => r.providerId === 'coding-hub');
if (!hub) fail('缺 coding-hub 规则');
if (!hub.config.personalModelIds.includes(MODEL)) fail('coding-hub personalModelIds 缺 ' + MODEL);
if (!hub.config.modelOrder.includes(MODEL)) fail('coding-hub modelOrder 缺 ' + MODEL);
if (hub.config.personalModelIds.length !== hub.config.modelOrder.length) fail('coding-hub 双清单长度不等');
const i = hub.config.personalModelIds.indexOf(MODEL);
if (hub.config.modelOrder[i] !== MODEL) fail('coding-hub 双清单不同序');

// ③ 元数据
const pmr = pj.config.modelConfigRules.providerModelRules.find(
  (x) => x.providerId === 'coding-hub' && x.modelId === MODEL
);
if (!pmr) fail('providerModelRules 缺 ' + MODEL);
if (pmr.config.properties.contextWindow !== 1048576) fail('contextWindow 应为 1048576');
if (!pmr.config.optionSpecs.reasoningLevel.map) fail('reasoningLevel 缺 CEL map');
if (!pmr.config.optionSpecs.maxOutputTokens.map) fail('maxOutputTokens 缺 CEL map');

console.log(`KIMI_ZCODE_CONFIG_OK coding-hub 池入口 ${MODEL} 已就位（模型数 ${hub.config.personalModelIds.length}）`);
