import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MODELS = ["wenshu-750b", "jinchanzi-816b", "xiaobailong-9b", "wujing-285b"];
export const PROMPT = "Generate an SVG of a pelican riding a bicycle. Return only the SVG code, with no Markdown code fences or explanation.";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function parseResponse(raw, contentType = "") {
  const result = { content: "", completed: false, errors: [] };
  const apply = (payload, streaming) => {
    if (payload.error) result.errors.push(payload.error);
    if (payload.model) result.responseModel = payload.model;
    if (payload.usage) result.usage = payload.usage;
    const choice = payload.choices?.[0];
    const content = streaming ? choice?.delta?.content : choice?.message?.content;
    if (typeof content === "string") result.content += content;
    if (choice?.finish_reason) {
      result.finishReason = choice.finish_reason;
      if (!streaming) result.completed = true;
    }
  };
  if (contentType.includes("text/event-stream") || /^data:/m.test(raw)) {
    for (const frame of raw.split(/\r?\n\r?\n/)) {
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart()).join("\n").trim();
      if (!data) continue;
      if (data === "[DONE]") { result.completed = true; continue; }
      try { apply(JSON.parse(data), true); }
      catch { result.errors.push({ message: "Invalid JSON in SSE frame" }); }
    }
  } else {
    try { apply(JSON.parse(raw), false); }
    catch { result.errors.push({ message: raw.slice(0, 500) || "Empty response" }); }
  }
  const match = result.content.match(/<svg\b[\s\S]*?<\/svg\s*>/i);
  if (match) result.svg = match[0];
  return result;
}

export function passed(status, result) {
  return status >= 200 && status < 300 && result.completed && result.errors.length === 0
    && result.finishReason !== "length" && Boolean(result.svg);
}

export async function probe(model, { base, token, timeoutMs = 150_000, fetchImpl = fetch }) {
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const requestedModel = `pool/xiyou-${model}`;
  const record = { model, requestedModel, startedAt, firstContentMs: null };
  const redact = (text) => String(text).replaceAll(token, "[REDACTED]").replace(/sk-[\w-]+/g, "[REDACTED]");
  let raw = "";
  try {
    const response = await fetchImpl(`${base}/gw/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: requestedModel, messages: [{ role: "user", content: PROMPT }],
        max_tokens: 8192, temperature: 0.7, stream: true, stream_options: { include_usage: true } }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    record.status = response.status;
    record.headersMs = Math.round(performance.now() - start);
    record.contentType = response.headers.get("content-type") ?? "";
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of response.body ?? []) {
      const text = decoder.decode(chunk, { stream: true });
      raw += text;
      pending += text;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (record.firstContentMs !== null || !line.startsWith("data:")) continue;
        try {
          const data = JSON.parse(line.slice(5).trim());
          if (data.choices?.some((choice) => typeof choice.delta?.content === "string" && choice.delta.content.length)) {
            record.firstContentMs = Math.round(performance.now() - start);
          }
        } catch { /* [DONE] is not a JSON payload. */ }
      }
    }
    raw += decoder.decode();
  } catch (error) {
    record.transportError = redact(error.message);
  }
  record.elapsedMs = Math.round(performance.now() - start);
  raw = redact(raw);
  const parsed = parseResponse(raw, record.contentType);
  return { ...record, ...parsed, ok: !record.transportError && passed(record.status, parsed), raw };
}

export function renderReport(report) {
  const seconds = (ms) => ms == null ? "—" : (ms / 1000).toFixed(2);
  const rows = report.results.map((r) => `| ${r.model} | ${r.ok ? "收到完整 SVG（待视觉评估）" : "失败"} | ${r.status ?? "—"} | ${seconds(r.firstContentMs)} | ${seconds(r.elapsedMs)} | ${String(r.errors?.[0]?.code ?? r.errors?.[0]?.message ?? r.transportError ?? "—").replace(/\|/g, "/").replace(/[\r\n]+/g, " ")} |`);
  const works = report.results.filter((r) => r.ok).map((r) => `### ${r.model}\n\n![${r.model}](./${r.model}.svg)`).join("\n\n");
  return `# 西游云：鹈鹕骑自行车同题实测\n\n时间：${report.startedAt}\n\n经本地 Coding Hub 的四个显式提供商别名调用；顺序单并发，每个模型一次，不自动重试。\n\n提示词：\n\n> ${PROMPT}\n\n共同参数：temperature=0.7，max_tokens=8192，stream=true。首字为首个非空正文 delta，不含角色帧或思考内容。\n\n| 模型 | 结果 | HTTP | 首字/秒 | 总耗时/秒 | 错误 |\n|---|---|---:|---:|---:|---|\n${rows.join("\n")}\n\n${works || "本轮未收到可展示的完整 SVG；服务可用性失败不能用于比较模型绘图质量。"}\n\n原始响应见各模型 .response.txt，正文见 .answer.txt。JSON 记录 usage、finish_reason、流结束标志；SVG 提取不等于 XML 或视觉质量验收。\n`;
}

export async function main() {
  const token = (await readFile(join(root, "data/admin-token.txt"), "utf8")).trim();
  if (!token) throw new Error("Local admin token is empty");
  const startedAt = new Date().toISOString();
  const outputDir = join(root, "data/xiyou-pelican-benchmark", startedAt.replace(/[:.]/g, "-"));
  await mkdir(outputDir, { recursive: true });
  const report = { startedAt, base: "http://127.0.0.1:8480", prompt: PROMPT,
    parameters: { max_tokens: 8192, temperature: 0.7, stream: true, stream_options: { include_usage: true } },
    concurrency: 1, automaticRetries: 0, results: [] };
  console.log(JSON.stringify({ outputDir }));
  for (const model of MODELS) {
    console.log(JSON.stringify({ stage: "request", model }));
    const { raw, content, svg, ...result } = await probe(model, { base: report.base, token });
    await writeFile(join(outputDir, `${model}.response.txt`), raw, "utf8");
    await writeFile(join(outputDir, `${model}.answer.txt`), content, "utf8");
    if (svg) await writeFile(join(outputDir, `${model}.svg`), svg, "utf8");
    report.results.push({ ...result, contentChars: content.length, svgExtracted: Boolean(svg) });
    await writeFile(join(outputDir, "results.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
    await writeFile(join(outputDir, "report.md"), renderReport(report), "utf8");
    console.log(JSON.stringify(result));
  }
  report.finishedAt = new Date().toISOString();
  await writeFile(join(outputDir, "results.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({ complete: true, outputDir, passed: report.results.filter((r) => r.ok).length, total: MODELS.length }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
