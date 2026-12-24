import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { build } from "esbuild";

const platformRoot = fileURLToPath(new URL("../", import.meta.url));
const outputDir = await mkdtemp(join(tmpdir(), "smart-route-dynamic-"));
await build({
  absWorkingDir: platformRoot,
  entryPoints: [
    "apps/server/src/smart-route.ts",
    "apps/server/src/gateway-recovery.ts",
    "apps/server/src/gateway-load.ts",
    "apps/server/src/routing-observations.ts",
    "apps/server/src/magpie-observations.ts",
  ],
  outbase: "apps/server/src",
  outdir: outputDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  packages: "external",
});
const [smartRoute, recoveryModule, loadModule, agentObservations, magpieObservations] = await Promise.all([
  import(pathToFileURL(join(outputDir, "smart-route.mjs"))),
  import(pathToFileURL(join(outputDir, "gateway-recovery.mjs"))),
  import(pathToFileURL(join(outputDir, "gateway-load.mjs"))),
  import(pathToFileURL(join(outputDir, "routing-observations.mjs"))),
  import(pathToFileURL(join(outputDir, "magpie-observations.mjs"))),
]);
after(async () => rm(outputDir, { recursive: true, force: true }));

const NOW = 1_800_000_000_000;
const request = { model: "smart-route", messages: [{ role: "user", content: "hello" }] };
const candidate = (engine, model) => ({ engine, model });
const observation = (model, tokensPerSecond) => ({
  accountId: "a1", model, requests: 5, successes: 5, errors: 0,
  credentialErrors: 0, capacityErrors: 0, firstResponseSamples: 5, speedSamples: 5,
  avgFirstResponseMs: tokensPerSecond === 100 ? 100 : 1_000,
  tokensPerSecond, lastUsedAt: NOW - 1_000,
});

test("only smart-route is exposed and request features choose the internal tier", () => {
  assert.deepEqual(Object.keys(smartRoute.SMART_ROUTE_ALIASES), ["smart-route"]);
  assert.equal(smartRoute.smartRouteTier("smart-route"), "auto");
  assert.equal(smartRoute.smartRouteTier("smart-route-fast"), null);
  assert.equal(smartRoute.smartRouteTier("smart-route-strong"), null);
  assert.equal(smartRoute.smartRouteTier("smart-route-auto"), null);
  assert.equal(smartRoute.profileSmartRouteRequest("auto", request).tier, "fast");
  assert.equal(smartRoute.profileSmartRouteRequest("auto", { ...request, reasoning_effort: "high" }).tier, "strong");
});

test("reward weights total 100 and recovery penalty is bounded", () => {
  for (const tier of ["fast", "strong"]) {
    const weights = smartRoute.SMART_ROUTE_REWARD_WEIGHTS;
    assert.equal(weights[tier].speed + weights[tier].capability + weights.reliability + weights.context + weights.cache + weights.balance + weights.success, 100);
  }
  const signals = { speed: 1, capability: 1, reliability: 1, context: 1, cache: 1, balance: 1, success: 1, recoveryPenalty: 0 };
  assert.equal(smartRoute.smartRouteRewardScore("fast", signals), 100);
  assert.equal(smartRoute.smartRouteRewardScore("strong", { ...signals, recoveryPenalty: 1 }), 90);
});

test("dynamic tier scoring rewards speed or capability within evidence-backed candidates", () => {
  const premium = candidate("agent2api", "claude-fable-5.2");
  const fast = candidate("agent2api", "qwen3.8-27b");
  const input = {
    endpoint: "/v1/chat/completions", body: request,
    catalog: [premium, fast], recentSuccesses: [premium, fast],
    observations: [observation(premium.model, 10), observation(fast.model, 100)],
    observationAccountIds: () => new Set(["a1"]), now: NOW,
  };
  assert.equal(smartRoute.selectSmartRouteCandidates({ ...input, tier: "fast" })[0]?.model, fast.model);
  assert.equal(smartRoute.selectSmartRouteCandidates({ ...input, tier: "strong" })[0]?.model, premium.model);
  assert.deepEqual(smartRoute.selectSmartRouteCandidates({ ...input, recentSuccesses: [] }), []);
});

