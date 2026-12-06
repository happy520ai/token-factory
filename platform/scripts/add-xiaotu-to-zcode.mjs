// 把 XiaotuX Free 的托管别名写进 ZCode 的模型选择列表。
// 生效源：~/.zcode/v2/provider_config.json 的 providerConfigRules.providerRules[]
// 里的 coding-hub 规则，personalModelIds + modelOrder 双清单（保持同序）。
//
// 2026-12-04 用户要求：只托管 gpt-6.1-terra，思考等级绑定最高档 max，
// 并出现在 ZCode 列表里。别名 pool/xiaotu-gpt-6.1-terra。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const CURRENT = ["pool/xiaotu-gpt-6.1-terra"];
// 本 provider 之前登记过的别名（换模型时一并撤下）。
const RETIRED = [];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-xiaotu-${stamp}`;
copyFileSync(CONFIG, backup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const rules = json?.config?.providerConfigRules?.providerRules ?? [];
const rule = rules.find((r) => r.providerId === "coding-hub");
if (!rule) throw new Error("找不到 coding-hub 的 providerRule");

rule.config ??= {};
const ids = rule.config.personalModelIds ?? (rule.config.personalModelIds = []);
const order = rule.config.modelOrder ?? (rule.config.modelOrder = []);

const stale = new Set([...RETIRED, ...CURRENT]);
const removed = new Set();
for (const list of [ids, order]) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (stale.has(list[i])) {
      removed.add(list[i]);
      list.splice(i, 1);
    }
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
console.log(`移除旧别名：${[...removed].join(", ") || "(无)"}`);
console.log(`写入新别名：${CURRENT.join(", ")}`);
console.log(`personalModelIds=${ids.length} modelOrder=${order.length}（同序已校验）`);
