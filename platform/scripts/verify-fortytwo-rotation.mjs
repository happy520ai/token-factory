// fortytwo 轮换验收：发一串带不同会话标识的请求，看引擎把它们摊到了几个账号。
//
// 用法：node scripts/verify-fortytwo-rotation.mjs [--count 12] [--model pool/fortytwo-deepseek-flash-free]
//
// 判读：命中 ≥3 个不同账号 = 轮换生效；全落在 1 个账号 = 仍是独占模式。
// 注意：本家排队重（TTFT 5–18s），12 条串行约 1.5–4 分钟属正常，别当挂死。
// 会话粘性是设计行为——同一会话固定同一账号，所以每条请求必须带不同 x-session-id。

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const MODEL = flag("model", "pool/fortytwo-deepseek-flash-free");
const COUNT = Number(flag("count", "12"));
const DATA_DIR = "F:/token管理工厂/platform/data";
const GATEWAY = process.env.GATEWAY_BASE || "http://127.0.0.1:8480";
const PROVIDER = "custom-28df1cb03f26";

const token = readFileSync(`${DATA_DIR}/zcode-token.txt`, "utf8").trim();

const before = new DatabaseSync(`${DATA_DIR}/engines/agent2api/agent2api.db`, { readOnly: true });
const startRow = before.prepare("select max(row_id) m from requests").get().m;
before.close();

const results = [];
for (let i = 0; i < COUNT; i += 1) {
  const started = Date.now();
  try {
    const res = await fetch(`${GATEWAY}/gw/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-session-id": `ft-rotate-verify-${Date.now()}-${i}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: `只回复两个字：可用 ${i}` }],
        max_tokens: 64,
        stream: false,
      }),
      signal: AbortSignal.timeout(180_000),
    });
    const body = await res.text();
    const ok = res.status === 200 && body.includes("可用");
    results.push({ i, status: res.status, ok, ms: Date.now() - started });
    console.log(`#${i} HTTP=${res.status} ${ok ? "ok" : "内容异常"} ${Date.now() - started}ms`);
  } catch (error) {
    results.push({ i, status: 0, ok: false, ms: Date.now() - started, error: error.message });
    console.log(`#${i} 失败：${error.message}`);
  }
}

const after = new DatabaseSync(`${DATA_DIR}/engines/agent2api/agent2api.db`, { readOnly: true });
const rows = after.prepare(
  "select account_name, status, duration_ms from requests where row_id > ? and provider = ? order by row_id",
).all(startRow, PROVIDER);
after.close();

const tally = new Map();
for (const row of rows) {
  const key = `${row.account_name}（HTTP ${row.status}）`;
  tally.set(key, (tally.get(key) ?? 0) + 1);
}

console.log(`\n模型 ${MODEL}：${rows.length} 条引擎记录`);
for (const [name, count] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${name}：${count} 次`);
}
const accounts = new Set(rows.map((row) => row.account_name)).size;
const okCount = results.filter((item) => item.ok).length;
const durations = results.filter((item) => item.ok).map((item) => item.ms).sort((a, b) => a - b);
const median = durations.length ? durations[Math.floor(durations.length / 2)] : null;
console.log(`\n成功请求 ${okCount}/${COUNT}；命中账号数 ${accounts}；耗时中位 ${median}ms`);
console.log(accounts >= 3 ? "✅ 轮换生效" : "❌ 流量仍集中在少数账号");
process.exitCode = accounts >= 3 && okCount === COUNT ? 0 : 1;
