import { test } from "node:test";
import assert from "node:assert/strict";
import { modelKey, type EngineCandidate } from "../src/engine-catalog.js";
import {
  MODEL_FALLBACK_LIMIT,
  canFallbackModel,
  canSmartRoute,
  providerSuggestedFallback,
  selectModelFallbacks,
  type ModelFallbackCandidate,
} from "../src/model-fallback.js";
import type { RecommendedModel, RecommendationsSnapshot } from "../src/recommendations.js";
import type { RoutingObservation } from "../src/routing-observations.js";
import {
  SMART_ROUTE_ALIASES,
  SMART_ROUTE_REWARD_WEIGHTS,
  profileSmartRouteRequest,
  selectSmartRouteCandidates,
  smartRouteRewardScore,
  smartRouteTier,
} from "../src/smart-route.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function cand(engine: EngineCandidate["engine"], model: string): EngineCandidate {
  return { engine, model };
}

function chatBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: "gpt-6.2-sol", messages: [{ role: "user", content: "hi" }], ...extra };
}

function select(overrides: Partial<Parameters<typeof selectModelFallbacks>[0]> = {}): ModelFallbackCandidate[] {
  return selectModelFallbacks({
    requestedModel: "gpt-6.2-sol",
    endpoint: "/v1/chat/completions",
    body: chatBody(),
    catalog: [],
    recentSuccesses: [],
    now: NOW,
    ...overrides,
  });
}

function labels(result: ModelFallbackCandidate[]): string[] {
  return result.map((entry) => `${entry.engine}/${entry.model}:${entry.reason}`);
}

function observation(model: string, tokensPerSecond: number, overrides: Partial<RoutingObservation> = {}): RoutingObservation {
  return {
    accountId: "a1", model, requests: 5, successes: 5, errors: 0,
    credentialErrors: 0, capacityErrors: 0, firstResponseSamples: 5, speedSamples: 5,
    avgFirstResponseMs: 100, tokensPerSecond, lastUsedAt: NOW - 1000,
    ...overrides,
  };
}

function expiryItem(model: string, overrides: Partial<RecommendedModel> = {}): RecommendedModel {
  return {
    model,
    providers: ["agent2api"],
    reason: "临期账号优先烧积分",
    score: 1,
    urgency: 0.9,
    availableAccounts: 2,
    expiringAccounts: [{ id: "acct-1", name: "临期号", provider: "agent2api", remaining: 100, expiresAt: NOW + DAY }],
    soonestExpiry: NOW + DAY,
    mode: "expiry",
    ...overrides,
  };
}

function snapshot(items: RecommendedModel[], generatedAt = NOW - 30_000): RecommendationsSnapshot {
  return {
    generatedAt,
    mode: "expiry",
    expiryDays: 3,
    items,
    expiringAccounts: items.length,
    note: "test",
  };
}

const functionTool = {
  type: "function",
  function: {
    name: "lookup",
    description: "查表",
    parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  },
};

test("smart-route：只暴露单一入口并按请求信号动态选档", () => {
  assert.deepEqual(Object.keys(SMART_ROUTE_ALIASES), ["smart-route"]);
  assert.equal(smartRouteTier("smart-route"), "auto");
  for (const retired of ["smart-route-fast", "smart-route-strong", "smart-route-auto"]) {
    assert.equal(smartRouteTier(retired), null, retired);
  }
  assert.equal(profileSmartRouteRequest("auto", chatBody()).tier, "fast");
  assert.equal(profileSmartRouteRequest("auto", chatBody({ tools: [functionTool, functionTool, functionTool] })).tier, "strong");
});

test("smart-route：奖励权重有界，急速优先实测吞吐且可被回捞惩罚拉低", () => {
  assert.equal(
    SMART_ROUTE_REWARD_WEIGHTS.fast.speed + SMART_ROUTE_REWARD_WEIGHTS.fast.capability +
      SMART_ROUTE_REWARD_WEIGHTS.reliability + SMART_ROUTE_REWARD_WEIGHTS.context +
      SMART_ROUTE_REWARD_WEIGHTS.cache + SMART_ROUTE_REWARD_WEIGHTS.balance +
      SMART_ROUTE_REWARD_WEIGHTS.success,
    100,
  );
  const base = { speed: 0.5, capability: 0.5, reliability: 0.8, context: 1, cache: 0.5, balance: 0.5, success: 1 };
  assert.ok(smartRouteRewardScore("fast", { ...base, speed: 1, recoveryPenalty: 0 }) >
    smartRouteRewardScore("fast", { ...base, speed: 0, recoveryPenalty: 0 }));
  assert.ok(smartRouteRewardScore("fast", { ...base, recoveryPenalty: 0 }) >
    smartRouteRewardScore("fast", { ...base, recoveryPenalty: 1 }));
});

