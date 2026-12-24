import { test } from "node:test";
import assert from "node:assert/strict";
import type { EngineCandidate } from "../src/engine-catalog.js";
import type { RecommendedModel, RecommendationsSnapshot } from "../src/recommendations.js";
import type { RoutingObservation } from "../src/routing-observations.js";
import { CONTEXT_FIT_MIN_TOKENS } from "../src/model-performance.js";
import {
  SMART_ROUTE_ALIASES, SMART_ROUTE_PROFILE, SMART_ROUTE_RELIABILITY, estimatePromptTokens, profileSmartRouteRequest,
  selectSmartRouteCandidates, smartRouteTier,
} from "../src/smart-route.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function cand(engine: EngineCandidate["engine"], model: string): EngineCandidate {
  return { engine, model };
}

function chatBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: "smart-route", messages: [{ role: "user", content: "hi" }], ...extra };
}

function select(overrides: Partial<Parameters<typeof selectSmartRouteCandidates>[0]> = {}): EngineCandidate[] {
  const observations = overrides.observations ?? [];
  const observationAccountIds = overrides.observationAccountIds ?? ((candidate: EngineCandidate) =>
    candidate.engine === "agent2api"
      ? new Set(observations
          .filter((row) => row.model.trim().toLowerCase() === candidate.model.trim().toLowerCase())
          .map((row) => row.accountId))
      : undefined);
  return selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions",
    body: chatBody(),
    catalog: [],
    recentSuccesses: [],
    now: NOW,
    ...overrides,
    observationAccountIds,
  });
}

function item(model: string, overrides: Partial<RecommendedModel> = {}): RecommendedModel {
  return {
    model,
    providers: ["agent2api"],
    reason: "test",
    score: 1,
    urgency: 0,
    availableAccounts: 1,
    expiringAccounts: [],
    soonestExpiry: null,
    mode: "spread",
    ...overrides,
  };
}

function snapshot(items: RecommendedModel[], generatedAt = NOW - 30_000): RecommendationsSnapshot {
  return { generatedAt, mode: "spread", expiryDays: 7, items, expiringAccounts: 0, note: "test" };
}

function observation(model: string, tokensPerSecond: number, overrides: Partial<RoutingObservation> = {}): RoutingObservation {
  return {
    accountId: "a1", model, requests: 5, successes: 5, errors: 0,
    credentialErrors: 0, capacityErrors: 0, firstResponseSamples: 5, speedSamples: 5,
    avgFirstResponseMs: 100, tokensPerSecond, lastUsedAt: NOW - 1000,
    ...overrides,
  };
}

const functionTool = {
  type: "function",
  function: { name: "lookup", parameters: { type: "object", properties: {} } },
};

test("smart-route: unscoped Agent2API metrics stay unknown; fresh eligibility scopes speed evidence", () => {
  const fastByRank = cand("agent2api", "gpt-6.2-sol");
  const fasterFromIneligible = observation(fastByRank.model, 500, { accountId: "disabled-account" });
  const slowerFromEligible = observation(fastByRank.model, 10, { accountId: "eligible-account" });
  const provenFaster = cand("agent2api", "gpt-6.1-terra");
  const observations = [
    fasterFromIneligible,
    slowerFromEligible,
    observation(provenFaster.model, 80, { accountId: "eligible-account" }),
  ];
  const catalog = [fastByRank, provenFaster];
  const common = { catalog, recentSuccesses: catalog, observations, tier: "fast" as const };

  const unscoped = selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions", body: chatBody(), catalog, recentSuccesses: catalog,
    observations, tier: "fast", now: NOW,
  });
  assert.deepEqual(unscoped, [fastByRank, provenFaster], "without a fresh eligibility sidecar, all Agent2API speeds are unknown");
  assert.deepEqual(select({
    ...common,
    observationAccountIds: (candidate) => new Set(candidate.model === fastByRank.model
      ? ["eligible-account"]
      : ["eligible-account"]),
  }), [provenFaster, fastByRank], "fast history from a disabled account cannot influence the chosen pair");
});