test("passive eligible-account outcomes demote an unreliable model despite neutral gateway history", () => {
  const unreliable = candidate("agent2api", "claude-fable-5.2");
  const healthy = candidate("agent2api", "gpt-6.2-astra");
  const dbPath = join(outputDir, "model-outcomes.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE requests (account_id TEXT, model TEXT, status INTEGER, ts INTEGER, error TEXT, is_test INTEGER, duration_ms INTEGER, first_response_ms INTEGER, completion_tokens INTEGER, prompt_tokens INTEGER, cache_read_tokens INTEGER)");
  const insert = db.prepare("INSERT INTO requests VALUES (?, ?, ?, ?, NULL, 0, 1000, 0, 128, 1000, 0)");
  for (let index = 0; index < 10; index++) {
    insert.run("a1", unreliable.model, index === 0 ? 200 : 503, NOW - 1000 + index);
    insert.run("a1", healthy.model, 200, NOW - 1000 + index);
  }
  db.close();
  const observations = agentObservations.readRoutingObservations(dbPath, 24 * 60 * 60_000, NOW);
  assert.equal(observations.available, true);
  assert.equal(observations.rows.find((row) => row.model === unreliable.model)?.availabilityErrors, 9);
  const selected = smartRoute.selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions", body: request,
    catalog: [unreliable, healthy], recentSuccesses: [unreliable, healthy],
    observations: observations.rows, observationAccountIds: () => new Set(["a1"]),
    isUnreliable: () => false, reliability: () => 0.8, tier: "strong", now: NOW,
  });
  assert.equal(selected[0]?.model, healthy.model);
});

test("ineligible-account failures do not influence passive model reliability", () => {
  const premium = candidate("agent2api", "claude-fable-5.2");
  const healthy = candidate("agent2api", "gpt-6.2-astra");
  const blockedFailure = {
    ...observation(premium.model, 10), accountId: "blocked", requests: 10, successes: 1, errors: 9, availabilityErrors: 9,
    firstResponseSamples: 0, speedSamples: 0, avgFirstResponseMs: null, tokensPerSecond: null,
  };
  const proven = {
    ...observation(healthy.model, 100), accountId: "a1", requests: 10, successes: 10, errors: 0,
    firstResponseSamples: 0, speedSamples: 0, avgFirstResponseMs: null, tokensPerSecond: null,
  };
  const selected = smartRoute.selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions", body: request,
    catalog: [premium, healthy], recentSuccesses: [premium, healthy],
    observations: [blockedFailure, proven], observationAccountIds: () => new Set(["a1"]),
    isUnreliable: () => false, reliability: () => 0.8, tier: "strong", now: NOW,
  });
  assert.equal(selected[0]?.model, premium.model);
});

test("active load changes the same-scale model score", () => {
  const agent2api = candidate("agent2api", "gpt-6.2-sol");
  const magpie = candidate("magpie", "gpt-6.2-sol");
  const selected = smartRoute.selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions", body: request,
    catalog: [agent2api, magpie], recentSuccesses: [agent2api, magpie],
    observations: [observation("gpt-6.2-sol", 100)],
    magpieObservations: [observation("gpt-6.2-sol", 100)],
    observationAccountIds: () => new Set(["a1"]),
    activeLoad: (entry) => entry.engine === "agent2api" ? 5 : 0,
    now: NOW,
  });
  assert.equal(selected[0]?.engine, "magpie");
});

test("expiry and three-day coverage remain stronger than dynamic reward", () => {
  const recent = candidate("agent2api", "claude-fable-5.2");
  const staleOld = candidate("agent2api", "qwen3.8-27b");
  const staleNew = candidate("agent2api", "deepseek-v4.1-flash-1017");
  const lastRoutedAt = new Map([
    [JSON.stringify([staleOld.engine, staleOld.model]), NOW - 10 * 86_400_000],
    [JSON.stringify([staleNew.engine, staleNew.model]), NOW - 4 * 86_400_000],
  ]);
  const selected = smartRoute.selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions", body: request,
    catalog: [recent, staleNew, staleOld], recentSuccesses: [recent], lastRoutedAt,
    observations: [observation(recent.model, 1_000)], observationAccountIds: () => new Set(["a1"]), now: NOW,
  });
  assert.deepEqual(selected.map((entry) => entry.model), [staleOld.model, staleNew.model, recent.model]);
});