test("smart-route：动态吞吐与公平奖励改写同档候选顺序", () => {
  const fast = cand("agent2api", "gpt-6.2-sol");
  const slower = cand("agent2api", "gpt-6.1-terra");
  const body = chatBody();
  const initial = selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions", body, catalog: [slower, fast], recentSuccesses: [fast, slower],
    observations: [observation(fast.model, 120), observation(slower.model, 15)], tier: "fast", now: NOW,
  });
  assert.deepEqual(initial, [fast, slower]);

  const fairness = selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions", body, catalog: [fast, slower], recentSuccesses: [fast, slower],
    lastRoutedAt: new Map([
      [JSON.stringify([fast.engine, fast.model]), NOW - 60 * 60 * 1000],
      [JSON.stringify([slower.engine, slower.model]), NOW - 2 * DAY],
    ]),
    tier: "fast", now: NOW,
  });
  assert.deepEqual(fairness, [slower, fast]);

  const reclaim = selectSmartRouteCandidates({
    endpoint: "/v1/chat/completions", body, catalog: [fast, slower], recentSuccesses: [fast, slower],
    recoveryPenalty: (candidate) => candidate.model === fast.model ? 1 : 0,
    tier: "fast", now: NOW,
  });
  assert.deepEqual(reclaim, [slower, fast]);
});

// ---------------------------------------------------------------------------
// canFallbackModel
// ---------------------------------------------------------------------------

test("canFallbackModel：纯文本 chat、Responses 与函数 tools 放行", () => {
  assert.equal(canFallbackModel("/v1/chat/completions", chatBody()), true);
  assert.equal(canFallbackModel("/v1/chat/completions", chatBody({ tools: [functionTool], tool_choice: "auto" })), true);
  assert.equal(canFallbackModel("/v1/chat/completions", chatBody({ tools: [] })), true);
  assert.equal(canFallbackModel("/v1/chat/completions", chatBody({ response_format: { type: "text" } })), true);
  assert.equal(canFallbackModel("/v1/chat/completions", chatBody({ modalities: ["text"], n: 1 })), true);
  assert.equal(canFallbackModel("/v1/responses", { input: "hello" }), true);
  assert.equal(
    canFallbackModel("/v1/responses", {
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
      tools: [functionTool],
      text: { format: { type: "text" } },
    }),
    true,
  );
});

test("canFallbackModel：严格 JSON、音频与多候选参数拒绝跨模型", () => {
  const reject = (body: Record<string, unknown>): void => {
    assert.equal(canFallbackModel("/v1/chat/completions", body), false, JSON.stringify(body));
  };
  reject(chatBody({ response_format: { type: "json_object" } }));
  reject(chatBody({ response_format: { type: "json_schema", json_schema: { name: "x" } } }));
  reject(chatBody({ text: { format: { type: "json_schema" } } }));
  reject(chatBody({ modalities: ["text", "audio"] }));
  reject(chatBody({ audio: { voice: "alloy" } }));
  reject(chatBody({ logprobs: true }));
  reject(chatBody({ top_logprobs: 3 }));
  reject(chatBody({ n: 2 }));
  reject(chatBody({ prediction: { type: "content", content: "x" } }));
  reject(chatBody({ functions: [{ name: "lookup" }] }));
  reject(chatBody({ function_call: { name: "lookup" } }));
});

test("canFallbackModel：image / audio / file 输入一律拒绝", () => {
  const rejectChat = (body: Record<string, unknown>): void => {
    assert.equal(canFallbackModel("/v1/chat/completions", body), false, JSON.stringify(body));
  };
  rejectChat(
    chatBody({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "看图" },
            { type: "image_url", image_url: { url: "https://example.test/a.png" } },
          ],
        },
      ],
    }),
  );
  rejectChat(
    chatBody({
      messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }] }],
    }),
  );
  rejectChat(
    chatBody({
      messages: [{ role: "user", content: [{ type: "file", file: { filename: "a.pdf" } }] }],
    }),
  );
  rejectChat(chatBody({ messages: [{ role: "user", content: "hi", file_id: "file-1" }] }));

  assert.equal(
    canFallbackModel("/v1/responses", {
      input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.test/a.png" }] }],
    }),
    false,
  );
  assert.equal(
    canFallbackModel("/v1/responses", { input: [{ type: "input_file", file_id: "file-1" }] }),
    false,
  );
});

