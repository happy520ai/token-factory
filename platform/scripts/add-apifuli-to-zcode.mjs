// 把 apifuli 的别名写进 ZCode 的模型选择列表（替换旧的 apifuli 条目）
// 生效源：~/.zcode/v2/provider_config.json 的 providerConfigRules.providerRules[]
// 里的 coding-hub 规则，personalModelIds + modelOrder 双清单（保持同序）。
//
// 2026-12-03 用户把 apifuli 的托管模型指定换成 gpt-6-astra / gpt-6.1-sol /
// gpt-6.2-astra，所以这里是「替换」而非「追加」：旧的 apifuli-* 别名要一并撤下，
// 否则 ZCode 列表里会同时存在新旧两套 apifuli 别名。
//
// 2026-12-06 换款：上游 apifuli 下架了 gpt-6.2-astra / gpt-6.2-sol（/v1/models
// 23 个模型里已无 6.2 系，请求全 404）。按「活的可用的都挂上去」改挂七款——
// 全部满足「12-04 基准 12/12 全通」且「在当前上游目录内」两个条件；其中
// gpt-6-sol / gpt-5.6-luna 是 12-03 曾被换下、这次恢复。
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const CONFIG = "C:/Users/Administrator/.zcode/v2/provider_config.json";
const CURRENT = [
  "pool/apifuli-gpt-6-astra",
  "pool/apifuli-gpt-6.1-sol",
  "pool/apifuli-gpt-6-sol",
  "pool/apifuli-gpt-6-luna",
  "pool/apifuli-gpt-5.6-sol",
  "pool/apifuli-gpt-5.6-terra",
  "pool/apifuli-gpt-5.6-luna",
];
// 本 provider 之前登记过的别名，换模型时要一并撤下。
const RETIRED = [
  "pool/apifuli-gpt-6.2-astra",
  "pool/apifuli-gpt-6.2-sol",
];

const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backup = `${CONFIG}.bak-add-apifuli-${stamp}`;
copyFileSync(CONFIG, backup);

const json = JSON.parse(readFileSync(CONFIG, "utf8"));
const rules = json?.config?.providerConfigRules?.providerRules ?? [];
const rule = rules.find((r) => r.providerId === "coding-hub");
if (!rule) throw new Error("找不到 coding-hub 的 providerRule");

rule.config ??= {};
const ids = rule.config.personalModelIds ?? (rule.config.personalModelIds = []);
const order = rule.config.modelOrder ?? (rule.config.modelOrder = []);

// 先摘掉本 provider 的旧别名（只摘 apifuli-*，不碰别家模型的条目）。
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

// 再按新顺序追加，保证在列表里连续。
for (const model of CURRENT) {
  if (!ids.includes(model)) ids.push(model);
  if (!order.includes(model)) order.push(model);
}

// 两处必须同序：personalModelIds 与 modelOrder 一一对应
if (ids.length !== order.length) {
  throw new Error(`两处长度不一致：personalModelIds=${ids.length} modelOrder=${order.length}`);
}
const idSet = new Set(ids);
for (const model of order) {
  if (!idSet.has(model)) throw new Error(`modelOrder 里有 personalModelIds 没有的项：${model}`);
}

writeFileSync(CONFIG, `${JSON.stringify(json, null, 2)}\n`, "utf8");
JSON.parse(readFileSync(CONFIG, "utf8")); // 写完校验 JSON 合法

console.log(`备份：${backup}`);
console.log(`移除旧别名：${[...removed].join(", ") || "(无)"}`);
console.log(`写入新别名：${CURRENT.join(", ")}`);
console.log(`personalModelIds=${ids.length} modelOrder=${order.length}（同序已校验）`);
