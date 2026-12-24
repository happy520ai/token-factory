import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_CAPABILITY_LIMIT,
  MODEL_SPEED_MIN_SAMPLES,
  compareModelSpeed,
  modelCapabilityRank,
  observedModelSpeed,
  observedPromptCache,
} from "../src/model-performance.js";
import type { RoutingObservation } from "../src/routing-observations.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function observation(overrides: Partial<RoutingObservation> = {}): RoutingObservation {
  return {
    accountId: "a1", model: "glm-5.3", requests: 5, successes: 5, errors: 0,
    credentialErrors: 0, capacityErrors: 0, availabilityErrors: 0, firstResponseSamples: 5, speedSamples: 5,
    avgFirstResponseMs: 100, tokensPerSecond: 20, lastUsedAt: NOW - 1000,
    ...overrides,
  };
}

test("capability snapshot contains exactly forty distinct releases", () => {
  const models = [
    "claude-fable-5.2", "gpt-6.2-astra", "gemini-4-neon", "gemini-4-carbon",
    "claude-opus-5.5", "gpt-6.2-sol", "claude-sonnet-5.5", "gemini-4-hydrogen",
    "gpt-6.1-terra", "gemini-4-argon", "muse-wonder-full", "kimi-k3.1-pro",
    "muse-wonder", "qwen4-max", "claude-haiku-5.5", "muse-ember", "grok-4.7",
    "tencent-hy4", "deepseek-v4.1-flash-1017", "glm-5.3", "ernie-5.5-flash-preview",
    "inkling-2-small", "mimo-v2.6-pro", "ling-3.1-flash-1019", "minimax-m3.1-flash",
    "step-5-preview", "qwen3.8-flash-next", "joyai-vl-preview", "gpt-6-luna",
    "glm-5.3-flash", "mimo-v2.6-flash", "mistral-large-4", "muse-spark-open",
    "agnes-2.5-pro-theta", "ling-3.2-air", "quasar-1.2-358b", "deepseek-v4-pro-0813",
    "nanbeige4.3-33b", "inkling-2-mini", "qwen3.8-27b",
  ];
  assert.equal(models.length, MODEL_CAPABILITY_LIMIT);
  assert.equal(new Set(models).size, MODEL_CAPABILITY_LIMIT);
  models.forEach((model, index) => assert.equal(modelCapabilityRank(model), index + 1, model));
});

test("capability accepts transport wrappers, not unranked siblings or effort suffixes", () => {
  assert.equal(modelCapabilityRank(" zcode/GLM-5.3 "), modelCapabilityRank("glm-5.3"));
  assert.equal(modelCapabilityRank("sn-claude-sonnet-5.5"), modelCapabilityRank("claude-sonnet-5.5"));
  assert.equal(modelCapabilityRank("catpaw-gpt-6.2-sol"), modelCapabilityRank("gpt-6.2-sol"));
  for (const model of ["kimi-k3", "kimi-k2", "minimax-m3", "qwen3.8-4b", "glm-5.3-thinking", "glm-5.3-max", "gpt-6.2-sol-preview", "qwen4-max-max", "acme-pro-9000", ""]) {
    assert.equal(modelCapabilityRank(model), null, model);
  }
});

test("missing observations remain unknown rather than zero", () => {
  assert.deepEqual(observedModelSpeed("glm-5.3", [], NOW), {
    tokensPerSecond: null, avgFirstResponseMs: null, speedSamples: 0,
  });
});

test("model speed uses sample-weighted valid account rates and first response", () => {
  const rows = [observation(), observation({
    accountId: "a2", requests: 15, successes: 15, speedSamples: 15,
    firstResponseSamples: 15, tokensPerSecond: 100, avgFirstResponseMs: 300,
  })];
  const before = structuredClone(rows);
  assert.deepEqual(observedModelSpeed("GLM-5.3", rows, NOW), {
    tokensPerSecond: 80, avgFirstResponseMs: 250, speedSamples: 20,
  });
  assert.deepEqual(rows, before);
});

test("speed is exact-release and exact-transport scoped, with trim/case normalization only", () => {
  const rows = [
    observation({ model: " GLM-5.3 " }),
    observation({ model: "glm-5.3-flash", tokensPerSecond: 999 }),
    observation({ model: "glm-5.3-max", tokensPerSecond: 999 }),
    observation({ model: "zcode/glm-5.3", tokensPerSecond: 999 }),
    observation({ model: "sn-glm-5.3", tokensPerSecond: 999 }),
    observation({ model: "catpaw-glm-5.3", tokensPerSecond: 999 }),
    observation({ model: "glm53", tokensPerSecond: 999 }),
  ];
  assert.equal(observedModelSpeed("glm-5.3", rows, NOW).tokensPerSecond, 20);
});