test("canFallbackModel：非函数 tools、未知端点与空 body 拒绝跨模型", () => {
  assert.equal(canFallbackModel("/v1/chat/completions", chatBody({ tools: [{ type: "web_search_preview" }] })), false);
  assert.equal(canFallbackModel("/v1/chat/completions", chatBody({ tools: [{ type: "custom", name: "x" }] })), false);
  assert.equal(canFallbackModel("/v1/chat/completions", chatBody({ tools: [{}] })), false);
  assert.equal(canFallbackModel("/v1/chat/completions", chatBody({ tools: [null] })), false);
  assert.equal(canFallbackModel("/v1/embeddings", chatBody()), false);
  assert.equal(canFallbackModel("/v1/images/generations", chatBody()), false);
  assert.equal(canFallbackModel("/v1/audio/speech", chatBody()), false);
  assert.equal(canFallbackModel("/v1/chat/completions", null), false);
});

test("canFallbackModel：Responses previous_response_id 不得跨模型", () => {
  // 先确认普通 Responses 续写允许回落，确保拒绝原因只能是 previous_response_id。
  assert.equal(canFallbackModel("/v1/responses", { input: "continue" }), true);
  assert.equal(
    canFallbackModel("/v1/responses", { input: "continue", previous_response_id: "resp_abc123" }),
    false,
  );
  assert.deepEqual(
    select({
      endpoint: "/v1/responses",
      body: { input: "continue", previous_response_id: "resp_abc123" },
      catalog: [cand("agent2api", "claude-sonnet-5.5")],
      recentSuccesses: [cand("agent2api", "claude-sonnet-5.5")],
    }),
    [],
  );
});

// ---------------------------------------------------------------------------
// selectModelFallbacks
// ---------------------------------------------------------------------------

test("selectModelFallbacks：目录 + 近期成功/新鲜临期双证据缺一不可", () => {
  // 只有目录，没有近期成功或临期缓存：不产生回落。
  assert.deepEqual(select({ catalog: [cand("agent2api", "claude-sonnet-5.5")] }), []);
  // 有近期成功但目录里没有该模型：不产生回落。
  assert.deepEqual(
    select({
      catalog: [cand("agent2api", "claude-sonnet-5.5")],
      recentSuccesses: [cand("agent2api", "kimi-k3.1-pro")],
    }),
    [],
  );
  // 有新鲜临期缓存但目录里没有该模型：不产生回落。
  assert.deepEqual(
    select({
      catalog: [cand("agent2api", "claude-sonnet-5.5")],
      recommendations: snapshot([expiryItem("kimi-k3.1-pro")]),
    }),
    [],
  );
  // 目录与近期成功同时命中：产生回落。
  assert.deepEqual(
    labels(
      select({
        catalog: [cand("agent2api", "claude-sonnet-5.5")],
        recentSuccesses: [cand("agent2api", "claude-sonnet-5.5")],
      }),
    ),
    ["agent2api/claude-sonnet-5.5:recent-success"],
  );
});

test("selectModelFallbacks：同模型（跨引擎、大小写与标点差异）一律排除", () => {
  const catalog = [cand("magpie", "zcode/GLM-5.3"), cand("agent2api", "glm-5.3"), cand("agent2api", "gpt-6.2-sol")];
  const recentSuccesses = [...catalog];
  assert.deepEqual(
    labels(select({ requestedModel: "zcode/GLM-5.3", catalog, recentSuccesses })),
    ["agent2api/gpt-6.2-sol:recent-success"],
  );
  // 大小写 / 空格 / 标点归一化后仍是同一模型。
  assert.deepEqual(
    select({
      requestedModel: "GLM 5.3",
      catalog: [cand("magpie", "zcode/GLM-5.3"), cand("agent2api", "glm-5.3")],
      recentSuccesses: [cand("magpie", "zcode/GLM-5.3"), cand("agent2api", "glm-5.3")],
    }),
    [],
  );
});

test("selectModelFallbacks：包装名不能把原模型当成跨模型备用", () => {
  const catalog = [
    cand("agent2api", "glm-5.3"), cand("agent2api", "sn-glm-5.3"),
    cand("magpie", "catpaw-glm-5.3"), cand("agent2api", "claude-sonnet-5.5"),
  ];
  for (const requestedModel of ["glm-5.3", "agent2api/sn-glm-5.3", "magpie/catpaw-glm-5.3"]) {
    assert.deepEqual(labels(select({ requestedModel, catalog, recentSuccesses: catalog })), [
      "agent2api/claude-sonnet-5.5:recent-success",
    ]);
  }
});