test("smart-route：目录或测速本身不证明可用，目录外的成功也不入选", () => {
  const candidate = cand("agent2api", "glm-5.3");
  assert.deepEqual(select({ catalog: [candidate], observations: [observation(candidate.model, 90)] }), []);
  assert.deepEqual(select({ recentSuccesses: [candidate], recommendations: snapshot([item(candidate.model)]) }), []);
});

test("smart-route：近期成功必须匹配精确引擎与传输模型名", () => {
  const catalog = [cand("agent2api", "glm-5.3"), cand("magpie", "zcode/GLM-5.3")];
  assert.deepEqual(select({ catalog, recentSuccesses: [cand("magpie", "glm-5.3"), cand("agent2api", "GLM-5.3")] }), []);
  assert.deepEqual(select({ catalog, recentSuccesses: [catalog[1]!] }), [catalog[1]]);
});

test("smart-route：超过三天未路由的历史模型进入优先补测，从未路由模型仍需成功或推荐证据", () => {
  const catalog = [cand("agent2api", "glm-5.3"), cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "gemini-4-neon")];
  const lastRoutedAt = new Map([
    [JSON.stringify([catalog[0]!.engine, catalog[0]!.model]), NOW - DAY],
    [JSON.stringify([catalog[1]!.engine, catalog[1]!.model]), NOW - 3 * DAY - 1],
  ]);
  assert.deepEqual(select({ catalog, recentSuccesses: [], lastRoutedAt }), [catalog[1]]);
  assert.deepEqual(select({
    catalog, recentSuccesses: [], lastRoutedAt,
    recommendations: snapshot([item(catalog[2]!.model)]),
  }), [catalog[1], catalog[2]]);
  assert.deepEqual(select({ catalog, recentSuccesses: [], lastRoutedAt: new Map(catalog.map((candidate) => [
    JSON.stringify([candidate.engine, candidate.model]), NOW - 3 * DAY + 1,
  ])) }), []);
});

test("smart-route：同为三天覆盖候选时，最久未路由的模型先补测", () => {
  const catalog = [
    cand("agent2api", "glm-5.3"), cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "gemini-4-neon"),
  ];
  const lastRoutedAt = new Map(catalog.map((candidate, index) => [
    JSON.stringify([candidate.engine, candidate.model]), NOW - (10 - index) * DAY,
  ]));
  assert.deepEqual(select({ catalog, recentSuccesses: [], lastRoutedAt }), [catalog[0], catalog[1], catalog[2]]);
});

test("smart-route：新鲜可用推荐仅为 Agent2API 提供初选证据", () => {
  const catalog = [cand("magpie", "glm-5.3"), cand("agent2api", "glm-5.3")];
  assert.deepEqual(select({ catalog, recommendations: snapshot([item("GLM-5.3")]) }), [catalog[1]]);
});

test("smart-route：推荐缓存严格小于一分钟且不得来自未来", () => {
  const candidate = cand("agent2api", "glm-5.3");
  for (const generatedAt of [NOW - 60_000, NOW - DAY, NOW + 1, Number.NaN]) {
    assert.deepEqual(select({ catalog: [candidate], recommendations: snapshot([item(candidate.model)], generatedAt) }), [], String(generatedAt));
  }
  for (const generatedAt of [NOW - 59_999, NOW]) {
    assert.deepEqual(select({ catalog: [candidate], recommendations: snapshot([item(candidate.model)], generatedAt) }), [candidate]);
  }
});

test("smart-route：推荐必须有可用账号，临期条目必须尚未到期", () => {
  const candidate = cand("agent2api", "glm-5.3");
  const invalid: Array<Partial<RecommendedModel>> = [
    { availableAccounts: 0 }, { availableAccounts: -1 }, { availableAccounts: Number.NaN },
    { mode: "expiry", soonestExpiry: null }, { mode: "expiry", soonestExpiry: NOW },
    { mode: "expiry", soonestExpiry: NOW - 1 },
  ];
  for (const overrides of invalid) {
    assert.deepEqual(select({ catalog: [candidate], recommendations: snapshot([item(candidate.model, overrides)]) }), [], JSON.stringify(overrides));
  }
  assert.deepEqual(select({
    catalog: [candidate],
    recommendations: snapshot([item(candidate.model, { mode: "expiry", soonestExpiry: NOW + 1 })]),
  }), [candidate]);
});