test("excluded account evidence does not contribute to speed", () => {
  const rows = [observation(), observation({ accountId: "disabled", tokensPerSecond: 999 })];
  assert.equal(observedModelSpeed("glm-5.3", rows, NOW, new Set(["a1"])).tokensPerSecond, 20);
  assert.equal(observedModelSpeed("glm-5.3", rows, NOW, new Set()).tokensPerSecond, null);
});

test("invalid, insufficient, stale, future and unreliable samples stay unknown", () => {
  const invalid: Array<Partial<RoutingObservation>> = [
    { speedSamples: MODEL_SPEED_MIN_SAMPLES - 1 }, { speedSamples: 5.5 },
    { tokensPerSecond: null }, { tokensPerSecond: 0 }, { tokensPerSecond: -1 },
    { tokensPerSecond: Number.NaN }, { tokensPerSecond: Number.POSITIVE_INFINITY },
    { lastUsedAt: NOW - DAY - 1 }, { lastUsedAt: NOW + 1 }, { lastUsedAt: null },
    { lastUsedAt: Number.NaN }, { requests: 10, successes: 5, errors: 5, availabilityErrors: 5 },
  ];
  for (const overrides of invalid) {
    assert.equal(observedModelSpeed("glm-5.3", [observation(overrides)], NOW).tokensPerSecond, null, JSON.stringify(overrides));
  }
  assert.equal(observedModelSpeed("glm-5.3", [observation({ lastUsedAt: NOW - DAY })], NOW).tokensPerSecond, 20);
  assert.equal(observedModelSpeed("glm-5.3", [observation({ requests: 10, successes: 8, errors: 2 })], NOW).tokensPerSecond, 20);
});

test("client-shaped errors do not poison speed evidence, while availability errors still do", () => {
  assert.equal(observedModelSpeed("glm-5.3", [observation({
    requests: 25, successes: 10, errors: 15, availabilityErrors: 0,
  })], NOW).tokensPerSecond, 20);
  assert.equal(observedModelSpeed("glm-5.3", [observation({
    requests: 13, successes: 10, errors: 3, availabilityErrors: 3,
  })], NOW).tokensPerSecond, null);
});

test("insufficient first response data does not discard a valid generation speed", () => {
  assert.deepEqual(observedModelSpeed("glm-5.3", [observation({ firstResponseSamples: 4 })], NOW), {
    tokensPerSecond: 20, avgFirstResponseMs: null, speedSamples: 5,
  });
});

test("first response remains measured when completion-token evidence is missing or insufficient", () => {
  for (const speed of [{ speedSamples: 0, tokensPerSecond: null }, { speedSamples: 4, tokensPerSecond: 20 }]) {
    assert.deepEqual(observedModelSpeed("glm-5.3", [observation(speed)], NOW), {
      tokensPerSecond: null, avgFirstResponseMs: 100, speedSamples: 0,
    });
  }
});

test("first-response evidence still requires fresh, reliable and sufficient samples", () => {
  for (const invalid of [
    { firstResponseSamples: 4 }, { firstResponseSamples: 5.5 },
    { avgFirstResponseMs: null }, { avgFirstResponseMs: 0 }, { avgFirstResponseMs: Number.NaN },
    { lastUsedAt: NOW - DAY - 1 }, { lastUsedAt: NOW + 1 }, { successes: 5, errors: 5, availabilityErrors: 5 },
  ]) {
    const rows = [observation({ speedSamples: 0, tokensPerSecond: null, ...invalid })];
    assert.equal(observedModelSpeed("glm-5.3", rows, NOW).avgFirstResponseMs, null);
  }
});

test("comparison ranks measured speed descending, unknown last, and equal speeds by first response", () => {
  const slow = { tokensPerSecond: 10, avgFirstResponseMs: 10, speedSamples: 5 };
  const fast = { tokensPerSecond: 100, avgFirstResponseMs: 500, speedSamples: 5 };
  const unknown = { tokensPerSecond: null, avgFirstResponseMs: null, speedSamples: 0 };
  assert.ok(compareModelSpeed(fast, slow) < 0);
  assert.ok(compareModelSpeed(slow, unknown) < 0);
  assert.ok(compareModelSpeed(unknown, fast) > 0);
  assert.equal(compareModelSpeed(unknown, unknown), 0);
  assert.ok(compareModelSpeed(slow, { ...slow, avgFirstResponseMs: 100 }) < 0);
  const firstResponseOnly = { ...unknown, avgFirstResponseMs: 50 };
  assert.ok(compareModelSpeed(firstResponseOnly, unknown) < 0);
  assert.ok(compareModelSpeed(unknown, firstResponseOnly) > 0);
  assert.ok(compareModelSpeed(slow, firstResponseOnly) < 0);
  assert.ok(compareModelSpeed(firstResponseOnly, slow) > 0);
});

