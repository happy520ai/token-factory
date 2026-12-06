// 把 XiaotuX Free 的第二个别名（gpt-6.1-sol）写进 ZCode 模型选择列表。
// 与 terra 那条并列，两处清单同序追加。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const CURRENT = ["pool/xiaotu-gpt-6.1-terra", "pool/xiaotu-gpt-6.1-sol"];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-xiaotu-sol-${stamp}`;
copyFileSync(CONFIG, backup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const rules = json?.config?.providerConfigRules?.providerRules ?? [];
const rule = rules.find((r) => r.providerId === "coding-hub");
if (!rule) throw new Error("找不到 coding-hub 的 providerRule");

rule.config ??= {};
const ids = rule.config.personalModelIds ?? (rule.config.personalModelIds = []);
const order = rule.config.modelOrder ?? (rule.config.modelOrder = []);

// 摘掉本 provider 的旧条目再按固定顺序重排，保证两条 xiaotu 别名连续。
for (const list of [ids, order]) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].startsWith("pool/xiaotu-")) list.splice(i, 1);
  }
}
for (const model of CURRENT) {
  if (!ids.includes(model)) ids.push(model);
  if (!order.includes(model)) order.push(model);
}

if (ids.length !== order.length) {
  throw new Error(`两处长度不一致：personalModelIds=${ids.length} modelOrder=${order.length}`);
}
const idSet = new Set(ids);
for (const model of order) {
  if (!idSet.has(model)) throw new Error(`modelOrder 里有 personalModelIds 没有的项：${model}`);
}

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
JSON.parse(readFileSync(CONFIG, "utf8"));

console.log(`备份：${backup}`);
console.log(`写入别名：${CURRENT.join(", ")}`);
console.log(`personalModelIds=${ids.length} modelOrder=${order.length}（同序已校验）`);
