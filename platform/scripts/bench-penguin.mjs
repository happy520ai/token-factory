#!/usr/bin/env node
/**
 * Penguin 池测速。
 *
 * 两个阶段：
 *   models  走本机网关 /gw/v1/chat/completions（ZCode 实际链路：网关 → MMSP 桥 → 上游），
 *           对池内每个模型多轮流式请求。
 *   keys    用每个账号的 Chrome profile 取回自己的 key（只在内存里，不打印），
 *           直连 https://go.penguin.ooo/api/v1/stream 各打一次，验证 8 把 key 都能单独用。
 *
 * 口径（与 bench-fortytwo / bench-apifuli 一致）：
 *   headerMs  响应头到达（网关开始回流的时刻）
 *   firstMs   首个事件到达（含思考增量）
 *   ttftMs    首个正文 / 工具参数到达（用户看到第一个字的时刻）
 *   totalMs   流结束（[DONE]）
 *   tokPerSec = completion_tokens ÷ (totalMs - firstMs)；思考 token 也算输出。
 *
 * 用法：
 *   node scripts/bench-penguin.mjs                      # 11 个模型 × 2 轮 + 8 把 key
 *   node scripts/bench-penguin.mjs --stage models --runs 3
 *   node scripts/bench-penguin.mjs --concurrency 8      # 追加并发吞吐
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const PLATFORM_DIR = join(here, "..");
const DATA_DIR = join(PLATFORM_DIR, "data");
const PROFILES_DIR = join(DATA_DIR, "penguin-profiles");
const CHROME = process.env.PENGUIN_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PLATFORM = process.env.PLATFORM_BASE || "http://127.0.0.1:8480";
const MMSP = "https://go.penguin.ooo/api/v1/stream";
const SITE = "https://go.penguin.ooo/";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const STAGE = flag("stage", "all");
const RUNS = Number(flag("runs", "2"));
const CONCURRENCY = Number(flag("concurrency", "0"));
const TIMEOUT_MS = Number(flag("timeout", "180000"));
const GAP_MS = Number(flag("gap", "800"));
const MAX_TOKENS = Number(flag("max-tokens", "1024"));
const PROMPT = flag("prompt", "Reply with exactly this sentence and nothing else: The quick brown fox jumps over the lazy dog.");
const OUT = flag("out", join(PLATFORM_DIR, "bench-penguin-report.json"));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adminToken = () => readFileSync(join(DATA_DIR, "admin-token.txt"), "utf8").trim();
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function loadPlaywright() {
  const require = createRequire(join(PLATFORM_DIR, "package.json"));
  for (const name of ["playwright-core", "playwright"]) {
    try { return require(name); } catch { /* next */ }
  }
  throw new Error("找不到 playwright-core：请在 platform 目录执行 npm install");
}

/** 逐块读 SSE，返回统一计时样本。parseFrame(json, now) 返回 {text, thinking, tool, usage, error}。 */
async function readSse(response, started, parseFrame) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let headerMs = Date.now() - started;
  let firstMs = null;
  let ttftMs = null;
  let usage = null;
  let textChars = 0;
  let thinkChars = 0;
  let sawTool = false;
  let deltas = 0;
  let error = null;

  const handle = (payload, now) => {
    if (!payload || payload === "[DONE]") return;
    let json;
    try { json = JSON.parse(payload); } catch { return; }
    const parsed = parseFrame(json, now);
    if (parsed.error) { error = parsed.error; return; }
    if (parsed.thinking) {
      if (firstMs === null) firstMs = now;
      thinkChars += parsed.thinking.length;
    }
    if (parsed.text) {
      deltas += 1;
      if (firstMs === null) firstMs = now;
      if (ttftMs === null) ttftMs = now;
      textChars += parsed.text.length;
    }
    if (parsed.tool) {
      if (firstMs === null) firstMs = now;
      if (ttftMs === null) ttftMs = now;
      sawTool = true;
    }
    if (parsed.usage) usage = parsed.usage;
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const now = Date.now() - started;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const payload = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("");
      handle(payload, now);
      boundary = buffer.indexOf("\n\n");
    }
  }
  const totalMs = Date.now() - started;
  return {
    headerMs,
    firstMs: firstMs ?? totalMs,
    ttftMs: ttftMs ?? (firstMs ?? totalMs),
    totalMs,
    textChars,
    thinkChars,
    sawTool,
    deltas,
    usage,
    error,
  };
}

