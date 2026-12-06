// fortytwo 免费模型测速：直打上游，量首字延迟、总耗时、吞吐
//
// 用法：
//   FORTYTWO_KEY=sk-ft-v2-... node scripts/bench-fortytwo.mjs [--runs 5] [--out <报告json>]
//
// 口径与 bench-apifuli.mjs 保持一致：
//   ttftMs   首字延迟 = 收到第一个含正文的 SSE delta 的时间
//   totalMs  总耗时   = 收到 [DONE] / 流结束的时间
//   tokPerSec 生成吞吐 = completion_tokens ÷ (totalMs - ttftMs) 的秒数
// 上游挂住不关闭流的样本单独计数（stalled），不能混进速度统计当"快"。
// 只有 1 个模型可调，无需打乱顺序；但每轮之间留间隔，避免撞 429 污染样本。

const UPSTREAM = "https://api.fortytwo.network/v1";
const KEY = process.env.FORTYTWO_KEY || "";
const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const MODEL = flag("model", "deepseek/deepseek-v4.1-flash-1017:free");
const RUNS = Number(flag("runs", "5"));
const OUT = flag("out", "");
const MAX_TOKENS = Number(flag("max-tokens", "200"));
const TIMEOUT_MS = Number(flag("timeout", "180000"));
const GAP_MS = Number(flag("gap", "2000"));
const PROMPT = flag("prompt", "用三句话介绍一下杭州。");

if (!KEY) {
  console.error("缺少 FORTYTWO_KEY 环境变量");
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callModel({ stream }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(`${UPSTREAM}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: PROMPT }],
        max_tokens: MAX_TOKENS,
        stream,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, status: res.status, error: text.slice(0, 200) };
    }
    if (!stream) {
      const body = await res.json().catch(() => ({}));
      const usage = body?.usage ?? {};
      const totalMs = Date.now() - started;
      return {
        ok: true,
        totalMs,
        ttftMs: totalMs,
        promptTokens: Number(usage.prompt_tokens ?? 0),
        completionTokens: Number(usage.completion_tokens ?? 0),
      };
    }
    const STALL = Symbol("stall");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let ttftMs = null;
    let buffer = "";
    let usage = null;
    let contentChars = 0;
    let reasoningChars = 0;
    let stalled = false;
    for (;;) {
      let chunk;
      try {
        chunk = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve(STALL), 20000)),
        ]);
      } catch {
        break;
      }
      if (chunk === STALL) {
        stalled = true;
        break;
      }
      if (chunk.done) break;
      const now = Date.now();
      buffer += decoder.decode(chunk.value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        let json;
        try { json = JSON.parse(payload); } catch { continue; }
        if (json?.usage) usage = json.usage;
        const delta = json?.choices?.[0]?.delta;
        const piece = delta?.content ?? "";
        if (delta?.reasoning_content) reasoningChars += String(delta.reasoning_content).length;
        if (piece && ttftMs === null) ttftMs = now - started;
        contentChars += piece.length;
      }
    }
    try { await reader.cancel(); } catch { /* 已结束 */ }
    const totalMs = Date.now() - started;
    return {
      ok: true,
      totalMs,
      ttftMs: ttftMs ?? totalMs,
      promptTokens: Number(usage?.prompt_tokens ?? 0),
      completionTokens: Number(usage?.completion_tokens ?? 0),
      contentChars,
      reasoningChars,
      stalled,
    };
  } catch (error) {
    return { ok: false, status: 0, error: error.message, totalMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function main() {
  console.log(`模型：${MODEL}`);
  console.log(`口径：流式，max_tokens=${MAX_TOKENS}，${RUNS} 轮，轮间隔 ${GAP_MS}ms，prompt="${PROMPT}"\n`);
  const samples = [];
  for (let round = 0; round < RUNS; round += 1) {
    const sample = await callModel({ stream: true });
    samples.push(sample);
    const label = sample.ok
      ? `ttft=${sample.ttftMs}ms total=${sample.totalMs}ms tok=${sample.completionTokens} chars=${sample.contentChars}${sample.stalled ? " [挂住]" : ""}`
      : `失败 HTTP ${sample.status} ${String(sample.error ?? "").slice(0, 120)}`;
    console.log(`  #${round + 1} ${label}`);
    if (round < RUNS - 1) await sleep(GAP_MS);
  }

  const ok = samples.filter((item) => item.ok);
  const ttfts = ok.map((item) => item.ttftMs);
  const totals = ok.map((item) => item.totalMs);
  // 流式不回传 usage（tok 恒 0），用字符吞吐作主口径；token 换算系数由
  // 非流式 usage 实测定（中文 ~1.8 tok/char），只用于估算 tok/s。
  const speeds = ok
    .filter((item) => item.contentChars > 0 && item.totalMs > item.ttftMs)
    .map((item) => (item.contentChars * 1000) / (item.totalMs - item.ttftMs));
  const summary = {
    model: MODEL,
    runs: samples.length,
    ok: ok.length,
    fail: samples.length - ok.length,
    stalled: samples.filter((item) => item.stalled).length,
    ttftMedianMs: median(ttfts),
    ttftMinMs: ttfts.length ? Math.min(...ttfts) : null,
    ttftMaxMs: ttfts.length ? Math.max(...ttfts) : null,
    totalMedianMs: median(totals),
    totalMinMs: totals.length ? Math.min(...totals) : null,
    tokPerSecMedian: speeds.length ? median(speeds) : null,
    tokPerSecEstimated: speeds.length ? median(speeds) * 1.8 : null,
    completionTokensAvg: ok.length ? Math.round(ok.reduce((s, i) => s + (i.completionTokens || 0), 0) / ok.length) : 0,
    errors: samples.filter((item) => !item.ok).map((item) => `${item.status}:${item.error ?? ""}`.slice(0, 120)),
  };

  console.log("\n=== 汇总 ===");
  console.log(`成功 ${summary.ok}/${summary.runs}，挂住 ${summary.stalled}`);
  console.log(`首字延迟 中位 ${summary.ttftMedianMs}ms（${summary.ttftMinMs}–${summary.ttftMaxMs}ms）`);
  console.log(`总耗时   中位 ${summary.totalMedianMs}ms（最快 ${summary.totalMinMs}ms）`);
  console.log(`生成吞吐 中位 ${summary.tokPerSecMedian ? summary.tokPerSecMedian.toFixed(1) : "-"} 字符/s（≈${summary.tokPerSecEstimated ? summary.tokPerSecEstimated.toFixed(0) : "-"} tok/s，按 1.8 tok/char 估算）`);
  if (summary.errors.length) console.log(`失败：${summary.errors.join(" | ")}`);

  if (OUT) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(OUT, `${JSON.stringify({
      measuredAt: new Date().toISOString(),
      upstream: UPSTREAM,
      maxTokens: MAX_TOKENS,
      prompt: PROMPT,
      summary,
      samples,
    }, null, 2)}\n`, "utf8");
    console.log(`\n报告已写入 ${OUT}`);
  }
  return summary.fail ? 1 : 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
