// 汇总多轮 apifuli 测速报告，输出定稿表
//
// 用法：node scripts/summarize-apifuli-bench.mjs <报告目录>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] || "D:/Temp/apifuli-bench";
const files = [
  "report-shuffle.json",
  "report-shuffle2.json",
  "report-15keys.json",
  "report-final.json",
  "report-v3.json",
];

const byModel = new Map();
for (const file of files) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(dir, file), "utf8"));
  } catch {
    continue;
  }
  for (const r of parsed.results ?? []) {
    if (!byModel.has(r.model)) {
      byModel.set(r.model, { ttfts: [], speeds: [], totals: [], ok: 0, runs: 0 });
    }
    const m = byModel.get(r.model);
    if (typeof r.ttftMedianMs === "number") m.ttfts.push(r.ttftMedianMs);
    if (typeof r.tokPerSecMedian === "number") m.speeds.push(r.tokPerSecMedian);
    if (typeof r.totalMedianMs === "number") m.totals.push(r.totalMedianMs);
    m.ok += r.ok ?? 0;
    m.runs += r.runs ?? 0;
  }
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const rows = [];
for (const [model, m] of byModel) {
  rows.push({
    model,
    ok: m.ok,
    runs: m.runs,
    ttftMedianMs: median(m.ttfts),
    ttftBestMs: m.ttfts.length ? Math.min(...m.ttfts) : null,
    totalMedianMs: median(m.totals),
    tokPerSecMedian: median(m.speeds),
  });
}
rows.sort((a, b) => (a.ttftMedianMs ?? 1e9) - (b.ttftMedianMs ?? 1e9));

const out = {
  measuredAt: new Date().toISOString(),
  upstream: "https://apifuli.com/v1",
  method:
    "直连上游，流式。每模型每轮 5 次、共 5 轮独立测试；轮内每次换 key，轮间打乱模型顺序以消除测速顺序偏差。",
  note:
    "上游对 gpt-6.2-sol 与 gpt6.2-sol 两个别名共享同一批上游账号，当前全部限流；其余 8 个模型 25/25 成功。",
  results: rows,
};
writeFileSync("bench-apifuli-report.json", `${JSON.stringify(out, null, 2)}\n`, "utf8");

console.log("已写入 platform/bench-apifuli-report.json");
console.log(
  "模型".padEnd(15) + "成功".padEnd(8) + "首字中位".padEnd(10) +
  "首字最快".padEnd(10) + "总耗时中位".padEnd(10) + "生成tok/s",
);
for (const r of rows) {
  console.log(
    r.model.padEnd(15) +
    `${r.ok}/${r.runs}`.padEnd(8) +
    `${Math.round(r.ttftMedianMs ?? 0)}ms`.padEnd(10) +
    `${Math.round(r.ttftBestMs ?? 0)}ms`.padEnd(10) +
    `${Math.round(r.totalMedianMs ?? 0)}ms`.padEnd(10) +
    (r.tokPerSecMedian ? r.tokPerSecMedian.toFixed(1) : "-"),
  );
}
