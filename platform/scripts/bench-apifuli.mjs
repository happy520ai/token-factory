// apifuli 模型测速：直打上游，量首字延迟、总耗时、吞吐
//
// 用法：
//   node scripts/bench-apifuli.mjs --file <key文件> [--runs 3] [--out <报告json>]
//
// 为什么直打上游而不是走 8480 网关：
//   网关会做账号轮换 + 会话粘性，测出来的是「路由后的某一账号」速度，
//   无法归因到具体模型；要比较模型本身就得固定一把 key 直连。
//
// 指标口径：
//   ttftMs   首字延迟 = 收到第一个 SSE data 块的时间
//   totalMs  总耗时   = 收到 [DONE] 的时间
//   tokPerSec 生成吞吐 = completion_tokens ÷ (totalMs - ttftMs) 的秒数
//
// 注意：max_tokens 之外的参数按上游 OpenAI 兼容格式发；思考模型会带
// reasoning_content，计 token 时以 usage.completion_tokens 为准。

import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const KEY_FILE = flag("file", "");
const RUNS = Number(flag("runs", "3"));
const OUT = flag("out", "");
const UPSTREAM = "https://apifuli.com/v1";
// 固定的输出长度，让不同模型的吞吐可比。
const MAX_TOKENS = Number(flag("max-tokens", "200"));
const TIMEOUT_MS = Number(flag("timeout", "120000"));

const keys = readFileSync(KEY_FILE, "utf8")
  .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