async function gatewayCall(model, prompt = PROMPT) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(`${PLATFORM}/gw/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken()}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: `penguin-${model}`,
        messages: [{ role: "user", content: prompt }],
        max_tokens: MAX_TOKENS,
        stream: true,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return { ok: false, status: response.status, error: body.slice(0, 300) };
    }
    const sample = await readSse(response, started, (json) => {
      if (json?.error) return { error: String(json.error.message || json.error.code || "stream error").slice(0, 200) };
      const delta = json?.choices?.[0]?.delta;
      const usage = json?.usage
        ? {
            prompt: num(json.usage.prompt_tokens),
            completion: num(json.usage.completion_tokens),
            total: num(json.usage.total_tokens),
          }
        : null;
      return {
        text: typeof delta?.content === "string" ? delta.content : "",
        thinking: typeof delta?.reasoning_content === "string" ? delta.reasoning_content : "",
        tool: Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0,
        usage,
      };
    });
    if (sample.error) return { ok: false, status: 200, error: sample.error };
    const completion = sample.usage?.completion ?? Math.round((sample.textChars + sample.thinkChars) / 4);
    return {
      ok: true,
      status: 200,
      ...sample,
      completionTokens: completion,
      tokPerSec: completion > 0 && sample.totalMs - sample.firstMs >= 250 && sample.deltas >= 2
        ? Number((completion / ((sample.totalMs - sample.firstMs) / 1000)).toFixed(1))
        : null,
      burst: sample.deltas < 2 || sample.totalMs - sample.firstMs < 250,
    };
  } catch (error) {
    return { ok: false, status: 0, error: error?.name === "AbortError" ? `timeout ${TIMEOUT_MS}ms` : String(error?.message || error).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/** 直连 MMSP（单把 key，绕开网关），用于 key 级验证。 */
async function mmspCall(apiKey, model = "gemini-3.6-flash", prompt = PROMPT) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(MMSP, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content_items: [{ type: "text.done", text: prompt }] }],
        config: { max_tokens: MAX_TOKENS },
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return { ok: false, status: response.status, error: body.slice(0, 300) };
    }
    const sample = await readSse(response, started, (json) => {
      const items = Array.isArray(json.content_items) ? json.content_items : [];
      let text = "";
      let thinking = "";
      let tool = false;
      let usage = null;
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "text.delta" || item.type === "text.done") text += typeof item.text === "string" ? item.text : "";
        else if (item.type === "thinking.delta" || item.type === "thinking.done") thinking += typeof item.thinking === "string" ? item.thinking : "";
        else if (item.type === "tool_call.delta" || item.type === "tool_call.done") tool = true;
      }
      if (json.event_type === "stop" && json.usage_metadata) {
        const u = json.usage_metadata;
        usage = {
          prompt: num(u.prompt_tokens),
          completion: num(u.response_tokens) + num(u.thoughts_tokens),
          total: num(u.prompt_tokens) + num(u.response_tokens) + num(u.thoughts_tokens),
        };
      }
      return { text, thinking, tool, usage };
    });
    if (sample.error) return { ok: false, status: 200, error: sample.error };
    if (!sample.usage && !sample.textChars && !sample.thinkChars) {
      return { ok: false, status: 200, error: "空响应（无 text/thinking/usage）" };
    }
    const completion = sample.usage?.completion ?? Math.round((sample.textChars + sample.thinkChars) / 4);
    return {
      ok: true,
      status: 200,
      ...sample,
      completionTokens: completion,
      tokPerSec: completion > 0 && sample.totalMs - sample.firstMs >= 250 && sample.deltas >= 2
        ? Number((completion / ((sample.totalMs - sample.firstMs) / 1000)).toFixed(1))
        : null,
      burst: sample.deltas < 2 || sample.totalMs - sample.firstMs < 250,
    };
  } catch (error) {
    return { ok: false, status: 0, error: error?.name === "AbortError" ? `timeout ${TIMEOUT_MS}ms` : String(error?.message || error).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

function median(values) {
  const list = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : Math.round((list[mid - 1] + list[mid]) / 2);
}

async function benchModels() {
  const config = await fetch(`${PLATFORM}/api/penguin`, {
    headers: { authorization: `Bearer ${adminToken()}` },
    signal: AbortSignal.timeout(30_000),
  }).then((r) => r.json());
  const models = Array.isArray(config.models) ? config.models : [];
  if (!models.length) throw new Error("池内没有模型，先配置 /api/penguin");
  console.log(`\n== 模型测速：${models.length} 个 × ${RUNS} 轮（链路 8480 → MMSP 桥 → Penguin）==`);
  const rows = [];
  for (const model of models) {
    const samples = [];
    for (let run = 1; run <= RUNS; run += 1) {
      const sample = await gatewayCall(model);
      samples.push(sample);
      if (sample.ok) {
        console.log(`  ${model} #${run}  header ${sample.headerMs}ms · 首字 ${sample.ttftMs}ms · 总 ${sample.totalMs}ms · ${sample.completionTokens} tok · ${sample.tokPerSec ?? "-"} tok/s`);
      } else {
        console.log(`  ${model} #${run}  ✗ ${sample.status} ${sample.error}`);
      }
      if (run < RUNS) await sleep(GAP_MS);
    }
    const good = samples.filter((s) => s.ok);
    rows.push({
      model,
      runs: samples.length,
      ok: good.length,
      headerMs: median(good.map((s) => s.headerMs)),
      ttftMs: median(good.map((s) => s.ttftMs)),
      totalMs: median(good.map((s) => s.totalMs)),
      completionTokens: median(good.map((s) => s.completionTokens)),
      tokPerSec: median(good.map((s) => s.tokPerSec)),
      thinking: good.some((s) => s.thinkChars > 0),
      burst: good.every((s) => s.burst),
      deltas: median(good.map((s) => s.deltas)),
      errors: samples.filter((s) => !s.ok).map((s) => `${s.status}:${s.error}`),
      samples: samples.map(({ ok, status, headerMs, firstMs, ttftMs, totalMs, completionTokens, tokPerSec, textChars, thinkChars, error }) => ({
        ok, status, headerMs, firstMs, ttftMs, totalMs, completionTokens, tokPerSec, textChars, thinkChars, error,
      })),
    });
    console.log(`  → ${model} 中位：首字 ${rows.at(-1).ttftMs ?? "-"}ms · 总 ${rows.at(-1).totalMs ?? "-"}ms`);
  }
  return rows;
}