test("selectModelFallbacks：包装名按发行版去重，实测实例仍优先保留", () => {
  const catalog = [
    cand("agent2api", "sn-glm-5.3"), cand("magpie", "catpaw-glm-5.3"),
    cand("agent2api", "glm-5.3"), cand("agent2api", "claude-sonnet-5.5"),
  ];
  assert.deepEqual(labels(select({
    catalog, recentSuccesses: catalog, observations: [observation("glm-5.3", 50)],
  })), ["agent2api/glm-5.3:recent-success", "agent2api/claude-sonnet-5.5:recent-success"]);
});

test("selectModelFallbacks：仅有首响样本仍可区分生成速度均缺测的候选", () => {
  const catalog = [cand("agent2api", "glm-5.3"), cand("agent2api", "claude-sonnet-5.5")];
  assert.deepEqual(labels(select({
    catalog, recentSuccesses: catalog,
    observations: [observation("claude-sonnet-5.5", 20, { tokensPerSecond: null, speedSamples: 0 })],
  })), ["agent2api/claude-sonnet-5.5:recent-success", "agent2api/glm-5.3:recent-success"]);
});

test("selectModelFallbacks：最多 2 个，均缺测时保留原证据顺序", () => {
  const catalog = [cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "gemini-4-neon"), cand("agent2api", "claude-sonnet-5.5")];
  const recentSuccesses = [
    cand("agent2api", "claude-sonnet-5.5"),
    cand("agent2api", "gemini-4-neon"),
    cand("agent2api", "kimi-k3.1-pro"),
  ];
  const result = select({ catalog, recentSuccesses });
  assert.equal(MODEL_FALLBACK_LIMIT, 2);
  assert.deepEqual(labels(result), [
    "agent2api/claude-sonnet-5.5:recent-success",
    "agent2api/gemini-4-neon:recent-success",
  ]);
});

test("selectModelFallbacks：榜外近期成功或临期推荐不能越过前40能力准入", () => {
  const catalog = [cand("agent2api", "glm-5.3-thinking"), cand("agent2api", "gpt-6.2-sol")];
  assert.deepEqual(select({
    catalog,
    recentSuccesses: [catalog[0]!],
    recommendations: snapshot([expiryItem("glm-5.3-thinking")]),
  }), []);
});

test("selectModelFallbacks：按有效实测速度排序后再去重截断", () => {
  const catalog = [
    cand("agent2api", "kimi-k3.1-pro"),
    cand("agent2api", "gemini-4-neon"),
    cand("magpie", "zcode/GLM-5.3"),
    cand("agent2api", "glm-5.3"),
    cand("agent2api", "claude-sonnet-5.5"),
  ];
  const result = select({
    catalog,
    recentSuccesses: [catalog[0]!, catalog[1]!, catalog[2]!, catalog[3]!, catalog[4]!],
    observations: [
      observation("kimi-k3.1-pro", 10),
      observation("gemini-4-neon", 50),
      observation("glm-5.3", 90),
      observation("claude-sonnet-5.5", 1000, { lastUsedAt: NOW - DAY - 1 }),
    ],
  });
  assert.deepEqual(labels(result), [
    "agent2api/glm-5.3:recent-success",
    "agent2api/gemini-4-neon:recent-success",
  ]);
});

test("selectModelFallbacks：缺测排在实测后，同为缺测时稳定保留证据顺序", () => {
  const catalog = [
    cand("agent2api", "kimi-k3.1-pro"),
    cand("agent2api", "gpt-6.2-sol"),
    cand("agent2api", "gemini-4-neon"),
  ];
  assert.deepEqual(labels(select({
    catalog,
    recentSuccesses: catalog,
    observations: [observation("gemini-4-neon", 50)],
  })), [
    "agent2api/gemini-4-neon:recent-success",
    "agent2api/kimi-k3.1-pro:recent-success",
  ]);
});

test("selectModelFallbacks：显式请求模型本身不经跨模型能力或测速改写", () => {
  const original = cand("agent2api", "gpt-6.2-sol");
  assert.deepEqual(select({
    requestedModel: "gpt-6.2-sol",
    catalog: [original, cand("agent2api", "glm-5.3")],
    recentSuccesses: [cand("agent2api", "glm-5.3")],
  }).map((entry) => entry.model), ["glm-5.3"]);
});

test("selectModelFallbacks：跨引擎同名去重，临期证据优先保留", () => {
  const catalog = [cand("magpie", "zcode/GLM-5.3"), cand("agent2api", "glm-5.3")];
  const result = select({
    catalog,
    recentSuccesses: [cand("magpie", "zcode/GLM-5.3"), cand("agent2api", "glm-5.3")],
    recommendations: snapshot([expiryItem("glm-5.3")]),
  });
  // 两个引擎的同名模型只保留一条；临期证据先入队，后续近期成功不重复追加。
  assert.deepEqual(labels(result), ["agent2api/glm-5.3:expiring-credits"]);
});

