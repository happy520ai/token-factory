import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SMART_ROUTE_ALIASES,
  SMART_ROUTE_REWARD_WEIGHTS,
  profileSmartRouteRequest,
  selectSmartRouteCandidates,
  smartRouteRewardScore,
  smartRouteTier,
} from "../src/smart-route.js";
import type { EngineCandidate } from "../src/engine-catalog.js";
import type { RoutingObservation } from "../src/routing-observations.js";
import { balanceGatewayCandidates } from "../src/gateway-load.js";

const NOW = 1_800_000_000_000;

function candidate(model: string): EngineCandidate {
  return { engine: "agent2api", model };
}

function observation(model: string, tokensPerSecond: number): RoutingObservation {
  return {
    accountId: "a1",
    model,
    requests: 5,
    successes: 5,
    errors: 0,
    credentialErrors: 0,
    capacityErrors: 0,
    firstResponseSamples: 5,
    speedSamples: 5,
    avgFirstResponseMs: tokensPerSecond === 100 ? 100 : 1_000,
    tokensPerSecond,
    lastUsedAt: NOW - 1_000,
  };
}

const request = {
  model: "smart-route",
  messages: [{ role: "user", content: "hello" }],
};

test("smart-route 只公开一个模型名，按请求特征自动选内部档位", () => {
  assert.deepEqual(Object.keys(SMART_ROUTE_ALIASES), ["smart-route"]);
  assert.equal(smartRouteTier("smart-route"), "auto");
  for (const retired of ["smart-route-fast", "smart-route-strong", "smart-route-auto"]) {
    assert.equal(smartRouteTier(retired), null);
  }
  assert.equal(profileSmartRouteRequest("auto", request).tier, "fast");
  assert.equal(profileSmartRouteRequest("auto", { ...request, reasoning_effort: "high" }).tier, "strong");
});

test("动态奖励分数权重合计 100，回捞惩罚会压低分数", () => {
  for (const tier of ["fast", "strong"] as const) {
    const sum = SMART_ROUTE_REWARD_WEIGHTS[tier].speed + SMART_ROUTE_REWARD_WEIGHTS[tier].capability +
      SMART_ROUTE_REWARD_WEIGHTS.reliability + SMART_ROUTE_REWARD_WEIGHTS.context +
      SMART_ROUTE_REWARD_WEIGHTS.cache + SMART_ROUTE_REWARD_WEIGHTS.balance + SMART_ROUTE_REWARD_WEIGHTS.success;
    assert.equal(sum, 100);
  }
  const signals = { speed: 1, capability: 1, reliability: 1, context: 1, cache: 1, balance: 1, success: 1, recoveryPenalty: 0 };
  assert.equal(smartRouteRewardScore("fast", signals), 100);
  assert.equal(smartRouteRewardScore("strong", { ...signals, recoveryPenalty: 1 }), 90);
});

test("快速档奖励吞吐，强档奖励能力；都只在有证据的候选内评分", () => {
  const premium = candidate("claude-fable-5.2");
  const fast = candidate("qwen3.8-27b");
  const catalog = [premium, fast];
  const recentSuccesses = [premium, fast];
  const observations = [observation(premium.model, 10), observation(fast.model, 100)];
  const select = (tier: "fast" | "strong") => selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions",
    body: request,
    catalog,
    recentSuccesses,
    observations,
    observationAccountIds: () => new Set(["a1"]),
    now: NOW,
    tier,
  }).map((entry) => entry.model);

  assert.equal(select("fast")[0], fast.model);
  assert.equal(select("strong")[0], premium.model);
  assert.deepEqual(selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions",
    body: request,
    catalog,
    recentSuccesses: [],
    observations,
    now: NOW,
  }), []);
});

test("冷却结束的候选可凭回捞状态重新入池，并保留评分惩罚", () => {
  const recovering = candidate("gpt-6.2-sol");
  const eligible = selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions",
    body: request,
    catalog: [recovering],
    recentSuccesses: [],
    recoveryPenalty: () => 1,
    now: NOW,
  });
  assert.deepEqual(eligible, [recovering]);
  assert.deepEqual(selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions",
    body: request,
    catalog: [recovering],
    recentSuccesses: [],
    now: NOW,
  }), []);
});

test("公平奖励把实时在途负载纳入模型选择", () => {
  const agentCandidate = { engine: "agent2api", model: "gpt-6.2-sol" } as const;
  const magpieCandidate = { engine: "magpie", model: "gpt-6.2-sol" } as const;
  const selected = selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions",
    body: request,
    catalog: [agentCandidate, magpieCandidate],
    recentSuccesses: [agentCandidate, magpieCandidate],
    observations: [observation("gpt-6.2-sol", 100)],
    magpieObservations: [observation("gpt-6.2-sol", 100)],
    activeLoad: (entry) => entry.engine === "agent2api" ? 5 : 0,
    now: NOW,
  });
  assert.equal(selected[0]?.engine, "magpie");
});

test("均衡分流将恢复惩罚计入动态负载分数", () => {
  const recovering = { engine: "agent2api", model: "gpt-6.2-sol" } as const;
  const healthy = { engine: "magpie", model: "gpt-6.2-sol" } as const;
  const owner = {};
  const ranked = balanceGatewayCandidates(owner, [recovering, healthy], 0, true, (entry) =>
    entry.engine === "agent2api" ? 1 : 0,
  );
  assert.deepEqual(ranked, [healthy, recovering]);
});

test("临期候选仍先于动态奖励，三天覆盖老候选按最久未用优先", () => {
  const recent = candidate("claude-fable-5.2");
  const staleOld = candidate("qwen3.8-27b");
  const staleNew = candidate("deepseek-v4.1-flash-1017");
  const lastRoutedAt = new Map<string, number>([
    [JSON.stringify([staleOld.engine, staleOld.model]), NOW - 10 * 24 * 60 * 60 * 1000],
    [JSON.stringify([staleNew.engine, staleNew.model]), NOW - 4 * 24 * 60 * 60 * 1000],
  ]);
  const selected = selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions",
    body: request,
    catalog: [recent, staleNew, staleOld],
    recentSuccesses: [recent],
    lastRoutedAt,
    observations: [observation(recent.model, 1_000)],
    now: NOW,
  });
  assert.deepEqual(selected.map((entry) => entry.model), [staleOld.model, staleNew.model, recent.model]);
});