/** 每个账号的 profile → 取回自己的完整 key（仅进程内），返回 [{slot, key, keyTail}]。 */
async function collectKeys() {
  const { chromium } = loadPlaywright();
  const slots = existsSync(PROFILES_DIR)
    ? readdirSync(PROFILES_DIR, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(PROFILES_DIR, entry.name, "meta.json")))
        .map((entry) => entry.name)
        .sort()
    : [];
  if (!slots.length) throw new Error("没有已登录的 profile");
  const out = [];
  for (const slot of slots) {
    const ctx = await chromium.launchPersistentContext(join(PROFILES_DIR, slot), {
      executablePath: CHROME,
      headless: true,
      args: ["--no-sandbox"],
    });
    try {
      const page = ctx.pages()[0] || (await ctx.newPage());
      await page.goto(SITE, { waitUntil: "domcontentloaded", timeout: 45_000 });
      const result = await page.evaluate(async () => {
        const session = await (await fetch("/api/session", { credentials: "include" })).json();
        if (!session?.user?.id) return { error: "未登录" };
        const headers = { "content-type": "application/json", "x-csrf-token": session.csrfToken };
        const overview = await (await fetch("/api/me/overview", { credentials: "include" })).json();
        const keys = Array.isArray(overview?.apiKeys) ? overview.apiKeys : [];
        const target = keys.find((key) => key.name === "coding-hub") ?? keys[0] ?? null;
        if (!target?.id) return { error: "账号下没有 key" };
        const copy = await fetch(`/api/keys/${target.id}/copy`, {
          method: "POST",
          credentials: "include",
          headers,
          body: "{}",
        });
        const body = await copy.json().catch(() => null);
        if (!copy.ok || typeof body?.key !== "string") return { error: `复制 key 失败 HTTP ${copy.status}` };
        return { key: body.key, account: session.user.displayName || session.user.username || String(session.user.id), userId: String(session.user.id) };
      });
      if (result.error) {
        console.log(`  ${slot}  ✗ ${result.error}`);
      } else {
        out.push({ slot, key: result.key, keyTail: `••••${result.key.slice(-4)}`, account: result.account, userId: result.userId });
      }
    } catch (error) {
      console.log(`  ${slot}  ✗ ${String(error?.message || error).slice(0, 160)}`);
    } finally {
      await ctx.close().catch(() => {});
    }
  }
  return out;
}