test("selectModelFallbacks：惩罚候选在截断前排除，健康第三条证据仍能入选", () => {
  // 修复前：前两条证据都指向被惩罚的 magpie，占满两个名额后才被调用方过滤，
  // 结果为空 —— 即使 agent2api 上还有两个健康的近期成功。
  const catalog = [
    cand("magpie", "zcode/Kimi-K3.1-Pro"),
    cand("magpie", "zcode/Gemini-4-Neon"),
    cand("agent2api", "kimi-k3.1-pro"),
    cand("agent2api", "gemini-4-neon"),
    cand("agent2api", "claude-sonnet-5.5"),
  ];
  const recentSuccesses = [
    cand("magpie", "zcode/Kimi-K3.1-Pro"),
    cand("magpie", "zcode/Gemini-4-Neon"),
    cand("agent2api", "kimi-k3.1-pro"),
    cand("agent2api", "gemini-4-neon"),
    cand("agent2api", "claude-sonnet-5.5"),
  ];
  const result = select({
    catalog,
    recentSuccesses,
    isPenalized: (candidate) => candidate.engine === "magpie",
  });
  assert.deepEqual(labels(result), [
    "agent2api/kimi-k3.1-pro:recent-success",
    "agent2api/gemini-4-neon:recent-success",
  ]);
  // 截断按去重后的模型计：最多两种模型。
  assert.equal(new Set(result.map((entry) => modelKey(entry.model))).size <= MODEL_FALLBACK_LIMIT, true);
});

test("selectModelFallbacks：被惩罚引擎不得靠同名去重挤掉同模型的健康引擎", () => {
  const catalog = [
    cand("magpie", "zcode/GLM-5.3"),
    cand("agent2api", "glm-5.3"),
    cand("agent2api", "kimi-k3.1-pro"),
  ];
  const result = select({
    catalog,
    // 惩罚引擎的证据排在前面；若先去重再过滤，agent2api/glm-5.3 会被同名去重吞掉。
    recentSuccesses: [
      cand("magpie", "zcode/GLM-5.3"),
      cand("agent2api", "glm-5.3"),
      cand("agent2api", "kimi-k3.1-pro"),
    ],
    isPenalized: (candidate) => candidate.engine === "magpie" && candidate.model === "zcode/GLM-5.3",
  });
  assert.deepEqual(labels(result), [
    "agent2api/glm-5.3:recent-success",
    "agent2api/kimi-k3.1-pro:recent-success",
  ]);
});

test("selectModelFallbacks：临期证据指向被惩罚引擎时不占名额", () => {
  const catalog = [cand("agent2api", "glm-5.3"), cand("agent2api", "kimi-k3.1-pro")];
  const result = select({
    catalog,
    recommendations: snapshot([expiryItem("glm-5.3")]),
    recentSuccesses: [cand("agent2api", "kimi-k3.1-pro")],
    isPenalized: (candidate) => candidate.model === "glm-5.3",
  });
  assert.deepEqual(labels(result), ["agent2api/kimi-k3.1-pro:recent-success"]);
});

test("selectModelFallbacks：未知与媒体模型即使有近期成功也不入选", () => {
  const catalog = [
    cand("agent2api", "text-embedding-3-large"),
    cand("agent2api", "dall-e-3"),
    cand("agent2api", "whisper-1"),
    cand("agent2api", "sora-2"),
    cand("agent2api", "gpt-image-1"),
    cand("agent2api", "omni-moderation-latest"),
    cand("agent2api", "gpt-4o-realtime-preview"),
    cand("agent2api", "acme-pro-9000"),
    cand("agent2api", "claude-sonnet-5.5"),
  ];
  const result = select({ catalog, recentSuccesses: [...catalog] });
  assert.deepEqual(labels(result), ["agent2api/claude-sonnet-5.5:recent-success"]);
});

test("selectModelFallbacks：函数 tools 时普通文本模型可回落，且 body.tools 原样不改", () => {
  const tools = [functionTool];
  const body = chatBody({ tools, tool_choice: { type: "function", function: { name: "lookup" } } });
  const before = structuredClone(body);
  const catalog = [cand("agent2api", "claude-sonnet-5.5"), cand("agent2api", "deepseek-r1")];
  const recentSuccesses = [...catalog];

  assert.equal(canFallbackModel("/v1/chat/completions", body), true);
  assert.deepEqual(labels(select({ body, catalog, recentSuccesses })), [
    "agent2api/claude-sonnet-5.5:recent-success",
  ]);
  // 函数调用不支持的推理模型在带 tools 时被排除。
  assert.deepEqual(labels(select({ body, catalog, recentSuccesses })).includes("agent2api/deepseek-r1:recent-success"), false);
  // 不带 tools 也不能绕过能力准入：旧推理模型没有前40证据。
  assert.deepEqual(labels(select({ body: chatBody(), catalog, recentSuccesses })), [
    "agent2api/claude-sonnet-5.5:recent-success",
  ]);
  // tools 数组及其元素未被实现改写。
  assert.deepEqual(body, before);
  assert.equal(body.tools, tools);
});

