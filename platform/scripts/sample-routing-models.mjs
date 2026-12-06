import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const dataDir = join(root, "data");
const base = "http://127.0.0.1:8480";
const token = readFileSync(join(dataDir, "admin-token.txt"), "utf8").trim();
const args = new Set(process.argv.slice(2));
const run = args.has("--run");
const report = args.has("--report");
if (run && report) throw new Error("--run and --report are mutually exclusive");
const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.slice(8)) : 256;
if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw new Error("limit must be 1..256");
const maxTokens = 96;
const timeoutMs = 30_000;
const concurrency = 2;
const since = Date.now() - 24 * 60 * 60 * 1000;
const key = (model) => model.toLowerCase().replace(/[^a-z0-9]/g, "");
const logicalName = (id) => id.startsWith("magpie/") ? id.split("/").at(-1) : id.replace(/^pool\//, "");
const auth = { authorization: `Bearer ${token}` };
const get = async (path) => {
  const response = await fetch(`${base}${path}`, { headers: auth, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
};

const db = new DatabaseSync(join(dataDir, "engines", "agent2api", "agent2api.db"), { readOnly: true });
const historical = db.prepare(`
  SELECT model, SUM(CASE WHEN status >= 200 AND status < 400 AND COALESCE(error, '') = ''
    AND completion_tokens > 0 AND first_response_ms > 0 AND duration_ms > first_response_ms
    THEN 1 ELSE 0 END) AS speed_samples
  FROM requests WHERE ts >= ? AND COALESCE(is_test, 0) = 0 GROUP BY model
`).all(since);
const verified = new Set(historical.filter((row) => Number(row.speed_samples) >= 5).map((row) => key(row.model)));
const catalog = (await get("/gw/v1/models")).data ?? [];
const groups = new Map();
for (const item of catalog.filter((item) => item.kind === "chat" && /^(pool|magpie)\//.test(item.id))) {
  const name = key(logicalName(item.id));
  const group = groups.get(name) ?? [];
  group.push(item);
  groups.set(name, group);
}
const outputDir = join(dataDir, "routing-reference");
const resultsFile = join(outputDir, "model-samples.jsonl");
const attempted = new Set();
const history = [];
let dispatchCount = 0;
if (existsSync(resultsFile)) {
  for (const line of readFileSync(resultsFile, "utf8").split(/\r?\n/).filter(Boolean)) {
    const row = JSON.parse(line);
    // A recorded dispatch is never repeated, including failures or an interrupted process.
    attempted.add(row.key);
    if (row.phase === "dispatched") dispatchCount++;
    if (row.phase === "completed") {
      if (row.speedSource !== "engine-request-log") {
        row.clientReferenceTokensPerSecond = row.outcome === "success" && row.completionTokens > 0 &&
          row.reasoningChars === 0 && row.firstContentMs !== null && row.elapsedMs - row.firstContentMs >= 1_000
          ? row.completionTokens * 1000 / (row.elapsedMs - row.firstContentMs) : null;
        row.tokensPerSecond = null;
        row.speedSource = null;
      }
      if (row.tokensPerSecond !== null && (row.outcome !== "success" ||
          row.engineSample.duration_ms - row.engineSample.first_response_ms < 1_000)) {
        row.unreliableSpeedTokensPerSecond = row.tokensPerSecond;
        row.tokensPerSecond = null;
        row.speedSource = null;
      }
      history.push(row);
    }
  }
}
const targets = [...groups].filter(([name]) => !["auto", "default", "smartroute"].includes(name) && !verified.has(name) && !attempted.has(name)).map(([name, group]) => {
  const item = [...group].sort((a, b) => Number(b.id.startsWith("pool/")) - Number(a.id.startsWith("pool/")))[0];
  return { key: name, id: item.id, aliases: group.map((entry) => entry.id) };
}).slice(0, limit);
const plan = {
  chatEntries: catalog.filter((item) => item.kind === "chat").length,
  logicalModels: groups.size,
  alreadyHasFiveSpeedSamples: [...groups.keys()].filter((name) => verified.has(name)).length,
  previouslyDispatched: attempted.size,
  selected: targets.length,
  maxTokensPerRequest: maxTokens,
  maxRequestedOutputTokens: targets.length * maxTokens,
  timeoutMs,
  concurrency,
  first: targets.slice(0, 8).map((target) => target.id),
};
console.log(JSON.stringify({ mode: run ? "run" : report ? "report" : "dry-run", ...plan }, null, 2));
const uniqueStats = (rows) => {
  const unique = [...new Map(rows.map((row) => [row.key, row])).values()];
  const speeds = unique.filter((row) => row.speedSource === "engine-request-log" && row.outcome === "success" &&
    row.tokensPerSecond !== null && row.engineSample?.duration_ms - row.engineSample?.first_response_ms >= 1_000);
  return {
    completed: unique.length,
    success: unique.filter((row) => row.outcome === "success").length,
    error: unique.filter((row) => row.outcome === "error").length,
    timeout: unique.filter((row) => row.outcome === "timeout").length,
    interrupted: unique.filter((row) => row.outcome === "interrupted").length,
    engineSamples: unique.filter((row) => row.engineSample != null).length,
    measuredSpeed: speeds.length,
    measuredAtLeast40: speeds.filter((row) => row.tokensPerSecond >= 40).length,
    measuredBelow40: speeds.filter((row) => row.tokensPerSecond < 40).length,
    reportedCompletionTokens: unique.reduce((sum, row) => sum + (row.completionTokens ?? 0), 0),
  };
};
  if (!run && !report) {
    db.close();
  } else if (report) {
    const all = [...history];
    const engineSpeeds = [...new Map(all.map((row) => [row.key, row])).values()].filter((row) => row.speedSource === "engine-request-log" && row.tokensPerSecond !== null &&
      row.outcome === "success" && row.engineSample?.duration_ms - row.engineSample?.first_response_ms >= 1_000);
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, "all-summary.json"), JSON.stringify({
      updatedAt: new Date().toISOString(), completed: all.length,
      uniqueCompletedTargets: new Set(all.map((row) => row.key)).size,
      uniqueStats: uniqueStats(all),
      gatewayDispatches: dispatchCount, uniqueDispatchedTargets: attempted.size,
      duplicateDispatches: dispatchCount - attempted.size,
      interrupted: all.filter((row) => row.outcome === "interrupted").length,
      pendingCompletions: Math.max(0, attempted.size - new Set(all.map((row) => row.key)).size),
      success: all.filter((row) => row.outcome === "success").length,
      failed: all.filter((row) => row.outcome !== "success").length,
      timeouts: all.filter((row) => row.outcome === "timeout").length,
      engineSamples: all.filter((row) => row.engineSample !== null).length,
      measuredSpeed: engineSpeeds.length,
      measuredAtLeast40: engineSpeeds.filter((row) => row.tokensPerSecond >= 40).length,
      measuredBelow40: engineSpeeds.filter((row) => row.tokensPerSecond < 40).length,
      note: "At most one gateway request is intended per logical model; duplicateDispatches records exceptions and uniqueStats deduplicates results. This is not five-sample route verification. Threshold counts require visible output and at least 1000ms of engine generation timing; shorter or client-arrival-only rates are not reliable evidence. No client retries or cross-model fallback; the engine may rotate accounts internally. max_tokens is requested, not guaranteed by providers.",
      results: all,
    }, null, 2));
    db.close();
  } else {
  mkdirSync(outputDir, { recursive: true });
  const latest = join(outputDir, "latest-summary.json");
  const started = Date.now();
  const results = [];
  let cursor = 0;
  const redact = (value) => String(value ?? "").replace(/(?:Bearer\s+\S+|(?:sk|cp|a2a)_[A-Za-z0-9_-]+)/gi, "[redacted]").slice(0, 220);
  const persistSummary = () => {
    const measurable = results.filter((row) => row.tokensPerSecond !== null);
    const summary = {
      startedAt: new Date(started).toISOString(), updatedAt: new Date().toISOString(),
      plan, completed: results.length, remaining: targets.length - results.length,
      success: results.filter((row) => row.outcome === "success").length,
      failed: results.filter((row) => row.outcome !== "success").length,
      measuredSpeed: measurable.length,
      measuredAtLeast40: measurable.filter((row) => row.tokensPerSecond >= 40).length,
      measuredBelow40: measurable.filter((row) => row.tokensPerSecond < 40).length,
      note: "At most one gateway request is intended per logical model; duplicateDispatches records exceptions and uniqueStats deduplicates results. This is not five-sample route verification. Threshold counts require visible output and at least 1000ms of engine generation timing; shorter or client-arrival-only rates are not reliable evidence. No client retries or cross-model fallback; the engine may rotate accounts internally. max_tokens is requested, not guaranteed by providers.",
      results,
    };
    if (run) writeFileSync(latest, JSON.stringify(summary, null, 2));
    const all = [...history, ...results];
    const unique = [...new Map(all.map((row) => [row.key, row])).values()];
    const engineSpeeds = unique.filter((row) => row.speedSource === "engine-request-log" && row.tokensPerSecond !== null &&
      row.outcome === "success" && row.engineSample?.duration_ms - row.engineSample?.first_response_ms >= 1_000);
    writeFileSync(join(outputDir, "all-summary.json"), JSON.stringify({
      updatedAt: summary.updatedAt, completed: all.length,
      uniqueCompletedTargets: new Set(all.map((row) => row.key)).size,
      uniqueStats: uniqueStats(all),
      gatewayDispatches: dispatchCount + results.length,
      uniqueDispatchedTargets: new Set([...attempted, ...results.map((row) => row.key)]).size,
      duplicateDispatches: dispatchCount - attempted.size,
      interrupted: all.filter((row) => row.outcome === "interrupted").length,
      pendingCompletions: Math.max(0, attempted.size - new Set(all.map((row) => row.key)).size),
      success: all.filter((row) => row.outcome === "success").length,
      failed: all.filter((row) => row.outcome !== "success").length,
      timeouts: all.filter((row) => row.outcome === "timeout").length,
      engineSamples: all.filter((row) => row.engineSample !== null).length,
      measuredSpeed: engineSpeeds.length,
      measuredAtLeast40: engineSpeeds.filter((row) => row.tokensPerSecond >= 40).length,
      measuredBelow40: engineSpeeds.filter((row) => row.tokensPerSecond < 40).length,
      note: summary.note, results: all,
    }, null, 2));
  };
  const sample = async (target) => {
    // Atomic, permanent claims prevent two sampling processes from dispatching the same target.
    mkdirSync(join(outputDir, "dispatch-locks"), { recursive: true });
    try { mkdirSync(join(outputDir, "dispatch-locks", target.key)); }
    catch (error) { if (error.code === "EEXIST") return; throw error; }
    const dispatchedAt = Date.now();
    appendFileSync(resultsFile, JSON.stringify({ key: target.key, id: target.id, phase: "dispatched", ts: dispatchedAt }) + "\n");
    const startRow = db.prepare("SELECT COALESCE(MAX(row_id), 0) AS id FROM requests").get().id;
    const row = {
      key: target.key, id: target.id, aliases: target.aliases, ts: dispatchedAt,
      status: null, outcome: "error", elapsedMs: null, firstContentMs: null,
      reportedModel: null, completionTokens: null, tokensPerSecond: null,
      speedSource: null, clientReferenceTokensPerSecond: null, contentChars: 0, reasoningChars: 0, error: null, engineSample: null,
    };
    let usage = null;
    let embeddedError = null;
    const readPayload = (payload) => {
      if (payload.error) embeddedError = redact(payload.error.message ?? payload.error);
      if (typeof payload.model === "string") row.reportedModel = payload.model;
      if (payload.usage) usage = payload.usage;
      for (const choice of payload.choices ?? []) {
        const part = choice.delta ?? choice.message ?? {};
        if (typeof part.content === "string" && part.content.length) {
          if (row.firstContentMs === null) row.firstContentMs = Date.now() - dispatchedAt;
          row.contentChars += part.content.length;
        }
        const reasoning = part.reasoning_content ?? part.reasoning;
        if (typeof reasoning === "string") row.reasoningChars += reasoning.length;
      }
    };
    try {
      const response = await fetch(`${base}/gw/v1/chat/completions`, {
        method: "POST", headers: { ...auth, "content-type": "application/json", "x-session-id": `routing-reference-${target.key}-${dispatchedAt}` },
        body: JSON.stringify({ model: target.id, stream: true, stream_options: { include_usage: true }, max_tokens: maxTokens,
          messages: [{ role: "user", content: "Connection check: output the integers from 1 through 24 separated by commas. Output only the sequence, with no explanation." }] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      row.status = response.status;
      if (!response.ok) {
        row.error = redact(await response.text());
      } else if (response.headers.get("content-type")?.includes("event-stream")) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        let bytes = 0;
        const consume = (frame) => {
          const text = frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
          if (!text || text.trim() === "[DONE]") return;
          try { readPayload(JSON.parse(text)); } catch { embeddedError = "Malformed SSE JSON"; }
        };
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.length;
          if (bytes > 256 * 1024) {
            await reader.cancel();
            throw new Error("Response exceeded the reference-sample byte cap");
          }
          pending += decoder.decode(chunk.value, { stream: true });
          const frames = pending.split(/\r?\n\r?\n/);
          pending = frames.pop() ?? "";
          for (const frame of frames) consume(frame);
        }
        pending += decoder.decode();
        if (pending.trim()) consume(pending);
      } else {
        readPayload(await response.json());
      }
      if (embeddedError) row.error = embeddedError;
      row.outcome = response.ok && !row.error && row.contentChars > 0 ? "success" : "error";
      if (response.ok && !row.error && row.contentChars === 0) row.error = "No visible text returned (not counted as success)";
    } catch (error) {
      row.outcome = error.name === "TimeoutError" || error.name === "AbortError" ? "timeout" : "error";
      row.error = redact(error.message);
    }
    row.elapsedMs = Date.now() - dispatchedAt;
    row.completionTokens = Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : null;
    // Let the engine finish its asynchronous request-log write, then read only this model's new row.
    for (let attempt = 0; attempt < 4 && target.id.startsWith("pool/"); attempt++) {
      await new Promise((done) => setTimeout(done, 300));
      const engine = db.prepare(`
        SELECT row_id, model, account_id, provider, status, duration_ms, first_response_ms,
          completion_tokens, error, is_test, attempts
        FROM requests WHERE row_id > ? AND lower(model) = lower(?) AND ts >= ? ORDER BY row_id DESC LIMIT 1
      `).get(startRow, target.id.slice(5), dispatchedAt - 1_000);
      if (!engine || !engine.status) continue;
      row.engineSample = engine;
      if (row.outcome === "success" && engine.status >= 200 && engine.status < 400 && !engine.error && engine.is_test === 0 &&
          engine.completion_tokens > 0 && engine.first_response_ms > 0 && engine.duration_ms - engine.first_response_ms >= 1_000) {
        row.completionTokens = engine.completion_tokens;
        row.tokensPerSecond = engine.completion_tokens * 1000 / (engine.duration_ms - engine.first_response_ms);
        row.speedSource = "engine-request-log";
      }
      break;
    }
    // Gateway buffering and hidden reasoning make arrival-based rates unsuitable for route admission.
    // Retain only an explicitly separate client reference when the observed span is meaningful.
    if (row.tokensPerSecond === null && row.outcome === "success" && row.completionTokens > 0 &&
        row.reasoningChars === 0 && row.firstContentMs !== null && row.elapsedMs - row.firstContentMs >= 1_000) {
      row.clientReferenceTokensPerSecond = row.completionTokens * 1000 / (row.elapsedMs - row.firstContentMs);
    }
    appendFileSync(resultsFile, JSON.stringify({ ...row, phase: "completed" }) + "\n");
    results.push(row);
    persistSummary();
    console.log(JSON.stringify({ done: results.length, total: targets.length, id: row.id, status: row.status, outcome: row.outcome,
      elapsedMs: row.elapsedMs, tokensPerSecond: row.tokensPerSecond === null ? null : Math.round(row.tokensPerSecond * 100) / 100,
      speedSource: row.speedSource, engineSampleId: row.engineSample?.row_id ?? null, error: row.error }));
    await new Promise((done) => setTimeout(done, 750));
  };
  persistSummary();
  if (run) {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < targets.length) await sample(targets[cursor++]);
    }));
  }
  db.close();
  persistSummary();
  console.log(JSON.stringify({ finished: true, completed: results.length, resultsFile, summaryFile: latest }));
}
