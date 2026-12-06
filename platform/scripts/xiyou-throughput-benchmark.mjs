import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MODELS, redact } from "./xiyou-cognitive-benchmark.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PROMPT = "Write a detailed, practical guide in English explaining how a small team can organize a community library. Cover planning, book selection, cataloging, volunteer schedules, lending rules, accessibility, and ongoing maintenance. Aim for at least 1600 words. Begin the guide immediately, without a preamble about the request. Do not use tools or ask questions.";
export const PARAMETERS = { temperature: 0, max_tokens: 2048, stream: true, stream_options: { include_usage: true } };

export function createState() {
  return { content: "", reasoning: "", done: false, finishReason: null, usage: null, responseModels: [], errors: [], events: [], firstAnyMs: null, lastAnyMs: null, firstContentMs: null, lastContentMs: null, firstReasoningMs: null, contentFrames: 0, reasoningFrames: 0 };
}

export function consumeFrame(state, frame, atMs) {
  const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart()).join("\n").trim();
  if (!data) return;
  if (data === "[DONE]") { state.done = true; return; }
  let payload;
  try { payload = JSON.parse(data); }
  catch { state.errors.push("Malformed SSE JSON"); return; }
  if (payload.error) state.errors.push(payload.error.message ?? JSON.stringify(payload.error));
  if (typeof payload.model === "string" && !state.responseModels.includes(payload.model)) state.responseModels.push(payload.model);
  if (payload.usage) state.usage = { ...state.usage, ...payload.usage };
  const choice = payload.choices?.find((item) => item.index === 0) ?? payload.choices?.[0];
  if (choice?.finish_reason) state.finishReason = choice.finish_reason;
  const delta = choice?.delta ?? {};
  const content = typeof delta.content === "string" ? delta.content : "";
  const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content
    : typeof delta.reasoning === "string" ? delta.reasoning : "";
  if (content) {
    state.firstContentMs ??= atMs;
    state.lastContentMs = atMs;
    state.contentFrames++;
    state.content += content;
  }
  if (reasoning) {
    state.firstReasoningMs ??= atMs;
    state.reasoningFrames++;
    state.reasoning += reasoning;
  }
  if (content || reasoning) {
    state.firstAnyMs ??= atMs;
    state.lastAnyMs = atMs;
  }
  state.events.push({ atMs, contentChars: content.length, reasoningChars: reasoning.length,
    ...(choice?.finish_reason ? { finishReason: choice.finish_reason } : {}), ...(payload.usage ? { usage: payload.usage } : {}) });
}

export function calculateMetrics(record) {
  const completion = record.usage?.completion_tokens;
  const reportedReasoning = record.usage?.completion_tokens_details?.reasoning_tokens ?? record.usage?.reasoning_tokens;
  const completionTokens = Number.isInteger(completion) && completion > 0 ? completion : null;
  const reasoningTokens = Number.isInteger(reportedReasoning) && reportedReasoning >= 0 && completionTokens !== null && reportedReasoning <= completionTokens ? reportedReasoning : null;
  const visibleTokens = reasoningTokens === null ? null : completionTokens - reasoningTokens;
  const allowed = [record.requestedModel, ...(record.expectedResponseIds ?? [])];
  const modelMatches = record.responseModels.length > 0 && record.responseModels.every((id) => allowed.includes(id));
  const delivered = record.status >= 200 && record.status < 300 && !record.transportError && !record.errors.length
    && record.done && ["stop", "length"].includes(record.finishReason) && Boolean(record.content.trim())
    && record.gateway?.modelFallback !== "true" && modelMatches;
  const allSpan = record.lastAnyMs - record.firstAnyMs;
  const contentSpan = record.lastContentMs - record.firstContentMs;
  // Arrival rates are references, not upstream decode rates: buffering may inflate them.
  const allStreamEligible = delivered && completionTokens !== null && record.firstReasoningMs !== null
    && record.firstAnyMs !== null && allSpan >= 1000 && record.contentFrames + record.reasoningFrames >= 3;
  const visibleStreamEligible = delivered && visibleTokens > 0 && record.firstContentMs !== null
    && contentSpan >= 1000 && record.contentFrames >= 3;
  return { delivered, modelMatches, completionTokens, reasoningTokens, visibleTokens,
    outcome: delivered ? record.finishReason === "length" ? "token-limit" : "complete" : record.transportError?.includes("deadline") ? "timeout" : "failed",
    totalEndToEndTps: delivered && completionTokens !== null ? completionTokens * 1000 / record.elapsedMs : null,
    visibleEndToEndTps: delivered && visibleTokens !== null ? visibleTokens * 1000 / record.elapsedMs : null,
    visibleCharsPerSecond: delivered ? [...record.content].length * 1000 / record.elapsedMs : null,
    totalArrivalReferenceTps: allStreamEligible ? completionTokens * 1000 / allSpan : null,
    visibleArrivalReferenceTps: visibleStreamEligible ? visibleTokens * 1000 / contentSpan : null,
    generationSpanMs: record.firstAnyMs === null ? null : allSpan,
    visibleSpanMs: record.firstContentMs === null ? null : contentSpan };
}