test("selectModelFallbacks：过期、未来与无效临期缓存都不作为证据", () => {
  const catalog = [cand("agent2api", "glm-5.3"), cand("agent2api", "kimi-k3.1-pro")];

  // 生成时间过旧（超过新鲜窗口）。
  assert.deepEqual(select({ catalog, recommendations: snapshot([expiryItem("glm-5.3")], NOW - 5 * 60_000) }), []);
  // 生成时间在未来。
  assert.deepEqual(select({ catalog, recommendations: snapshot([expiryItem("glm-5.3")], NOW + 60_000) }), []);
  // 新鲜缓存可用。
  assert.deepEqual(
    labels(select({ catalog, recommendations: snapshot([expiryItem("glm-5.3")], NOW - 30_000) })),
    ["agent2api/glm-5.3:expiring-credits"],
  );
  // 条目级证据不成立：非临期、无可用账号、无到期时间、已到期。
  assert.deepEqual(
    select({
      catalog,
      recommendations: snapshot([
        expiryItem("kimi-k3.1-pro", { mode: "spread" }),
        expiryItem("kimi-k3.1-pro", { availableAccounts: 0 }),
        expiryItem("kimi-k3.1-pro", { soonestExpiry: null }),
        expiryItem("kimi-k3.1-pro", { soonestExpiry: NOW }),
        expiryItem("glm-5.3"),
      ]),
    }).map((entry) => entry.model),
    ["glm-5.3"],
  );
});

// ---------------------------------------------------------------------------
// canSmartRoute: Anthropic Messages for clients that opted into smart-route
// ---------------------------------------------------------------------------

function messagesBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "smart-route",
    system: [{ type: "text", text: "You are a coding subagent.", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Read the fixture." }] },
      { role: "assistant", content: [
        { type: "thinking", thinking: "plan", signature: "sig" },
        { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a.ts" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "contents" }] }] },
    ],
    tools: [{ name: "Read", description: "read", input_schema: { type: "object", properties: {} } }],
    max_tokens: 1024,
    ...extra,
  };
}

test("canSmartRoute：Messages 文本、thinking 与客户端工具轮次放行，普通回退仍不放行", () => {
  for (const endpoint of ["/v1/messages", "/v1/messages/count_tokens"]) {
    assert.equal(canSmartRoute(endpoint, messagesBody()), true, endpoint);
  }
  assert.equal(canSmartRoute("/v1/messages", messagesBody({ system: "plain", tools: undefined })), true);
  assert.equal(canSmartRoute("/v1/messages", messagesBody({ tools: [{ type: "custom", name: "x", input_schema: {} }] })), true);
  // Bare-name fallback keeps its scope: a client that named a model on the
  // Messages API is never moved to another model.
  assert.equal(canFallbackModel("/v1/messages", messagesBody()), false);
  // smart-route still accepts everything plain fallback accepts.
  assert.equal(canSmartRoute("/v1/chat/completions", chatBody()), true);
});

test("canSmartRoute：图片、文档、服务端工具与结构化输出拒绝", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "xx" } };
  for (const body of [
    messagesBody({ messages: [{ role: "user", content: [image] }] }),
    messagesBody({ messages: [{ role: "user", content: [{ type: "document", source: { type: "text", data: "x" } }] }] }),
    messagesBody({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [image] }] }] }),
    messagesBody({ tools: [{ type: "web_search_20250305", name: "web_search" }] }),
    messagesBody({ tools: [{ type: "bash_20250124", name: "bash" }] }),
    messagesBody({ system: [image] }),
    messagesBody({ output_format: { type: "json_schema", schema: {} } }),
    messagesBody({ output_config: { format: { type: "json_schema", schema: {} } } }),
    messagesBody({ thread: { id: "thread_fixture" } }),
    messagesBody({ mcp_servers: [{ type: "url", url: "https://example.test" }] }),
    messagesBody({ messages: [] }),
    messagesBody({ messages: [{ role: "system", content: "x" }] }),
  ]) {
    assert.equal(canSmartRoute("/v1/messages", body), false, JSON.stringify(body).slice(0, 160));
  }
  assert.equal(canSmartRoute("/v1/messages", null), false);
  assert.equal(canSmartRoute("/v1/embeddings", messagesBody()), false);
});