test("smart-route：无效推荐不会抹掉独立的近期成功证据", () => {
  const candidate = cand("agent2api", "glm-5.3");
  assert.deepEqual(select({
    catalog: [candidate], recentSuccesses: [candidate],
    recommendations: snapshot([item(candidate.model, { availableAccounts: 0 })], NOW - DAY),
  }), [candidate]);
});

test("smart-route：能力榜外发行版与媒体模型即使成功过也不入选", () => {
  const catalog = [
    cand("agent2api", "kimi-k3"), cand("agent2api", "glm-5.3-thinking"),
    cand("agent2api", "acme-pro-9000"), cand("agent2api", "gpt-image-1"),
    cand("agent2api", "claude-sonnet-5.5"),
  ];
  assert.deepEqual(select({ catalog, recentSuccesses: catalog }), [catalog[4]]);
});

test("smart-route：缺测速样本仍可入选，能力决定缺测候选顺序", () => {
  const catalog = [cand("agent2api", "glm-5.3"), cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "gemini-4-neon")];
  assert.deepEqual(select({ catalog, recentSuccesses: catalog }), [catalog[2], catalog[1], catalog[0]]);
  assert.deepEqual(select({
    catalog, recentSuccesses: catalog,
    observations: [observation("glm-5.3", 999, { speedSamples: 4, firstResponseSamples: 4 })],
  }), [catalog[2], catalog[1], catalog[0]]);
});

test("smart-route：有效生成速度优先于能力，无效测速保留候选，临期置顶", () => {
  const catalog = [cand("agent2api", "gemini-4-neon"), cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "glm-5.3")];
  assert.deepEqual(select({
    catalog, recentSuccesses: catalog,
    recommendations: snapshot([item("gemini-4-neon", { mode: "expiry", soonestExpiry: NOW + DAY })]),
    observations: [observation("glm-5.3", 90), observation("kimi-k3.1-pro", 50), observation("gemini-4-neon", 999, { lastUsedAt: NOW - DAY - 1 })],
  }), [catalog[0], catalog[2], catalog[1]]);
});

test("smart-route：临期优先于会话粘性、可靠性与 strong 能力排序", () => {
  const catalog = [cand("agent2api", "gemini-4-neon"), cand("agent2api", "glm-5.3")];
  const pinned = catalog[0]!;
  assert.deepEqual(select({
    catalog, recentSuccesses: catalog, pinned, tier: "strong",
    recommendations: snapshot([item("glm-5.3", { mode: "expiry", soonestExpiry: NOW + DAY })]),
    isUnreliable: (candidate) => candidate.model === "glm-5.3",
  }), [catalog[1], catalog[0]]);
});

test("smart-route：生成速度相同先比首响应，再比能力", () => {
  const catalog = [cand("agent2api", "gemini-4-neon"), cand("agent2api", "glm-5.3")];
  const observations = [observation("gemini-4-neon", 50, { avgFirstResponseMs: 200 }), observation("glm-5.3", 50)];
  assert.deepEqual(select({ catalog, recentSuccesses: catalog, observations }), [catalog[1], catalog[0]]);
  assert.deepEqual(select({ catalog, recentSuccesses: catalog, observations: observations.map((row) => ({ ...row, avgFirstResponseMs: 100 })) }), catalog);
});