async function benchKeys() {
  console.log(`\n== key 测速：每个账号自己的 key 直连 MMSP（gemini-3.6-flash）==`);
  const keys = await collectKeys();
  const rows = [];
  for (const entry of keys) {
    const sample = await mmspCall(entry.key);
    rows.push({
      slot: entry.slot,
      account: entry.account,
      userId: entry.userId,
      keyTail: entry.keyTail,
      ok: sample.ok,
      status: sample.status,
      headerMs: sample.ok ? sample.headerMs : null,
      ttftMs: sample.ok ? sample.ttftMs : null,
      totalMs: sample.ok ? sample.totalMs : null,
      completionTokens: sample.ok ? sample.completionTokens : null,
      tokPerSec: sample.ok ? sample.tokPerSec : null,
      error: sample.ok ? null : `${sample.status}:${sample.error}`,
    });
    console.log(sample.ok
      ? `  ${entry.slot} ${entry.keyTail}  header ${sample.headerMs}ms · 首字 ${sample.ttftMs}ms · 总 ${sample.totalMs}ms · ${sample.completionTokens} tok · ${sample.tokPerSec ?? "-"} tok/s`
      : `  ${entry.slot} ${entry.keyTail}  ✗ ${sample.status} ${sample.error}`);
    await sleep(GAP_MS);
  }
  return rows;
}

async function benchConcurrency(model) {
  console.log(`\n== 并发吞吐：${model} × ${CONCURRENCY} 并发（8 把 key 轮转）==`);
  const started = Date.now();
  const samples = await Promise.all(Array.from({ length: CONCURRENCY }, () => gatewayCall(model)));
  const wallMs = Date.now() - started;
  const good = samples.filter((s) => s.ok);
  const tokens = good.reduce((sum, s) => sum + (s.completionTokens || 0), 0);
  const summary = {
    model,
    concurrency: CONCURRENCY,
    ok: good.length,
    failed: samples.length - good.length,
    wallMs,
    tokens,
    aggregateTokPerSec: wallMs > 0 ? Number((tokens / (wallMs / 1000)).toFixed(1)) : null,
    perRequestMs: good.map((s) => s.totalMs).sort((a, b) => a - b),
    errors: samples.filter((s) => !s.ok).map((s) => `${s.status}:${s.error}`),
  };
  console.log(`  ${summary.ok}/${CONCURRENCY} 成功 · 墙钟 ${wallMs}ms · 合计 ${tokens} tok · 聚合 ${summary.aggregateTokPerSec} tok/s`);
  if (summary.errors.length) console.log(`  错误：${summary.errors.slice(0, 5).join(" | ")}`);
  return summary;
}

function printModelTable(rows) {
  if (!rows.length) return;
  const sorted = [...rows].sort((a, b) => (a.totalMs ?? Infinity) - (b.totalMs ?? Infinity));
  console.log("\n| 模型 | 首字(ms) | 总耗时(ms) | 输出 tok | tok/s | 成功 | 思考 |");
  console.log("|---|---|---|---|---|---|---|");
  for (const row of sorted) {
    console.log(`| ${row.model} | ${row.ttftMs ?? "✗"} | ${row.totalMs ?? "✗"} | ${row.completionTokens ?? "-"} | ${row.tokPerSec ?? "-"} | ${row.ok}/${row.runs} | ${row.thinking ? "是" : "否"} |`);
  }
}

async function main() {
  const report = { startedAt: new Date().toISOString(), stage: STAGE, runs: RUNS, prompt: PROMPT, maxTokens: MAX_TOKENS };
  if (STAGE === "models" || STAGE === "all") {
    report.models = await benchModels();
    printModelTable(report.models);
    if (CONCURRENCY > 0) {
      const fastest = [...report.models].filter((r) => r.ok).sort((a, b) => (a.totalMs ?? Infinity) - (b.totalMs ?? Infinity))[0];
      if (fastest) report.concurrency = await benchConcurrency(fastest.model);
    }
  }
  if (STAGE === "keys" || STAGE === "all") {
    report.keys = await benchKeys();
  }
  report.finishedAt = new Date().toISOString();
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(report, null, 2), "utf8");
  console.log(`\n报告：${OUT}`);
  const failed = [
    ...(report.models || []).filter((r) => r.ok < r.runs).map((r) => `模型 ${r.model}`),
    ...(report.keys || []).filter((r) => !r.ok).map((r) => `key ${r.slot}`),
  ];
  if (failed.length) {
    console.error(`✗ 有失败项：${failed.join("、")}`);
    process.exitCode = 1;
  }
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main().catch((error) => {
    console.error(`✗ 测速失败：${error.message}`);
    process.exitCode = 1;
  });
}