test("selectModelFallbacks：smart-route 的 Messages 请求可回退，strong 按能力排序", () => {
  const catalog = [cand("agent2api", "glm-5.3"), cand("agent2api", "gemini-4-neon"), cand("agent2api", "claude-sonnet-5.5")];
  const base = {
    requestedModel: "kimi-k3.1-pro", endpoint: "/v1/messages", body: messagesBody(), catalog, recentSuccesses: catalog,
    observations: [observation("glm-5.3", 300)],
  };
  assert.deepEqual(select(base), []);
  assert.deepEqual(labels(select({ ...base, smartRoute: true })), ["agent2api/glm-5.3:recent-success", "agent2api/gemini-4-neon:recent-success"]);
  assert.deepEqual(labels(select({ ...base, smartRoute: true, tier: "strong" })), ["agent2api/gemini-4-neon:recent-success", "agent2api/claude-sonnet-5.5:recent-success"]);
});

test("selectModelFallbacks：近期成功率不达标的候选排到最后但不剔除", () => {
  const catalog = [cand("agent2api", "gemini-4-neon"), cand("agent2api", "glm-5.3")];
  const result = select({
    catalog, recentSuccesses: catalog, tier: "strong",
    isUnreliable: (candidate) => candidate.model === "gemini-4-neon",
  });
  assert.deepEqual(labels(result), ["agent2api/glm-5.3:recent-success", "agent2api/gemini-4-neon:recent-success"]);
});

test("selectModelFallbacks：长提示优先已在同等长度成功过的备用，未达阈值不影响", () => {
  const catalog = [cand("agent2api", "glm-5.3"), cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "gemini-4-neon")];
  const proven = new Map([["gemini-4-neon", 300_000]]);
  const base = {
    catalog,
    recentSuccesses: catalog,
    tier: "strong" as const,
    provenPromptTokens: (candidate: EngineCandidate) => proven.get(candidate.model) ?? null,
  };
  // Capability order alone would keep gemini first; size evidence promotes nothing else past it.
  assert.deepEqual(labels(select({ ...base, promptTokens: 200_000 })), ["agent2api/gemini-4-neon:recent-success", "agent2api/kimi-k3.1-pro:recent-success"]);
  proven.set("gemini-4-neon", 50_000);
  proven.set("glm-5.3", 250_000);
  // Only glm-5.3 answered a 200k prompt: it takes the first of the two slots.
  assert.deepEqual(labels(select({ ...base, promptTokens: 200_000 })), ["agent2api/glm-5.3:recent-success", "agent2api/gemini-4-neon:recent-success"]);
  assert.deepEqual(labels(select({ ...base, promptTokens: 4_000 })), ["agent2api/gemini-4-neon:recent-success", "agent2api/kimi-k3.1-pro:recent-success"]);
});

test("selectSameReleaseFallbacks：同一发行版的其他中转，需近期成功证据，熔断跳过、不可靠排后", async () => {
  const { selectSameReleaseFallbacks, SAME_RELEASE_LIMIT } = await import("../src/model-fallback.js");
  const original = cand("agent2api", "casa-gpt-6.2-astra");
  const catalog = [
    original,
    cand("agent2api", "gpt-6.2-astra"),
    cand("agent2api", "codexrelay-gpt-6.2-astra"),
    cand("agent2api", "novapis-gpt-6.2-astra"),
    cand("magpie", "apikeyfun/gpt-6.2-astra"),
    cand("agent2api", "gpt-6.2-astra-pro"),
    cand("agent2api", "gpt-6.2-sol"),
  ];
  const recentSuccesses = [
    cand("magpie", "apikeyfun/gpt-6.2-astra"),
    cand("agent2api", "gpt-6.2-astra"),
    cand("agent2api", "codexrelay-gpt-6.2-astra"),
    cand("agent2api", "gpt-6.2-astra-pro"),
    cand("agent2api", "gpt-6.2-sol"),
  ];
  const base = { original, endpoint: "/v1/chat/completions", body: chatBody({ tools: [{ type: "function", function: { name: "x", parameters: {} } }] }), catalog, recentSuccesses };
  // No evidence (novapis) is never tried; other tiers (-pro) and releases (sol) are not the same release.
  assert.deepEqual(labels(selectSameReleaseFallbacks(base)), [
    "magpie/apikeyfun/gpt-6.2-astra:same-release",
    "agent2api/gpt-6.2-astra:same-release",
    "agent2api/codexrelay-gpt-6.2-astra:same-release",
  ]);
  assert.equal(selectSameReleaseFallbacks(base).length <= SAME_RELEASE_LIMIT, true);
  assert.deepEqual(labels(selectSameReleaseFallbacks({
    ...base,
    isPenalized: (candidate) => candidate.model === "gpt-6.2-astra",
    isUnreliable: (candidate) => candidate.engine === "magpie",
  })), ["agent2api/codexrelay-gpt-6.2-astra:same-release", "magpie/apikeyfun/gpt-6.2-astra:same-release"]);
  // Non-portable requests (stateful Responses) do not switch relays either.
  assert.deepEqual(selectSameReleaseFallbacks({ ...base, endpoint: "/v1/responses", body: { input: "hi", previous_response_id: "r1" } }), []);
});

