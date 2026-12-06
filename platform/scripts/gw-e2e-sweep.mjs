import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Gateway end-to-end sweep: one real chat completion per catalog model.
 *
 * Every model in GET /gw/v1/models with kind=chat gets a minimal non-stream
 * request ("Reply with exactly: OK", max_tokens 16). Failures are retried once
 * after a short pause so a transient upstream hiccup is not reported as a dead
 * model; both attempts are kept in the JSONL.
 *
 * Output:
 *   data/logs/e2e-sweep-<ts>.jsonl   one line per model (all attempts)
 *   data/logs/e2e-sweep-<ts>.json    summary by status and by model prefix
 *
 * Env overrides: GW_BASE, GW_TOKEN_FILE, SWEEP_CONCURRENCY, SWEEP_TIMEOUT_MS,
 * SWEEP_MAX_MODELS (for a smoke run), SWEEP_FILTER (substring match on model id).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.GW_BASE ?? "http://127.0.0.1:8480";
const TOKEN_FILE = process.env.GW_TOKEN_FILE ?? join(root, "data", "admin-token.txt");
const TOKEN = readFileSync(TOKEN_FILE, "utf8").trim();
const CONCURRENCY = Number(process.env.SWEEP_CONCURRENCY ?? 6);
const TIMEOUT_MS = Number(process.env.SWEEP_TIMEOUT_MS ?? 75_000);
const RETRY_DELAY_MS = Number(process.env.SWEEP_RETRY_DELAY_MS ?? 3_000);
const MAX_MODELS = process.env.SWEEP_MAX_MODELS ? Number(process.env.SWEEP_MAX_MODELS) : Infinity;
const FILTER = process.env.SWEEP_FILTER ?? "";

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
mkdirSync(join(root, "data", "logs"), { recursive: true });
const jsonlPath = join(root, "data", "logs", `e2e-sweep-${stamp}.jsonl`);
const jsonPath = join(root, "data", "logs", `e2e-sweep-${stamp}.json`);
const out = createWriteStream(jsonlPath, { flags: "a" });

const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function oneAttempt(model) {
  const started = Date.now();
  try {
    const res = await fetch(`${BASE}/gw/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
        max_tokens: 16,
        stream: false,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let error = null;
    let content = null;
    if (res.ok) {
      try {
        content = JSON.parse(text).choices?.[0]?.message?.content ?? "";
      } catch {
        error = "unparsable 200 body";
      }
    } else {
      try {
        error = JSON.parse(text).error?.message ?? text.slice(0, 240);
      } catch {
        error = text.slice(0, 240);
      }
    }
    return { status: res.status, ms: Date.now() - started, ok: res.ok, error, content: typeof content === "string" ? content.slice(0, 40) : null };
  } catch (error) {
    const name = error?.name === "TimeoutError" ? "timeout" : String(error?.cause?.code ?? error?.message ?? "network");
    return { status: 0, ms: Date.now() - started, ok: false, error: name.slice(0, 240), content: null };
  }
}

function worthRetry(attempt) {
  if (attempt.ok) return false;
  if (attempt.status === 0) return true; // timeout / socket reset
  if (attempt.status === 429) return true; // cooldown, may pass on a second key
  if (attempt.status >= 500) return true;
  return false; // 4xx: auth/route/not-found are deterministic
}

async function testModel(model) {
  const attempts = [await oneAttempt(model)];
  if (worthRetry(attempts[0])) {
    await new Promise((done) => setTimeout(done, RETRY_DELAY_MS));
    attempts.push(await oneAttempt(model));
  }
  const best = attempts.find((a) => a.ok) ?? attempts[attempts.length - 1];
  const record = {
    model,
    ok: best.ok,
    status: best.status,
    ms: best.ms,
    error: best.error,
    content: best.content,
    attempts: attempts.map((a) => ({ status: a.status, ms: a.ms, error: a.error })),
    at: Date.now(),
  };
  out.write(`${JSON.stringify(record)}\n`);
  return record;
}

const catalog = await (await fetch(`${BASE}/gw/v1/models`, { headers, signal: AbortSignal.timeout(30_000) })).json();
let models = (catalog.data ?? []).filter((m) => (m.kind ?? "chat") === "chat").map((m) => m.id);
if (FILTER) models = models.filter((id) => id.includes(FILTER));
models = models.slice(0, MAX_MODELS);
console.log(`sweep: ${models.length} chat models, concurrency ${CONCURRENCY}, timeout ${TIMEOUT_MS} ms`);

const results = [];
let cursor = 0;
const started = Date.now();

async function worker() {
  while (cursor < models.length) {
    const model = models[cursor++];
    const record = await testModel(model);
    results.push(record);
    if (results.length % 20 === 0) {
      const ok = results.filter((r) => r.ok).length;
      console.log(`  ${results.length}/${models.length} done, ${ok} ok, ${results.length - ok} failed, ${Math.round((Date.now() - started) / 1000)}s`);
    }
  }
}

await Promise.all(Array.from({ length: Math.min(CONCURRENCY, models.length) }, () => worker()));
out.end();

const prefixOf = (id) => id.split("/")[0];
const failed = results.filter((r) => !r.ok);
const byStatus = {};
const byPrefix = {};
for (const r of results) {
  const key = r.ok ? "200" : String(r.status);
  byStatus[key] = (byStatus[key] ?? 0) + 1;
  const prefix = prefixOf(r.model);
  byPrefix[prefix] ??= { total: 0, ok: 0, failed: 0 };
  byPrefix[prefix].total += 1;
  if (r.ok) byPrefix[prefix].ok += 1;
  else byPrefix[prefix].failed += 1;
}
const errorBuckets = {};
for (const r of failed) {
  const bucket = (r.error ?? "unknown")
    .replace(/\d{4,}/g, "N")
    .replace(/[a-f0-9]{16,}/gi, "HASH")
    .slice(0, 110);
  errorBuckets[bucket] = (errorBuckets[bucket] ?? 0) + 1;
}
const summary = {
  startedAt: started,
  durationMs: Date.now() - started,
  base: BASE,
  total: results.length,
  ok: results.length - failed.length,
  failed: failed.length,
  byStatus,
  byPrefix,
  topErrors: Object.entries(errorBuckets).sort((a, b) => b[1] - a[1]).slice(0, 25),
  failures: failed.map((r) => ({ model: r.model, status: r.status, ms: r.ms, error: r.error })),
};
writeFileSync(jsonPath, JSON.stringify(summary, null, 2), "utf8");

console.log(`\n===== SWEEP RESULT =====`);
console.log(`total ${summary.total} | ok ${summary.ok} | failed ${summary.failed} | ${(summary.durationMs / 1000).toFixed(1)}s`);
console.log(`byStatus: ${JSON.stringify(byStatus)}`);
console.log(`byPrefix: ${JSON.stringify(byPrefix)}`);
console.log(`json: ${jsonPath}`);
console.log(`jsonl: ${jsonlPath}`);
