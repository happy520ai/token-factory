// apifuli 全池 key 连通性体检
//
// 用法：node scripts/apifuli-conn-check.mjs --file <key文件> [--model gpt-6.1-sol] [--concurrency 10]
//
// 目的：逐把验证 key 是否真能调用（不只是"建出了账号"）。
// 输出按状态码分桶 + 每个 key 的判定，便于定位是 key 失效还是上游限流。
//
// 判读要点（见记忆 apifuli-model-speed-benchmark）：
//   401/403 → key 无效或被禁
//   429    → 单 key 被限流（不代表 key 坏；换 key 再试通常通）
//   502/503 → 上游临时故障
//   200    → key 有效
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const KEY_FILE = flag("file", "");
const MODEL = flag("model", "gpt-6.1-sol");
const CONCURRENCY = Number(flag("concurrency", "10"));
const TIMEOUT_MS = Number(flag("timeout", "45000"));
const OUT = flag("out", "");

const keys = readFileSync(KEY_FILE, "utf8")
  .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

async function probe(key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch("https://apifuli.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: "只回复两个字：可用" }],
        max_tokens: 16,
        stream: false,
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    let message = "";
    if (res.status !== 200) {
      message = (text.match(/"message":"([^"]{0,80})/) || [])[1] || text.slice(0, 80);
    } else if (!text.includes("可用")) {
      message = "200 但内容异常";
    }
    return { status: res.status, ok: res.status === 200 && text.includes("可用"), ms: Date.now() - started, message };
  } catch (error) {
    return { status: 0, ok: false, ms: Date.now() - started, message: error.message.slice(0, 60) };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  console.log(`体检 ${keys.length} 把 key · 模型 ${MODEL} · 并发 ${CONCURRENCY}`);
  const results = new Array(keys.length);
  let cursor = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, keys.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= keys.length) return;
      results[index] = await probe(keys[index]);
      done += 1;
      if (done % 25 === 0 || done === keys.length) {
        console.log(`  进度 ${done}/${keys.length}`);
      }
    }
  });
  await Promise.all(workers);

  const buckets = new Map();
  for (const r of results) {
    const key = r.ok ? "200 可用" : `${r.status} ${r.message}`.slice(0, 70);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(results.indexOf(r));
  }

  console.log("\n=== 判定分桶 ===");
  for (const [label, indexes] of [...buckets].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${label}：${indexes.length} 把`);
  }

  const usable = results.filter((r) => r.ok);
  const okMs = usable.map((r) => r.ms).sort((a, b) => a - b);
  const median = okMs.length ? okMs[Math.floor(okMs.length / 2)] : null;

  // 不可用但可能是限流/上游故障的，单独列出以便复测。
  const softFail = results
    .map((r, i) => ({ ...r, index: i }))
    .filter((r) => !r.ok && (r.status === 429 || r.status === 0 || r.status >= 500));
  const hardFail = results
    .map((r, i) => ({ ...r, index: i }))
    .filter((r) => !r.ok && r.status >= 400 && r.status < 500 && r.status !== 429);

  console.log(`\n可用 ${usable.length}/${keys.length}`);
  if (median !== null) console.log(`可用样本耗时中位 ${median}ms`);
  if (softFail.length) {
    console.log(`\n软失败（限流/超时/上游故障，可复测）${softFail.length} 把：`);
    const byReason = new Map();
    for (const f of softFail) {
      const k = `${f.status} ${f.message}`.slice(0, 60);
      if (!byReason.has(k)) byReason.set(k, []);
      byReason.get(k).push(f.index);
    }
    for (const [reason, indexes] of byReason) {
      console.log(`  ${reason}：${indexes.length} 把（第 ${indexes.slice(0, 5).map((i) => i + 1).join(", ")} 行）`);
    }
  }
  if (hardFail.length) {
    console.log(`\n⚠️ 硬失败（401/403 等，key 不可用）${hardFail.length} 把：`);
    for (const f of hardFail) {
      console.log(`  第 ${f.index + 1} 行：${f.status} ${f.message}`);
    }
  }

  const report = {
    checkedAt: new Date().toISOString(),
    model: MODEL,
    total: keys.length,
    usable: usable.length,
    unusable: keys.length - usable.length,
    medianMs: median,
    buckets: [...buckets].map(([label, indexes]) => ({ label, count: indexes.length, lines: indexes.map((i) => i + 1) })),
    hardFailLines: hardFail.map((f) => f.index + 1),
    softFailLines: softFail.map((f) => f.index + 1),
  };
  if (OUT) {
    writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`\n报告已写入 ${OUT}`);
  }
  return hardFail.length > 0 ? 1 : 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