test("smart-route：Agent2API 测速不借给 Magpie，同能力同速度才比较临期", () => {
  const magpie = cand("magpie", "zcode/GLM-5.3");
  const agent = cand("agent2api", "glm-5.3");
  const best = cand("magpie", "zcode/Gemini-4-Neon");
  assert.deepEqual(select({
    catalog: [magpie, best], recentSuccesses: [magpie, best],
    observations: [observation(magpie.model, 999), observation("glm-5.3", 999)],
  }), [best, magpie]);
  assert.deepEqual(select({
    catalog: [magpie, agent], recentSuccesses: [magpie, agent],
    recommendations: snapshot([item("glm-5.3", { mode: "expiry", soonestExpiry: NOW + DAY })]),
  }), [agent, magpie]);
});

test("smart-route：精确身份去重且熔断引擎不挤掉健康同模型", () => {
  const magpie = cand("magpie", "zcode/GLM-5.3");
  const agent = cand("agent2api", "glm-5.3");
  const catalog = [magpie, agent, { ...agent }];
  assert.deepEqual(select({ catalog, recentSuccesses: catalog }), [magpie, agent]);
  assert.deepEqual(select({ catalog, recentSuccesses: catalog, isPenalized: (candidate) => candidate.engine === "magpie" }), [agent]);
  assert.deepEqual(select({ catalog, recentSuccesses: catalog, isPenalized: () => true }), []);
});

test("smart-route：初选不套用失败回退的两模型上限", () => {
  const catalog = [
    cand("agent2api", "glm-5.3"), cand("agent2api", "kimi-k3.1-pro"),
    cand("agent2api", "gpt-6.2-sol"), cand("agent2api", "gemini-4-neon"),
  ];
  assert.deepEqual(select({ catalog, recentSuccesses: catalog }), [...catalog].reverse());
});