export async function probe(model, { token, base = "http://127.0.0.1:8480", timeoutMs = 120_000, fetchImpl = fetch, parameters = PARAMETERS } = {}) {
  const start = performance.now();
  const state = createState();
  const record = { id: model.id, label: model.label, requestedModel: model.route, expectedResponseIds: model.responseIds,
    startedAt: new Date().toISOString(), sessionId: `throughput-${model.id}-${randomUUID()}`, ...state };
  const controller = new AbortController();
  let raw = "", pending = "", timer, closed = false, reader;
  const now = () => Math.round((performance.now() - start) * 1000) / 1000;
  const operation = async () => {
    const response = await fetchImpl(`${base}/gw/v1/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-session-id": record.sessionId },
      body: JSON.stringify({ model: model.route, messages: [{ role: "user", content: PROMPT }], ...parameters }),
      signal: controller.signal, redirect: "error",
    });
    if (closed) { void response.body?.cancel().catch(() => {}); return; }
    record.status = response.status;
    record.headersMs = now();
    record.contentType = response.headers.get("content-type") ?? "";
    record.gateway = { modelFallback: response.headers.get("x-platform-model-fallback"), resolvedModel: response.headers.get("x-platform-resolved-model") };
    if (!response.ok || !record.contentType.includes("text/event-stream")) {
      raw = await response.text();
      if (!closed) state.errors.push(response.ok ? "Non-stream response cannot measure streaming throughput" : `HTTP ${response.status}: ${raw.slice(0, 600)}`);
      return;
    }
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const chunk = await reader.read();
      if (closed) return;
      if (chunk.done) break;
      const text = decoder.decode(chunk.value, { stream: true });
      raw += text;
      if (raw.length > 4 * 1024 * 1024) throw new Error("Response exceeded 4 MiB safety cap");
      pending += text;
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop() ?? "";
      const atMs = now();
      for (const frame of frames) consumeFrame(state, frame, atMs);
      if (state.done) { void reader.cancel().catch(() => {}); break; }
    }
    if (!state.done) {
      pending += decoder.decode();
      if (pending.trim()) consumeFrame(state, pending, now());
    }
  };
  try {
    await Promise.race([operation(), new Promise((_, reject) => {
      timer = setTimeout(() => { closed = true; reject(new Error(`Client wall-clock deadline ${timeoutMs}ms exceeded`)); controller.abort(); void reader?.cancel().catch(() => {}); }, timeoutMs);
    })]);
  } catch (error) { record.transportError = redact(error.message, token); }
  finally { clearTimeout(timer); closed = true; }
  Object.assign(record, state, { elapsedMs: now() });
  Object.assign(record, calculateMetrics(record));
  record.errors = record.errors.map((value) => redact(value, token));
  return { ...record, raw: redact(raw, token), content: redact(record.content, token), reasoning: redact(record.reasoning, token) };
}

export function summarize(results) {
  const median = (values) => {
    const list = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
    return list.length ? (list[Math.floor((list.length - 1) / 2)] + list[Math.floor(list.length / 2)]) / 2 : null;
  };
  return MODELS.map((model) => {
    const samples = results.filter((r) => r.id === model.id);
    const usable = samples.filter((r) => r.delivered);
    return { id: model.id, label: model.label, attempts: samples.length, delivered: usable.length,
      usageSamples: usable.filter((r) => r.completionTokens !== null).length,
      totalEndToEndTpsMedian: median(usable.map((r) => r.totalEndToEndTps)),
      visibleEndToEndTpsMedian: median(usable.map((r) => r.visibleEndToEndTps)),
      visibleArrivalReferenceTpsMedian: median(usable.map((r) => r.visibleArrivalReferenceTps)),
      firstContentMsMedian: median(usable.map((r) => r.firstContentMs)), elapsedMsMedian: median(usable.map((r) => r.elapsedMs)),
      visibleCharsPerSecondMedian: median(usable.map((r) => r.visibleCharsPerSecond)) };
  });
}

export function renderReport(report) {
  const number = (n) => n == null ? "—" : n.toFixed(2);
  const seconds = (n) => n == null ? "—" : (n / 1000).toFixed(2);
  const rows = report.summary.map((r) => `| ${r.label} | ${r.delivered}/${r.attempts} | ${number(r.totalEndToEndTpsMedian)} | ${number(r.visibleEndToEndTpsMedian)} | ${number(r.visibleArrivalReferenceTpsMedian)} | ${seconds(r.firstContentMsMedian)} | ${seconds(r.elapsedMsMedian)} |`);
  const samples = report.results.map((r) => `| ${r.label} / ${r.round} | ${r.outcome} | ${r.completionTokens ?? "—"} | ${r.reasoningTokens ?? "—"} | ${r.visibleTokens ?? "—"} | ${seconds(r.firstContentMs)} | ${seconds(r.elapsedMs)} | ${number(r.totalEndToEndTps)} | ${number(r.visibleEndToEndTps)} | ${String(r.transportError ?? r.errors?.[0] ?? "—").replace(/\|/g, "/").replace(/[\r\n]+/g, " ")} |`);
  return `# 西游云四模型与 DeepSeek：单并发吞吐实测\n\n开始：${report.startedAt}；结束：${report.finishedAt ?? "运行中"}。\n\n## 方法与口径\n\n- 同一英文长文提示词；temperature=0，max_tokens=2048，stream=true，include_usage=true；上游默认推理挡位不强制统一。\n- ${report.rounds} 轮，每轮每模型一次；单并发，第二轮倒序；脚本不自动重试。每请求 ${report.timeoutMs / 1000} 秒客户端墙钟上限；网关/上游内部可能同模型重试。\n- 显式路由，核对响应模型标签与跨模型回退标志；标签不是上游真实权重的身份证明。DeepSeek 由 OpenXLab 托管，并非官方直连。\n- 总生成端到端速度 = 上游 completion_tokens / 请求至完成秒数，包含推理 token；正文有效速度 = (completion_tokens - reasoning_tokens) / 请求至完成秒数。后者仅在上游明确返回推理 token 数时计算，不将缺失值当零。\n- 正文到达参考速度 = 正文 token / 首次至最后正文 delta 的时间，仅在至少 3 帧且跨度至少 1 秒时给出。该值可能被缓冲放大，不称为上游 decode 速度，也不用于路由准入。\n- 首字指首个非空正文 delta，忽略角色、keepalive 和推理帧。总生成到达参考仅在观察到推理帧时保留，仍不能排除缓冲。\n- finish_reason=length 表示上游按其自身预算规则截断，可用于吞吐取样，不代表完整长文。相同 max_tokens 参数不等于相同总生成预算：部分上游会额外计入思考 token；实际用量以逐次 usage 为准。HTTP 错误、超时、中断、无正文、非流响应、无终止帧和跨模型回退不记为零速；部分 usage 仅留作诊断，不参与成功速度。\n- 不同 tokenizer 与上游 usage 可信度限制横向可比性；这是托管链路单请求小样本，不是高并发容量/压力测试，不代表裸模型算力。\n\n## 成功样本中位数\n\n| 模型 | 成功/已请求 | 总生成端到端 tok/s（含思考） | 正文有效 tok/s | 正文到达参考 tok/s | 首字/秒 | 总耗时/秒 |\n|---|---:|---:|---:|---:|---:|---:|\n${rows.join("\n")}\n\n## 逐次结果\n\n| 模型/轮次 | 状态 | 总输出 token | 推理 token | 正文 token | 首字/秒 | 耗时/秒 | 总生成端到端 tok/s | 正文有效 tok/s | 错误 |\n|---|---|---:|---:|---:|---:|---:|---:|---:|---|\n${samples.join("\n")}\n\n提示词：\n\n> ${PROMPT}\n\nresults.json 含参数、模型标签、网关标志、计时与 usage；每请求保存 .response.txt 原始流、.answer.txt 正文和 .events.json 逐帧到达计时。\n`;
}

export async function main() {
  const token = (await readFile(join(root, "data/admin-token.txt"), "utf8")).trim();
  if (!token) throw new Error("Local admin token is empty");
  const startedAt = new Date().toISOString();
  const outputDir = join(root, "data/xiyou-throughput-benchmark", `${startedAt.replace(/[:.]/g, "-")}-${randomUUID().slice(0, 6)}`);
  await mkdir(outputDir, { recursive: true });
  const report = { startedAt, rounds: 2, timeoutMs: 120_000, concurrency: 1, scriptAutomaticRetries: 0,
    parameters: PARAMETERS, prompt: PROMPT, results: [], summary: [] };
  const persist = async () => {
    report.summary = summarize(report.results);
    await writeFile(join(outputDir, "results.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
    await writeFile(join(outputDir, "report.md"), renderReport(report), "utf8");
  };
  console.log(JSON.stringify({ outputDir, planned: MODELS.length * report.rounds, timeoutMs: report.timeoutMs }));
  await persist();
  for (let round = 1; round <= report.rounds; round++) {
    const order = round % 2 ? MODELS : [...MODELS].reverse();
    for (const model of order) {
      console.log(JSON.stringify({ stage: "request", model: model.id, round }));
      const { raw, content, reasoning, events, ...record } = await probe(model, { token, timeoutMs: report.timeoutMs });
      const prefix = `${model.id}.r${round}`;
      await writeFile(join(outputDir, `${prefix}.response.txt`), raw, "utf8");
      await writeFile(join(outputDir, `${prefix}.answer.txt`), content, "utf8");
      await writeFile(join(outputDir, `${prefix}.events.json`), JSON.stringify(events, null, 2) + "\n", "utf8");
      report.results.push({ ...record, round, contentChars: [...content].length, reasoningChars: [...reasoning].length });
      await persist();
      console.log(JSON.stringify({ stage: "result", model: model.id, round, outcome: record.outcome, status: record.status,
        firstContentMs: record.firstContentMs, elapsedMs: record.elapsedMs, completionTokens: record.completionTokens,
        reasoningTokens: record.reasoningTokens, totalEndToEndTps: record.totalEndToEndTps,
        visibleEndToEndTps: record.visibleEndToEndTps, error: record.transportError ?? record.errors?.[0] ?? null }));
      await new Promise((done) => setTimeout(done, 750));
    }
  }
  report.finishedAt = new Date().toISOString();
  await persist();
  console.log(JSON.stringify({ complete: true, outputDir, summary: report.summary }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