test("capability: configured relay prefixes and hyphenated versions resolve to the same release", () => {
  for (const [alias, release] of [
    ["casa-gpt-6.2-astra", "gpt-6.2-astra"], ["codexrelay-gpt-6.2-sol", "gpt-6.2-sol"],
    ["novapis-gpt-6.1-terra", "gpt-6.1-terra"], ["sn-kimi-k3-1-pro", "kimi-k3.1-pro"],
    ["claude-opus-5-5", "claude-opus-5.5"], ["mrouter/deepseek-v4-1-flash-1017", "deepseek-v4.1-flash-1017"],
    // Numes 的 `…:free` 是同一发行版的免费容量档，不是改动版（RELEASE_ALIASES）
    ["numes-free-kimi-k3.1-pro", "kimi-k3.1-pro"],
  ] as const) {
    assert.notEqual(modelCapabilityRank(release), null, release);
    assert.equal(modelCapabilityRank(alias), modelCapabilityRank(release), alias);
  }
  // Normalisation is spelling only: unranked releases, effort suffixes and
  // modified variants behind a relay stay out.
  for (const model of ["xingchi-gpt-6.1-sol", "step-5-preview-max", "casa-gpt-6.2-astra-max", "numes-free-glm-5.3-flash-uncensored", "kimi-k3-pro", "qwen3-8-4b"]) {
    assert.equal(modelCapabilityRank(model), null, model);
  }
});

test("capability: every snapshot release keeps its own rank after normalisation", () => {
  const ranks = new Set<number | null>();
  for (const model of [
    "claude-fable-5.2", "gpt-6.2-astra", "gemini-4-neon", "gemini-4-carbon",
    "claude-opus-5.5", "gpt-6.2-sol", "claude-sonnet-5.5", "gemini-4-hydrogen",
    "gpt-6.1-terra", "gemini-4-argon", "muse-wonder-full", "kimi-k3.1-pro",
    "muse-wonder", "qwen4-max", "claude-haiku-5.5", "muse-ember", "grok-4.7",
    "tencent-hy4", "deepseek-v4.1-flash-1017", "glm-5.3", "ernie-5.5-flash-preview",
    "inkling-2-small", "mimo-v2.6-pro", "ling-3.1-flash-1019", "minimax-m3.1-flash",
    "step-5-preview", "qwen3.8-flash-next", "joyai-vl-preview", "gpt-6-luna",
    "glm-5.3-flash", "mimo-v2.6-flash", "mistral-large-4", "muse-spark-open",
    "agnes-2.5-pro-theta", "ling-3.2-air", "quasar-1.2-358b", "deepseek-v4-pro-0813",
    "nanbeige4.3-33b", "inkling-2-mini", "qwen3.8-27b",
  ]) {
    ranks.add(modelCapabilityRank(model.replace(/(\d)\.(\d)/g, "$1-$2")));
  }
  assert.equal(ranks.has(null), false);
  assert.equal(ranks.size, MODEL_CAPABILITY_LIMIT);
});

test("prompt cache: below the long-prompt sample floor stays unknown", () => {
  assert.equal(observedPromptCache("glm-5.3", [observation({ longPromptSamples: 9, cachedPromptSamples: 0 })], NOW), null);
  assert.equal(observedPromptCache("glm-5.3", [observation()], NOW), null, "rows without cache fields are unknown");
});

test("prompt cache: measured hit rate decides, summed across accounts of the same model", () => {
  assert.equal(observedPromptCache("glm-5.3", [observation({ longPromptSamples: 626, cachedPromptSamples: 0 })], NOW), false);
  assert.equal(observedPromptCache("glm-5.3", [observation({ longPromptSamples: 972, cachedPromptSamples: 968 })], NOW), true);
  assert.equal(observedPromptCache("glm-5.3", [
    observation({ longPromptSamples: 8, cachedPromptSamples: 0 }),
    observation({ accountId: "a2", longPromptSamples: 8, cachedPromptSamples: 8 }),
  ], NOW), true);
  // Stale or future rows are not evidence; another model's rows never count.
  assert.equal(observedPromptCache("glm-5.3", [observation({ longPromptSamples: 50, lastUsedAt: NOW - DAY - 1 })], NOW), null);
  assert.equal(observedPromptCache("glm-5.3", [observation({ longPromptSamples: 50, lastUsedAt: NOW + 1 })], NOW), null);
  assert.equal(observedPromptCache("glm-5.3", [observation({ longPromptSamples: 50, cachedPromptSamples: 0 })], NOW), false);
  assert.equal(observedPromptCache("glm-5.3", [
    observation({ accountId: "live", longPromptSamples: 10, cachedPromptSamples: 0 }),
    observation({ accountId: "disabled", longPromptSamples: 100, cachedPromptSamples: 100 }),
  ], NOW, new Set(["live"])), false, "ineligible account cache hits must not leak into the score");
  assert.equal(observedPromptCache("glm-5.3", [observation({ longPromptSamples: 50, cachedPromptSamples: 50 })], NOW, new Set()), null);
  assert.equal(observedPromptCache("kimi-k3.1-pro", [observation({ longPromptSamples: 50, cachedPromptSamples: 0 })], NOW), null);
});
