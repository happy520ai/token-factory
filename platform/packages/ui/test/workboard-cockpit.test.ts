import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import WorkBoardCockpit, { ConsumptionChart, CostSnapshot, LiveRequestPulse, RoutingExplanation, SpeedComparison, WorkBoardHistoryChart, WorkBoardMetrics, historyDefaultRange } from "../src/WorkBoardCockpit.js";
import type { ModelUsageRow, ModelUsageSnapshot, RoutingPolicySnapshot, WorkBoardRequest, WorkBoardSnapshot, WorkBoardSupply } from "../src/api.js";

function supply(overrides: Partial<WorkBoardSupply> = {}): WorkBoardSupply {
  return {
    engine: "agent2api", accountId: "a", accountName: "账号 A", provider: "provider-a", model: "model-a",
    enabled: true, blocked: false, state: "ok", requests: 1, errors: 0, successRate: 1,
    avgMs: 1000, avgTtftMs: 100, tokensPerSecond: null, outputTokens: null, lastUsedAt: null,
    ...overrides,
  };
}

function board(supplies: WorkBoardSupply[] = []): WorkBoardSnapshot {
  return {
    generatedAt: 1, since: 0, until: 1, accounts: [], supplies,
    summary: { accounts: 3, models: 2, trafficAccounts: 2, requests: 100, errors: 4, successRate: 0.96, avgMs: 1200, avgTtftMs: 200, tokensPerSecond: 42, inputTokens: 80, cacheReadTokens: 20, outputTokens: 200, totalTokens: 300, measuredUsageRequests: 10, missingUsageRequests: 4, successes: 96, active: 1 },
    requests: { items: [], total: 100, limit: 10, offset: 90 }, notes: [],
  };
}

function policy(overrides: Partial<RoutingPolicySnapshot> = {}): RoutingPolicySnapshot {
  return {
    enabled: true, expiryDays: 3, intervalMs: 30000, mode: "expiry", preferredAccountId: null,
    running: false, lastRunAt: null, lastError: null, updatedAt: null, expiring: [],
    models: [{
      model: "model-a", strategy: "order", providers: ["provider-a", "provider-b"], excluded: 1, expiring: 2,
      assessments: [
        { accountId: "a", accountName: "账号 A", state: "pass", reasons: ["成功率达标", "首响应达标"], samples: 10, successRate: 1, avgFirstResponseMs: 200, tokensPerSecond: 40 },
        { accountId: "b", accountName: "账号 B", state: "unverified", reasons: ["样本不足"], samples: 1, successRate: null, avgFirstResponseMs: null, tokensPerSecond: null },
      ],
    }],
    ...overrides,
  };
}

function usage(overrides: Partial<ModelUsageSnapshot> = {}): ModelUsageSnapshot {
  return {
    windowDays: 7, generatedAt: 1,
    totals: { calls: 10, errors: 0, inputTokens: 100, cacheReadTokens: 0, outputTokens: 200, totalTokens: 300, cost: 0, unpricedCalls: 10, models: 1 },
    rows: [], daily: [], notes: [], ...overrides,
  };
}

function usageRow(overrides: Partial<ModelUsageRow> = {}): ModelUsageRow {
  return {
    engines: ["agent2api"], model: "model-a", name: "Model A", calls: 10, errors: 0,
    inputTokens: 100, cacheReadTokens: 0, outputTokens: 200, totalTokens: 300,
    cost: null, unpricedCalls: 10, share: 1, cacheRate: 0, ...overrides,
  };
}

test("history ranges use local date inputs and the history chart exposes every requested grain", () => {
  const now = new Date(2025, 2, 12, 15, 45);
  assert.deepEqual(historyDefaultRange("hour", now), { from: "2025-03-12", to: "2025-03-12" });
  assert.deepEqual(historyDefaultRange("day", now), { from: "2025-02-11", to: "2025-03-12" });
  const markup = renderToStaticMarkup(createElement(WorkBoardHistoryChart));
  for (const label of ["小时", "日", "周", "月", "年"]) assert.match(markup, new RegExp(label));
  assert.match(markup, /历史开始日期/);
  assert.match(markup, /历史结束日期/);
});

