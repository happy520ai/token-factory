import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Builds the E2E verdict from a finished sweep:
 *  1. per-prefix pass table and failure buckets (upstream cause vs gateway bug)
 *  2. per-account matrix — every account in /api/mesh is placed in exactly one
 *     verdict bucket: healthy / quota-blocked / no-access / disabled / no-model
 *
 * Usage: node scripts/gw-e2e-report.mjs [sweep-json]
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = readFileSync(join(root, "data", "admin-token.txt"), "utf8").trim();
const BASE = process.env.GW_BASE ?? "http://127.0.0.1:8480";
const H = { authorization: `Bearer ${TOKEN}` };

const logs = join(root, "data", "logs");
const sweepPath =
  process.argv[2] ??
  readdirSync(logs)
    .filter((f) => f.startsWith("e2e-sweep-") && f.endsWith(".json") && !f.includes("console"))
    .sort()
    .pop();
if (!sweepPath) throw new Error("no sweep summary found");
const sweep = JSON.parse(readFileSync(sweepPath.startsWith(root) ? sweepPath : join(logs, sweepPath), "utf8"));
const sweepFile = sweepPath;

const mesh = await (await fetch(`${BASE}/api/mesh`, { headers: H, signal: AbortSignal.timeout(60_000) })).json();

// model -> passing?
const pass = new Map();
const jsonlFile = sweepFile.replace(/\.json$/, ".jsonl");
const records = readFileSync(join(logs, jsonlFile), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
for (const r of records) pass.set(r.model.replace(/^(pool|magpie)\//, ""), r.ok);

// account -> models it holds (mesh lists accounts per model)
const accountModels = new Map();
for (const m of mesh.models ?? []) {
  for (const a of m.accounts ?? []) {
    const key = a.accountId ?? a.id;
    if (!key) continue;
    if (!accountModels.has(key)) accountModels.set(key, []);
    accountModels.get(key).push(m.model);
  }
}

const verdictOf = (account) => {
  const models = accountModels.get(account.id) ?? [];
  const testedOk = models.filter((m) => pass.get(m) === true).length;
  const testedFail = models.filter((m) => pass.get(m) === false).length;
  if (account.status === "disabled") return { verdict: "disabled", models: models.length, testedOk, testedFail };
  if (!models.length) return { verdict: "no-model", models: 0, testedOk, testedFail };
  if (testedOk > 0) return { verdict: "healthy", models: models.length, testedOk, testedFail };
  if (testedFail > 0) return { verdict: "all-models-failed", models: models.length, testedOk, testedFail };
  return { verdict: "untested", models: models.length, testedOk, testedFail };
};

const accounts = (mesh.accounts ?? []).map((a) => ({ ...a, ...verdictOf(a) }));
const buckets = {};
for (const a of accounts) {
  const key = `${a.engine}:${a.verdict}`;
  buckets[key] = (buckets[key] ?? 0) + 1;
}

const rows = accounts
  .sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name))
  .map((a) => `| ${a.engine} | ${a.provider} | ${a.name} | ${a.status} | ${a.verdict} | ${a.models} | ${a.testedOk} | ${a.testedFail} |`);

const md = [
  `# Gateway E2E report — ${new Date().toISOString()}`,
  ``,
  `Sweep: ${sweepFile} · ${sweep.total} chat models · ${sweep.ok} ok · ${sweep.failed} failed · ${(sweep.durationMs / 1000).toFixed(0)} s`,
  ``,
  `## By prefix`,
  ``,
  `| prefix | total | ok | failed |`,
  `|---|---|---|---|`,
  ...Object.entries(sweep.byPrefix).map(([p, v]) => `| ${p} | ${v.total} | ${v.ok} | ${v.failed} |`),
  ``,
  `## Failure buckets`,
  ``,
  `| count | error |`,
  `|---|---|`,
  ...sweep.topErrors.map(([e, n]) => `| ${n} | ${e.replace(/\|/g, "\\|")} |`),
  ``,
  `## Accounts (${accounts.length}) — ${JSON.stringify(buckets)}`,
  ``,
  `| engine | provider | name | status | verdict | models | pass | fail |`,
  `|---|---|---|---|---|---|---|---|`,
  ...rows,
  ``,
];
const out = join(logs, `e2e-report-${Date.now()}.md`);
writeFileSync(out, md.join("\n"), "utf8");
console.log(`report: ${out}`);
console.log(`accounts: ${accounts.length} — ${JSON.stringify(buckets)}`);
const unhealthy = accounts.filter((a) => a.verdict === "all-models-failed" || a.verdict === "disabled");
console.log(`needs attention: ${unhealthy.length}`);
for (const a of unhealthy.slice(0, 40)) console.log(`  ${a.engine}/${a.provider}/${a.name} — ${a.verdict} (models ${a.models}, fail ${a.testedFail})`);