test("smart-route：仅支持可安全改写模型的纯文本请求", () => {
  const candidate = cand("agent2api", "glm-5.3");
  const input = { catalog: [candidate], recentSuccesses: [candidate] };
  for (const body of [
    null, chatBody({ response_format: { type: "json_schema" } }),
    chatBody({ tools: [{ type: "web_search_preview" }] }), chatBody({ n: 2 }),
    chatBody({ previous_response_id: "resp-1" }),
    chatBody({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/a.png" } }] }] }),
  ]) {
    assert.deepEqual(select({ ...input, body }), [], JSON.stringify(body));
  }
  assert.deepEqual(select({ ...input, endpoint: "/v1/embeddings" }), []);
  assert.deepEqual(select({ ...input, endpoint: "/v1/responses", body: { model: "smart-route", input: "hello" } }), [candidate]);
});

test("smart-route：函数工具只用兼容候选，且选择不修改输入", () => {
  const catalog = [cand("agent2api", "muse-wonder"), cand("agent2api", "glm-5.3")];
  const body = chatBody({
    tools: [functionTool], tool_choice: "auto",
    messages: [
      { role: "user", content: "lookup" },
      { role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call-1", content: "result" },
    ],
  });
  const input = { catalog, recentSuccesses: catalog, body, recommendations: snapshot([item("muse-wonder")]) };
  const before = structuredClone(input);
  assert.deepEqual(select(input), [catalog[1]]);
  assert.deepEqual(input, before);
  assert.deepEqual(select({ catalog, recentSuccesses: catalog }), catalog);
});

test("smart-route：单一公开入口，前缀与废弃别名不是入口", () => {
  assert.equal(smartRouteTier("smart-route"), "auto");
  for (const model of ["smart-route-fast", "smart-route-strong", "smart-route-auto", "pool/smart-route", "Smart-Route", "smart-route:strong", "smart-route-", "toString", "__proto__", ""]) {
    assert.equal(smartRouteTier(model), null, model);
  }
  assert.deepEqual(Object.keys(SMART_ROUTE_ALIASES), ["smart-route"]);
});

test("smart-route：strong 档能力优先于实测速度", () => {
  const catalog = [cand("agent2api", "glm-5.3"), cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "gemini-4-neon")];
  const observations = [observation("glm-5.3", 300), observation("kimi-k3.1-pro", 100)];
  assert.deepEqual(select({ catalog, recentSuccesses: catalog, observations }), [catalog[0], catalog[2], catalog[1]]);
  assert.deepEqual(select({ catalog, recentSuccesses: catalog, observations, tier: "strong" }), [catalog[2], catalog[0], catalog[1]]);
});

test("smart-route：会话固定的模型仍合格时排第一，同发行版换引擎次之", () => {
  const catalog = [cand("agent2api", "gemini-4-neon"), cand("agent2api", "glm-5.3"), cand("magpie", "zcode/GLM-5.3")];
  const pinned = cand("agent2api", "glm-5.3");
  assert.deepEqual(select({ catalog, recentSuccesses: catalog, pinned, tier: "strong" }), [catalog[1], catalog[2], catalog[0]]);
  // Pinned pair penalized: the same release on the other engine keeps the conversation.
  assert.deepEqual(select({
    catalog, recentSuccesses: catalog, pinned, tier: "strong",
    isPenalized: (candidate) => candidate.engine === "agent2api" && candidate.model === "glm-5.3",
  }), [catalog[2], catalog[0]]);
  // A pin without evidence is not a reason to dispatch: normal ranking applies.
  assert.deepEqual(select({ catalog: [catalog[0]!], recentSuccesses: [catalog[0]!], pinned }), [catalog[0]]);
});

test("smart-route：成功率不达标与会裁剪历史的候选降到最后，不剔除", () => {
  const catalog = [cand("agent2api", "gemini-4-neon"), cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "glm-5.3")];
  assert.deepEqual(select({
    catalog, recentSuccesses: catalog, tier: "strong",
    isUnreliable: (candidate) => candidate.model === "gemini-4-neon",
    isContextCapped: (candidate) => candidate.model === "kimi-k3.1-pro",
  }), [catalog[2], catalog[1], catalog[0]]);
  // Continuity outranks both demotions: the conversation already lives there.
  assert.deepEqual(select({
    catalog, recentSuccesses: catalog, tier: "strong", pinned: catalog[0],
    isUnreliable: (candidate) => candidate.model === "gemini-4-neon",
  })[0], catalog[0]);
});

test("smart-route：Anthropic Messages 请求可选型", () => {
  const candidate = cand("agent2api", "glm-5.3");
  const body = {
    model: "smart-route",
    system: "You are a coding subagent.",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [{ name: "Read", input_schema: { type: "object" } }],
  };
  assert.deepEqual(select({ endpoint: "/v1/messages", body, catalog: [candidate], recentSuccesses: [candidate] }), [candidate]);
  assert.deepEqual(select({
    endpoint: "/v1/messages", catalog: [candidate], recentSuccesses: [candidate],
    body: { ...body, tools: [{ type: "web_search_20250305", name: "web_search" }] },
  }), []);
});

test("smart-route：长提示实测不命中缓存的候选降到后面，未知不降", () => {
  const catalog = [cand("agent2api", "gemini-4-neon"), cand("agent2api", "glm-5.3"), cand("agent2api", "kimi-k3.1-pro")];
  const observations = [
    observation("gemini-4-neon", 0, { speedSamples: 0, tokensPerSecond: null, longPromptSamples: 626, cachedPromptSamples: 0 }),
    observation("glm-5.3", 0, { speedSamples: 0, tokensPerSecond: null, longPromptSamples: 972, cachedPromptSamples: 968 }),
  ];
  assert.deepEqual(select({ catalog, recentSuccesses: catalog, observations, tier: "strong" }), [catalog[2], catalog[1], catalog[0]]);
});

test("smart-route：Magpie 测速只描述 Magpie 候选，不借给 Agent2API", () => {
  const magpie = cand("magpie", "zcode/GLM-5.3");
  const agent = cand("agent2api", "glm-5.3");
  const catalog = [agent, magpie];
  assert.deepEqual(select({
    catalog, recentSuccesses: catalog,
    magpieObservations: [observation("zcode/glm-5.3", 300)],
  }), [magpie, agent]);
  // The bare release key in Magpie rows matches no Magpie id, so nothing changes.
  assert.deepEqual(select({
    catalog, recentSuccesses: catalog,
    magpieObservations: [observation("glm-5.3", 300)],
  }), [agent, magpie]);
});

const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object" } } });

test("smart-route：自动画像在 fast 与 strong 档之间切换", () => {
  const body = chatBody({ reasoning_effort: "high" });
  assert.equal(profileSmartRouteRequest("auto", body).tier, "strong");
  assert.equal(profileSmartRouteRequest("auto", chatBody({ reasoning_effort: "low" })).tier, "fast");
});

test("smart-route-auto：客户端显式提示优先，低强度走 fast，高强度与思考走 strong", () => {
  const agent = { tools: [tool("a"), tool("b"), tool("c")] };
  assert.equal(profileSmartRouteRequest("auto", chatBody({ ...agent, reasoning_effort: "minimal" })).reason, "effort-low");
  assert.equal(profileSmartRouteRequest("auto", chatBody({ ...agent, reasoning_effort: "minimal" })).tier, "fast");
  assert.equal(profileSmartRouteRequest("auto", { model: "smart-route-auto", input: "hi", reasoning: { effort: "xhigh" } }).reason, "effort-high");
  assert.equal(profileSmartRouteRequest("auto", { messages: [{ role: "user", content: "hi" }], output_config: { effort: "HIGH" } }).tier, "strong");
  const thinking = profileSmartRouteRequest("auto", { messages: [{ role: "user", content: "hi" }], thinking: { type: "enabled", budget_tokens: 4096 } });
  assert.deepEqual([thinking.tier, thinking.reason], ["strong", "thinking"]);
  // Medium effort and disabled thinking state no preference.
  assert.equal(profileSmartRouteRequest("auto", chatBody({ reasoning_effort: "medium", thinking: { type: "disabled" } })).reason, "simple");
});

test("smart-route-auto：三种协议的工具轮次都识别为 agent-loop", () => {
  const chat = chatBody({ messages: [
    { role: "user", content: "fix it" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
  ] });
  const responses = { input: [{ role: "user", content: "fix it" }, { type: "function_call", call_id: "c1", name: "read", arguments: "{}" }] };
  const messages = { messages: [
    { role: "user", content: "fix it" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  ] };
  for (const body of [chat, responses, messages]) {
    assert.deepEqual(profileSmartRouteRequest("auto", body).tier, "strong");
    assert.deepEqual(profileSmartRouteRequest("auto", body).reason, "agent-loop");
  }
});

test("smart-route-auto：多工具编排与长提示走 strong，短问答走 fast", () => {
  const few = chatBody({ tools: [tool("a"), tool("b")] });
  assert.deepEqual([profileSmartRouteRequest("auto", few).tier, profileSmartRouteRequest("auto", few).reason], ["fast", "simple"]);
  const harness = chatBody({ tools: Array.from({ length: SMART_ROUTE_PROFILE.agentTools }, (_, index) => tool(`t${index}`)) });
  assert.equal(profileSmartRouteRequest("auto", harness).reason, "agent-tools");
  const long = chatBody({ messages: [{ role: "user", content: "x".repeat(SMART_ROUTE_PROFILE.longContextTokens * 4) }] });
  assert.deepEqual([profileSmartRouteRequest("auto", long).tier, profileSmartRouteRequest("auto", long).reason], ["strong", "long-context"]);
  assert.deepEqual(profileSmartRouteRequest("auto", chatBody()), { tier: "fast", reason: "simple", promptTokens: estimatePromptTokens(chatBody()) });
});

test("smart-route-auto：提示长度估算覆盖系统提示、历史、工具定义，UTF-8 字节除以 4", () => {
  assert.equal(estimatePromptTokens(null), 0);
  assert.equal(estimatePromptTokens({ model: "x".repeat(400) }), 0);
  assert.equal(estimatePromptTokens({ instructions: "abcdefgh" }), 2);
  // 4 CJK characters = 12 UTF-8 bytes = 3 tokens; JSON parts are measured as serialised.
  assert.equal(estimatePromptTokens({ system: "你好世界" }), 3);
  const body = { system: [{ type: "text", text: "s" }], messages: [{ role: "user", content: "hi" }], tools: [tool("a")] };
  const bytes = ["system", "messages", "tools"].reduce((sum, key) => sum + Buffer.byteLength(JSON.stringify((body as Record<string, unknown>)[key])), 0);
  assert.equal(estimatePromptTokens(body), Math.ceil(bytes / 4));
});

test("smart-route：长提示优先已在同等长度成功过的候选，短提示与未知数据不影响排序", () => {
  const catalog = [cand("agent2api", "gemini-4-neon"), cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "glm-5.3")];
  const proven = new Map([["gemini-4-neon", 20_000], ["glm-5.3", 300_000]]);
  const provenPromptTokens = (candidate: EngineCandidate) => proven.get(candidate.model) ?? null;
  const base = { catalog, recentSuccesses: catalog, tier: "strong" as const, provenPromptTokens };
  // 100k prompt: only glm-5.3 has answered one this large; unknown kimi is unproven too.
  assert.deepEqual(select({ ...base, promptTokens: 100_000 }), [catalog[2], catalog[0], catalog[1]]);
  // A proven size equal to the prompt counts as proven.
  assert.deepEqual(select({ ...base, promptTokens: 20_000 })[0], catalog[0]);
  // Below the threshold size evidence is ignored: plain capability order.
  assert.deepEqual(select({ ...base, promptTokens: CONTEXT_FIT_MIN_TOKENS - 1 }), catalog);
  assert.deepEqual(select({ ...base, promptTokens: 100_000, provenPromptTokens: undefined }), catalog);
  // Continuity still wins: a pinned conversation does not move for size alone.
  assert.deepEqual(select({ ...base, promptTokens: 100_000, pinned: catalog[1] })[0], catalog[1]);
  // Unreliable pairs stay behind even when proven.
  assert.deepEqual(select({ ...base, promptTokens: 100_000, isUnreliable: (candidate) => candidate.model === "glm-5.3" })[0], catalog[0]);
});

test("smart-route：per-account observations 学习可靠性并将低成功率高能力候选降到后面", () => {
  const highCapability = cand("agent2api", "gemini-4-neon");
  const healthy = cand("agent2api", "glm-5.3");
  const sampleCount = SMART_ROUTE_RELIABILITY.minSamples;
  const lowSuccess = 1;
  const observations = [
    observation(highCapability.model, 100, {
      accountId: "eligible-account",
      requests: sampleCount,
      successes: lowSuccess,
      errors: 9,
      availabilityErrors: 9,
    }),
    observation(healthy.model, 100, {
      accountId: "eligible-account",
      requests: sampleCount,
      successes: sampleCount,
      errors: 0,
      availabilityErrors: 0,
    }),
  ];

  assert.deepEqual(select({
    catalog: [highCapability, healthy],
    recentSuccesses: [highCapability, healthy],
    observations,
    tier: "strong",
    observationAccountIds: () => new Set(["eligible-account"]),
    isUnreliable: () => false,
    reliability: () => 0.8,
  }), [healthy, highCapability]);
});

test("smart-route：未在 fresh eligibility sidecar 中的低成功率账号不参与可靠性排序", () => {
  const highCapability = cand("agent2api", "gemini-4-neon");
  const healthy = cand("agent2api", "glm-5.3");
  const sampleCount = SMART_ROUTE_RELIABILITY.minSamples;
  const lowSuccess = 1;
  const observations = [observation(highCapability.model, 100, {
    accountId: "ineligible-account",
    requests: sampleCount,
    successes: lowSuccess,
    errors: sampleCount - lowSuccess,
  })];

  assert.deepEqual(select({
    catalog: [highCapability, healthy],
    recentSuccesses: [highCapability, healthy],
    observations,
    tier: "strong",
    observationAccountIds: () => new Set(["eligible-account"]),
    isUnreliable: () => false,
    reliability: () => 0.8,
  }), [highCapability, healthy]);
});