test("metrics use the full snapshot, not the current request page", () => {
  const markup = renderToStaticMarkup(createElement(WorkBoardMetrics, { snapshot: board([supply({ outputTokens: 1234 })]) }));
  assert.match(markup, /请求数[\s\S]*?wb-stat-value"><span>100<\/span>/);
  assert.match(markup, /96\.0%/);
  assert.match(markup, /42<\/span><small>tok\/s/);
  assert.match(markup, /有效输出 \/（耗时 − 首响应）/);
  assert.match(markup, /引擎 TTFB/);
  assert.match(markup, /输出 Token/);
  assert.match(markup, /缓存命中/);
  assert.match(markup, /总消耗/);
  assert.match(markup, /有供给 2 账号 \/ 2 模型/);
});

test("metrics keep missing values unknown and retain actual zero", () => {
  const empty = renderToStaticMarkup(createElement(WorkBoardMetrics, { snapshot: null }));
  assert.doesNotMatch(empty, /100\.0%|NaN|Infinity/);
  assert.match(empty, /wb-stat-value"><span>—<\/span><small>tok\/s/);
  const snapshot = board([supply({ outputTokens: 0 })]);
  snapshot.summary = { ...snapshot.summary, requests: 0, successRate: null, tokensPerSecond: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
  const markup = renderToStaticMarkup(createElement(WorkBoardMetrics, { snapshot }));
  assert.match(markup, /wb-stat-value"><span>0<\/span><small>tok\/s/);
  assert.match(markup, /wb-stat-value"><span>0<\/span><small>token/);
  assert.doesNotMatch(markup, /100\.0%/);
});

test("speed chart ranks measured supplies, caps Top 6 and never emits invalid meter values", () => {
  const supplies = Array.from({ length: 8 }, (_, index) => supply({ model: `m${index}`, tokensPerSecond: index * 10 }));
  supplies.push(supply({ model: "unreported" }), supply({ model: "bad", tokensPerSecond: Number.NaN }));
  const markup = renderToStaticMarkup(createElement(SpeedComparison, { supplies, loading: false }));
  assert.equal((markup.match(/role="meter"/g) ?? []).length, 6);
  assert.ok(markup.indexOf('title="m7"') < markup.indexOf('title="m6"'));
  assert.doesNotMatch(markup, /title="(?:m0|unreported|bad)"|NaN|Infinity/);
  assert.match(markup, /aria-valuenow="70"/);
  assert.match(markup, /8 \/ 10 条供给有速度证据/);
});

test("speed bars normalize sub-token rates to the measured maximum", () => {
  const markup = renderToStaticMarkup(createElement(SpeedComparison, {
    supplies: [supply({ tokensPerSecond: 0.5 })], loading: false,
  }));
  assert.match(markup, /aria-valuemax="0\.5"/);
  assert.match(markup, /width:100%/);
});

test("speed loading and empty states do not fabricate measurements", () => {
  const loading = renderToStaticMarkup(createElement(SpeedComparison, { supplies: [], loading: true }));
  const empty = renderToStaticMarkup(createElement(SpeedComparison, { supplies: [supply()], loading: false }));
  assert.match(loading, /正在读取速度证据/);
  assert.match(empty, /暂无实测速度/);
  assert.doesNotMatch(loading + empty, /role="meter"/);
});

test("consumption Top 5 percentages use all supplies rather than only visible rows", () => {
  const supplies = Array.from({ length: 7 }, (_, index) => supply({ model: `m${index}`, outputTokens: 100 }));
  const markup = renderToStaticMarkup(createElement(ConsumptionChart, { supplies, loading: false }));
  assert.equal((markup.match(/role="img"/g) ?? []).length, 5);
  assert.equal((markup.match(/14\.3%/g) ?? []).length, 5);
  assert.match(markup, /<strong><span>700<\/span><\/strong>/);
  assert.match(markup, /Top 5 \/ 共 7 个模型/);
  assert.match(markup, /不受请求分页影响/);
  assert.match(markup, /aria-pressed="true">按模型/);
  assert.match(markup, /aria-label="消耗指标"/);
});

test("consumption shows partial measurements and keeps all-missing totals unknown", () => {
  const partial = renderToStaticMarkup(createElement(ConsumptionChart, {
    supplies: [supply({ outputTokens: 100 }), supply({ accountId: "b" }), supply({ model: "unknown" })], loading: false,
  }));
  assert.match(partial, /（部分）/);
  assert.match(partial, /2 条有请求的供给缺少 Token/);
  assert.match(partial, /unknown：— 已记录输出 Token/);
  const missing = renderToStaticMarkup(createElement(ConsumptionChart, { supplies: [supply()], loading: false }));
  assert.match(missing, /<strong><span>—<\/span><\/strong>/);
  assert.doesNotMatch(missing, /NaN|Infinity|100\.0%/);
});

test("routing explanation exposes current policy evidence without claiming historical attribution", () => {
  const markup = renderToStaticMarkup(createElement(RoutingExplanation, { snapshot: policy(), error: null, loading: false, modelFilter: "" }));
  assert.match(markup, /Agent2API 全局策略 · 非历史请求决策记录/);
  assert.match(markup, /顺序优先/);
  assert.match(markup, /2 个 Provider/);
  assert.match(markup, /成功率达标；首响应达标/);
  assert.match(markup, /待验证 <strong>1<\/strong>/);
  assert.match(markup, /10 个样本/);
  assert.match(markup, /候选排序不代表历史请求实际命中；不含 Magpie 内部选路/);
});

test("routing respects a filtered model with no evaluation rather than falling back to another model", () => {
  const markup = renderToStaticMarkup(createElement(RoutingExplanation, { snapshot: policy(), error: null, loading: false, modelFilter: "unseen-model" }));
  assert.match(markup, /模型 unseen-model 暂无当前路由评估/);
  assert.match(markup, /aria-label="路由评估模型" disabled=""/);
  assert.doesNotMatch(markup, /class="wb-route-flow"/);
});

test("routing retains stale evidence on errors and distinguishes stopped policies and manual priority", () => {
  const snapshot = policy({ enabled: false, mode: "manual", lastError: "执行异常" });
  snapshot.models[0].preferredAccountId = "a";
  const markup = renderToStaticMarkup(createElement(RoutingExplanation, { snapshot, error: "同步断开", loading: false, modelFilter: "" }));
  assert.match(markup, /自动策略已停用/);
  assert.match(markup, /同步失败，保留上次快照：同步断开/);
  assert.match(markup, /策略最近执行异常：执行异常/);
  assert.match(markup, /手动优先：账号 A/);
  const empty = renderToStaticMarkup(createElement(RoutingExplanation, { snapshot: null, error: null, loading: false, modelFilter: "" }));
  assert.match(empty, /不会以默认规则伪造决策/);
  assert.doesNotMatch(empty, /class="wb-route-flow"/);
});

test("cost snapshot separates missing prices from a measured zero and labels its independent scope", () => {
  const missing = renderToStaticMarkup(createElement(CostSnapshot, { snapshot: usage({ rows: [usageRow()] }), error: null, loading: false }));
  assert.match(missing, /已计价费用<\/span><strong>—<\/strong>/);
  assert.match(missing, /10 次调用未计价/);
  assert.match(missing, /缺少价格不代表免费/);
  assert.match(missing, /最近 7 天 · 全局独立口径/);
  assert.match(missing, /不随上方账号、状态、时间窗口筛选；不按账号拆账/);
  const free = usage();
  free.totals.unpricedCalls = 0;
  free.rows = [usageRow({ cost: 0, unpricedCalls: 0 })];
  const zero = renderToStaticMarkup(createElement(CostSnapshot, { snapshot: free, error: null, loading: false }));
  assert.match(zero, /已计价费用<\/span><strong>\$0\.00<\/strong>/);
});

test("cost snapshot reports partial prices and retains previous snapshot on refresh error", () => {
  const snapshot = usage();
  snapshot.totals.cost = 1.25;
  snapshot.totals.unpricedCalls = 9;
  snapshot.rows = [usageRow({ cost: 1.25, unpricedCalls: 9 })];
  const markup = renderToStaticMarkup(createElement(CostSnapshot, { snapshot, error: "网络异常", loading: false }));
  assert.match(markup, /已计价费用<\/span><strong>\$1\.25<\/strong>/);
  assert.match(markup, /9 次调用未计价/);
  assert.match(markup, /部分计价/);
  assert.match(markup, /同步失败，保留上次快照：网络异常/);
});

test("cost snapshot never renders non-finite prices", () => {
  const snapshot = usage();
  snapshot.totals.unpricedCalls = 0;
  snapshot.totals.cost = Number.POSITIVE_INFINITY;
  snapshot.rows = [usageRow({ cost: Number.NaN })];
  const markup = renderToStaticMarkup(createElement(CostSnapshot, { snapshot, error: null, loading: false }));
  assert.match(markup, /已计价费用<\/span><strong>—<\/strong>/);
  assert.doesNotMatch(markup, /NaN|Infinity/);
});

test("cockpit loading and stale states identify scopes without inventing auxiliary data", () => {
  const markup = renderToStaticMarkup(createElement(WorkBoardCockpit, { snapshot: null, loading: true, stale: true, modelFilter: "" }));
  assert.match(markup, /上次筛选结果 · 更新中/);
  assert.match(markup, /aria-busy="true"/);
  assert.match(markup, /disabled=""[\s\S]*?刷新快照/);
  assert.match(markup, /正在读取策略评估/);
  assert.match(markup, /正在读取费用/);
  assert.doesNotMatch(markup, /role="meter"|NaN|Infinity/);
});

function pulseRequest(overrides: Partial<WorkBoardRequest> = {}): WorkBoardRequest {
  return {
    id: "r1", source: "agent2api", ts: Date.now() - 2500, engine: "agent2api", provider: null, accountId: "a",
    accountName: "Account A", model: "model-a", upstreamModel: null, status: null, state: "active",
    ms: 2500, ttftMs: null, inputTokens: null, outputTokens: null, totalTokens: null, tokensPerSecond: null,
    attempts: null, error: null, stream: true, ...overrides,
  };
}

test("live pulse sorts running requests first and labels local timing without inventing speed", () => {
  const snapshot = board([]);
  snapshot.summary.active = 1;
  snapshot.requests.items = [
    pulseRequest({ id: "done", model: "model-done", state: "success", ts: Date.now() - 6000, ms: 1200, tokensPerSecond: 18 }),
    pulseRequest({ id: "live", model: "model-live" }),
  ];
  const markup = renderToStaticMarkup(createElement(LiveRequestPulse, { snapshot, loading: false }));
  assert.ok(markup.indexOf("model-live") < markup.indexOf("model-done"));
  assert.match(markup, /1 个进行中/);
  assert.match(markup, /（本地计时）/);
  assert.match(markup, /1\.20 s · 实测耗时/);
  assert.match(markup, /18 tok\/s/);
  assert.match(markup, /30 秒校准模式/);
  assert.match(markup, /wb-live-dot is-active/);
});

test("live pulse keeps missing speed unknown and only relies on reported requests", () => {
  const snapshot = board([]);
  snapshot.summary.active = 0;
  snapshot.requests.items = [pulseRequest({ id: "failed", state: "error", ms: null, tokensPerSecond: null, error: "upstream failed" })];
  const markup = renderToStaticMarkup(createElement(LiveRequestPulse, { snapshot, loading: false }));
  assert.match(markup, /0 个进行中/);
  assert.match(markup, /缺测/);
  assert.match(markup, /— · 实测耗时/);
  assert.match(markup, /wb-live-dot"/);
  const empty = renderToStaticMarkup(createElement(LiveRequestPulse, { snapshot: null, loading: true }));
  assert.match(empty, /正在读取请求动态/);
  assert.doesNotMatch(empty, /0\.0 tok\/s|0\.0%|NaN/);
});
