// kimi 池轮换验收：经网关发 N 个独立会话，看引擎把它们摊到几个账号。
//
// 用法：node scripts/verify-kimi-rotation.mjs [--model pool/kimi-for-coding] [--count 8]
//
// 判读：命中账号数 ≥2 = 池子在轮；全是 1 个 = 仍被独占。
// 注意 429/403 由引擎自动换号重试，只要最终 200 就算成功。

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const MODEL = flag("model", "pool/kimi-for-coding");
const COUNT = Number(flag("count", "8"));
const PROVIDER = flag("provider", "custom-8bf61bbafc17");
const DATA_DIR = "F:/token管理工厂/platform/data";
const GATEWAY = process.env.GATEWAY_BASE || "http://127.0.0.1:8480";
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
        "x-session-id": `kimi-rotate-${Date.now()}-${i}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: `只回复一个字：${"一二三四五六七八"[i]}` }],
        max_tokens: 800,
        reasoning_effort: "low",
        stream: false,
      }),
    });
    const body = await res.text();
    results.push({ i, status: res.status, ok: res.status === 200, ms: Date.now() - started });
    console.log(`#${i} HTTP=${res.status} ${Date.now() - started}ms ${res.ok ? "" : body.slice(0, 120)}`);
  } catch (error) {
    results.push({ i, status: 0, ok: false, ms: Date.now() - started, error: error.message });
    console.log(`#${i} 失败：${error.message}`);
  }
}

const after = new DatabaseSync(`${DATA_DIR}/engines/agent2api/agent2api.db`, { readOnly: true });
const rows = after
  .prepare("select account_name, status, duration_ms, attempts from requests where row_id > ? and provider = ? order by row_id")
  .all(startRow, PROVIDER);
after.close();

const tally = new Map();
for (const row of rows) {
  const key = `${row.account_name}（HTTP ${row.status}）`;
  tally.set(key, (tally.get(key) ?? 0) + 1);
}
console.log(`\n模型 ${MODEL}：${rows.length} 条引擎记录（含重试）`);
for (const [name, count] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${name}：${count} 次`);
}
const accounts = new Set(rows.map((r) => r.account_name)).size;
const okCount = results.filter((r) => r.ok).length;
console.log(`\n客户端成功 ${okCount}/${COUNT}；命中账号数 ${accounts}`);
console.log(accounts >= 2 && okCount === COUNT ? "✅ 轮换生效" : "❌ 未达预期");
process.exitCode = accounts >= 2 && okCount === COUNT ? 0 : 1;