async function callModel(key, model, { stream }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(`${UPSTREAM}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "用三句话介绍一下杭州。" }],
        max_tokens: MAX_TOKENS,
        stream,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, status: res.status, error: text.slice(0, 160) };
    }
    if (!stream) {
      const body = await res.json().catch(() => ({}));
      const usage = body?.usage ?? {};
      const totalMs = Date.now() - started;
      const completion = Number(usage.completion_tokens ?? 0);
      return {
        ok: true,
        status: res.status,
        totalMs,
        ttftMs: totalMs,
        promptTokens: Number(usage.prompt_tokens ?? 0),
        completionTokens: completion,
        totalTokens: Number(usage.total_tokens ?? 0),
      };
    }
    // 流式：记录首个内容块与结束时刻。
    // 上游有时不关闭连接（不收 [DONE] 就挂着），reader.read() 会永久阻塞，
    // 所以每个分块都套一个超时：超时即视为本次样本结束（已收到的内容照常算）。
    // 注意：正常结束也是 {done:true, value:undefined}，必须用独立哨兵区分，
    // 否则会把「正常结束」误判成「上游挂住」。
    const STALL = Symbol("stall");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let ttftMs = null;
    let buffer = "";
    let usage = null;
    let contentChars = 0;
    let stalled = false;
    for (;;) {
      let chunk;
      try {
        chunk = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve(STALL), 15000)),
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
        if (piece && ttftMs === null) ttftMs = now - started;
        contentChars += piece.length;
      }
    }
    try { await reader.cancel(); } catch { /* 已结束 */ }
    const totalMs = Date.now() - started;
    const completion = Number(usage?.completion_tokens ?? 0);
    return {
      ok: true,
      status: res.status,
      totalMs,
      ttftMs: ttftMs ?? totalMs,
      promptTokens: Number(usage?.prompt_tokens ?? 0),
      completionTokens: completion,
      totalTokens: Number(usage?.total_tokens ?? 0),
      contentChars,
      stalled,
    };
  } catch (error) {
    return { ok: false, status: 0, error: error.message, totalMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

async function listModels(key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(`${UPSTREAM}/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const body = await res.json().catch(() => ({}));
    return Array.isArray(body?.data) ? body.data.map((m) => m?.id).filter(Boolean) : [];
  } catch {
    return [];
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

function summarize(samples) {
  const ok = samples.filter((item) => item.ok);
  const fail = samples.length - ok.length;
  const ttfts = ok.map((item) => item.ttftMs).filter((v) => typeof v === "number");
  const totals = ok.map((item) => item.totalMs);
  const speeds = ok
    .map((item) => (item.completionTokens > 0 && item.totalMs > item.ttftMs
      ? (item.completionTokens * 1000) / (item.totalMs - item.ttftMs)
      : null))
    .filter((v) => typeof v === "number" && Number.isFinite(v));
  return {
    runs: samples.length,
    ok: ok.length,
    fail,
    // 上游挂住不关闭流的样本：单独计数，不能混进速度统计当"快"。
    stalled: samples.filter((item) => item.stalled).length,
    ttftMedianMs: median(ttfts),
    ttftMinMs: ttfts.length ? Math.min(...ttfts) : null,
    ttftMaxMs: ttfts.length ? Math.max(...ttfts) : null,
    totalMedianMs: median(totals),
    totalMinMs: totals.length ? Math.min(...totals) : null,
    tokPerSecMedian: speeds.length ? median(speeds) : null,
    completionTokensAvg: ok.length
      ? Math.round(ok.reduce((sum, item) => sum + (item.completionTokens || 0), 0) / ok.length)
      : 0,
    errors: samples.filter((item) => !item.ok).map((item) => `${item.status}:${item.error ?? ""}`.slice(0, 90)),
  };
}

async function main() {
  const primary = keys[0];
  const catalog = await listModels(primary);
  console.log(`上游目录（key ${primary.slice(0, 8)}…）：${catalog.length} 个模型`);
  console.log(catalog.join(", "));
  if (!catalog.length) {
    console.log("目录为空，无法测速。");
    return 1;
  }

  // 采样模式：
  //   interleaved（默认）每轮所有模型各打一次 —— 所有模型承受同样的上游负载，
  //     但同一把 key 上会同时挂 N 个请求，测到的延迟含自造并发。
  //   sequential 逐模型跑完再换下一个，每次换 key —— 最贴近池的真实用法
  //     （一次一个请求，摊到不同账号上），是速度排名的定稿口径。
  const rotate = args.includes("--rotate-keys");
  const sequential = args.includes("--sequential");
  const shuffle = args.includes("--shuffle");
  const samples = new Map(catalog.map((model) => [model, []]));

  if (sequential) {
    // 逐模型串行，但每轮把模型顺序打乱、每请求换一把 key。
    // 不打乱的话，先测的模型独占上游（上游内部有账号池，越到后面越挤），
    // 排名会系统性偏向目录里靠前的模型——这是必须消除的测速偏差。
    let requestIndex = 0;
    for (let round = 0; round < RUNS; round += 1) {
      const order = shuffle ? [...catalog].sort(() => Math.random() - 0.5) : catalog;
      for (const model of order) {
        const key = rotate ? keys[requestIndex % keys.length] : primary;
        requestIndex += 1;
        const sample = await callModel(key, model, { stream: true });
        samples.get(model).push(sample);
        const label = sample.ok
          ? `ttft=${sample.ttftMs}ms total=${sample.totalMs}ms tok=${sample.completionTokens}${sample.stalled ? " [挂住]" : ""}`
          : `失败 HTTP ${sample.status} ${String(sample.error ?? "").slice(0, 40)}`;
        console.log(`  ${model.padEnd(15)} #${round + 1} ${rotate ? `[key ${(requestIndex - 1) % keys.length}] ` : ""}${label}`);
      }
    }
  } else {
    for (let round = 0; round < RUNS; round += 1) {
      const key = rotate ? keys[round % keys.length] : primary;
      const batch = await Promise.all(catalog.map(async (model) => {
        const sample = await callModel(key, model, { stream: true });
        return { model, sample };
      }));
      for (const { model, sample } of batch) {
        samples.get(model).push(sample);
        const label = sample.ok
          ? `ttft=${sample.ttftMs}ms total=${sample.totalMs}ms tok=${sample.completionTokens}${sample.stalled ? " [挂住]" : ""}`
          : `失败 HTTP ${sample.status} ${String(sample.error ?? "").slice(0, 40)}`;
        console.log(`  轮${round + 1} ${model.padEnd(15)} ${label}`);
      }
    }
  }

  const results = [];
  for (const model of catalog) {
    results.push({ model, ...summarize(samples.get(model)) });
  }

  console.log("\n=== 汇总（按首字延迟中位数排序）===");
  const ranked = [...results].sort((a, b) => (a.ttftMedianMs ?? 1e9) - (b.ttftMedianMs ?? 1e9));
  console.log("模型".padEnd(18) + "成功".padEnd(6) + "首字中位".padEnd(12) + "首字最快".padEnd(12) + "总耗时中位".padEnd(12) + "生成tok/s".padEnd(12) + "挂住");
  for (const item of ranked) {
    console.log(
      item.model.padEnd(18) +
      `${item.ok}/${item.runs}`.padEnd(6) +
      `${item.ttftMedianMs ?? "-"}ms`.padEnd(12) +
      `${item.ttftMinMs ?? "-"}ms`.padEnd(12) +
      `${item.totalMedianMs ?? "-"}ms`.padEnd(12) +
      `${item.tokPerSecMedian ? item.tokPerSecMedian.toFixed(1) : "-"}`.padEnd(12) +
      String(item.stalled ?? 0),
    );
  }
  for (const item of results) {
    if (item.fail) console.log(`⚠️ ${item.model} 失败 ${item.fail} 次：${item.errors.join(" | ")}`);
  }

  if (OUT) {
    writeFileSync(OUT, `${JSON.stringify({
      measuredAt: new Date().toISOString(),
      keyCount: keys.length,
      runsPerModel: RUNS,
      maxTokens: MAX_TOKENS,
      upstream: UPSTREAM,
      catalog,
      results,
    }, null, 2)}\n`, "utf8");
    console.log(`\n报告已写入 ${OUT}`);
  }
  return 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