test("providerSuggestedFallback：仅接受同引擎、同服务商的建议目标", () => {
  const original = cand("agent2api", "apifuli-gpt-6.3-astra");
  const target = cand("agent2api", "apifuli-gpt-6-astra");
  const catalog = [original, target, cand("agent2api", "openminds-gpt-6-astra"), cand("magpie", "apifuli/gpt-6-astra")];
  assert.deepEqual(providerSuggestedFallback(original, "gpt-6-astra", catalog), {
    ...target, reason: "provider-suggested",
  });
  assert.equal(providerSuggestedFallback(original, "gpt-6-astra", catalog, (candidate) => candidate.model === target.model), null);
  assert.equal(providerSuggestedFallback(original, "gpt-6-astra", [original, catalog[2]!]), null);
});

test("selectSameReleaseFallbacks：xingchi/gpt-6.3-astra 可匹配 apifuli/omniai/jarvis 同发行版中转", async () => {
  const { selectSameReleaseFallbacks } = await import("../src/model-fallback.js");
  const original = cand("magpie", "xingchi/gpt-6.3-astra");
  const catalog = [
    original,
    cand("agent2api", "apifuli-gpt-6.3-astra"),
    cand("agent2api", "omniai-gpt-6.3-astra"),
    cand("agent2api", "jarvis-gpt-6.3-astra"),
    cand("agent2api", "apifuli-gpt-6.2-sol"),
  ];
  const recentSuccesses = [
    cand("agent2api", "apifuli-gpt-6.3-astra"),
    cand("agent2api", "omniai-gpt-6.3-astra"),
    cand("agent2api", "jarvis-gpt-6.3-astra"),
    cand("agent2api", "apifuli-gpt-6.2-sol"),
  ];
  assert.deepEqual(
    labels(selectSameReleaseFallbacks({
      original,
      endpoint: "/v1/chat/completions",
      body: chatBody({ tools: [functionTool] }),
      catalog,
      recentSuccesses,
    })),
    [
      "agent2api/apifuli-gpt-6.3-astra:same-release",
      "agent2api/omniai-gpt-6.3-astra:same-release",
      "agent2api/jarvis-gpt-6.3-astra:same-release",
    ],
  );
});

test("selectSameReleaseFallbacks：Numes 免费档 kimi 与 kimi-k3.1-pro 算同一发行版", async () => {
  const { selectSameReleaseFallbacks } = await import("../src/model-fallback.js");
  const original = cand("agent2api", "numes-free-kimi-k3.1-pro");
  const catalog = [
    original,
    cand("agent2api", "kimi-k3.1-pro"),
    cand("agent2api", "sn-kimi-k3-1-pro"),
    cand("agent2api", "glm-5.3"),
  ];
  const recentSuccesses = [cand("agent2api", "kimi-k3.1-pro"), cand("agent2api", "sn-kimi-k3-1-pro")];
  // Numes 上游整池 503（2026-12-04）时，同一发行版的其他中转按证据顶上；无关发行版不进来。
  assert.deepEqual(labels(selectSameReleaseFallbacks({
    original, endpoint: "/v1/chat/completions", body: chatBody(), catalog, recentSuccesses,
  })), [
    "agent2api/kimi-k3.1-pro:same-release",
    "agent2api/sn-kimi-k3-1-pro:same-release",
  ]);
  // 被判定不可靠的中转排到最后，不抢首选（这里只有它一个候选）。
  assert.deepEqual(labels(selectSameReleaseFallbacks({
    original, endpoint: "/v1/chat/completions", body: chatBody(), catalog,
    recentSuccesses: [cand("agent2api", "sn-kimi-k3-1-pro")],
    isUnreliable: (candidate) => candidate.model === "sn-kimi-k3-1-pro",
  })), ["agent2api/sn-kimi-k3-1-pro:same-release"]);
  // 没有成功证据的中转不试：宁可在原路失败，也不多等一次上游。
  assert.deepEqual(selectSameReleaseFallbacks({
    original, endpoint: "/v1/chat/completions", body: chatBody(), catalog, recentSuccesses: [],
  }), []);
});