test("recovery uses cooldown, single half-open probe and gradual successful reclaim", () => {
  const tracker = new recoveryModule.EngineRecoveryTracker(100, 400, 3, 2048, 500);
  tracker.noteFailure("gpt-6.2-sol", "agent2api", 10_000);
  assert.equal(tracker.penalized("gpt-6.2-sol", "agent2api", 10_099), true);
  assert.equal(tracker.beginProbe("gpt-6.2-sol", "agent2api", 10_100), true);
  assert.equal(tracker.beginProbe("gpt-6.2-sol", "agent2api", 10_101), false);
  tracker.noteSuccess("gpt-6.2-sol", "agent2api", 10_102);
  assert.equal(tracker.penalty("gpt-6.2-sol", "agent2api", 10_103), 2 / 3);
  assert.equal(tracker.beginProbe("gpt-6.2-sol", "agent2api", 10_104), true);
  tracker.noteSuccess("gpt-6.2-sol", "agent2api", 10_105);
  tracker.beginProbe("gpt-6.2-sol", "agent2api", 10_106);
  tracker.noteSuccess("gpt-6.2-sol", "agent2api", 10_107);
  assert.equal(tracker.penalty("gpt-6.2-sol", "agent2api", 10_108), 0);
});

test("load balancing incorporates bounded recovery debt", () => {
  const recovering = candidate("agent2api", "gpt-6.2-sol");
  const healthy = candidate("magpie", "gpt-6.2-sol");
  assert.deepEqual(loadModule.balanceGatewayCandidates({}, [recovering, healthy], 0, true, (entry) => entry.engine === "agent2api" ? 1 : 0), [healthy, recovering]);
});

test("short Agent2API completions do not contaminate TPS but still count for TTFT", () => {
  const path = join(outputDir, "agent2api.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE requests (account_id TEXT, model TEXT, status INTEGER, ts INTEGER, error TEXT, is_test INTEGER, duration_ms INTEGER, first_response_ms INTEGER, completion_tokens INTEGER, prompt_tokens INTEGER, cache_read_tokens INTEGER)");
  const insert = db.prepare("INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run("acct", "gpt-6.2-sol", 200, NOW - 2, null, 0, 1_000, 100, 18, 20, 0);
  insert.run("acct", "gpt-6.2-sol", 200, NOW - 1, null, 0, 1_000, 200, 128, 20, 0);
  db.close();
  const snapshot = agentObservations.readRoutingObservations(path, 60_000, NOW);
  const row = snapshot.rows[0];
  assert.equal(snapshot.available, true);
  assert.equal(row?.successes, 2);
  assert.equal(row?.firstResponseSamples, 2);
  assert.equal(row?.speedSamples, 1);
  assert.equal(row?.tokensPerSecond, 128 * 1000 / 800);
});

test("short Magpie completions do not contaminate TPS but still count for TTFT", async () => {
  const path = join(outputDir, "usage.jsonl");
  await writeFile(path, [
    { t: new Date(NOW - 2).toISOString(), req: "gpt-6.2-sol", status: 200, ms: 1_000, ttft_ms: 100, out: 18 },
    { t: new Date(NOW - 1).toISOString(), req: "gpt-6.2-sol", status: 200, ms: 1_000, ttft_ms: 200, out: 128 },
  ].map((row) => JSON.stringify(row)).join("\n"));
  const snapshot = magpieObservations.readMagpieObservations(path, 60_000, NOW);
  const row = snapshot.rows[0];
  assert.equal(snapshot.available, true);
  assert.equal(row?.successes, 2);
  assert.equal(row?.firstResponseSamples, 2);
  assert.equal(row?.speedSamples, 1);
  assert.equal(row?.tokensPerSecond, 128 * 1000 / 800);
});
