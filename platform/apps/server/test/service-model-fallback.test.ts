import { test } from "node:test";
import assert from "node:assert/strict";
import { PlatformService } from "../src/service.js";
import { MODEL_FALLBACK_LIMIT, type ModelFallbackCandidate } from "../src/model-fallback.js";
import { catalogName, modelKey } from "../src/engine-catalog.js";

/**
 * `modelFallbackCandidates` 的惩罚过滤必须在选择/去重/截断内部完成。
 *
 * 直接调用 service 的真实方法（只替换目录、近期成功查询与保险丝状态）：如果
 * 过滤又退回成 `selectModelFallbacks(...).filter(...)`，前两条证据会先占满两个
 * 名额再被丢掉，返回值变成空数组——即使第三条证据是健康的。
 */

const CATALOG = {
  magpie: [{ id: "zcode/Kimi-K3.1-Pro" }, { id: "zcode/Gemini-4-Neon" }],
  agent2api: [{ id: "kimi-k3.1-pro" }, { id: "gemini-4-neon" }, { id: "claude-sonnet-5.5" }],
};

const RECENT_SUCCESSES = [
  { engine: "magpie", model: "zcode/Kimi-K3.1-Pro" },
  { engine: "magpie", model: "zcode/Gemini-4-Neon" },
  { engine: "agent2api", model: "kimi-k3.1-pro" },
  { engine: "agent2api", model: "gemini-4-neon" },
  { engine: "agent2api", model: "claude-sonnet-5.5" },
];

function fakeService(penalized: Array<[string, string]>, now = Date.now()): PlatformService {
  return {
    catalogCache: null,
    adapters: {
      magpie: { models: async () => CATALOG.magpie },
      agent2api: { models: async () => CATALOG.agent2api },
    },
    store: {
      // The method only issues one grouped outcomes query; newest success first.
      db: {
        prepare: () => ({
          all: () => RECENT_SUCCESSES.map((row, index) => ({ ...row, ok: 1, failed: 0, last_ok: now - index })),
        }),
      },
    },
    recommendationEngine: { cachedSnapshot: () => null },
    modelSpeedObservations: () => ({ rows: [] }),
    magpieSpeedObservations: () => ({ rows: [] }),
    engineRecovery: {
      penalized: (key: string, engine: string) => {
        return new Map(penalized.map(([model, side]) => [`${model}|${side}`, now + 60_000])).has(`${key}|${engine}`);
      },
    },
    // 目录/惩罚/近期结果同样用被测类的真实实现，只替换它们的输入。
    engineCatalog: (PlatformService.prototype as unknown as { engineCatalog: () => unknown }).engineCatalog,
    catalogPairs: (PlatformService.prototype as unknown as { catalogPairs: () => unknown }).catalogPairs,
    recentModelOutcomes: (PlatformService.prototype as unknown as { recentModelOutcomes: () => unknown }).recentModelOutcomes,
    isPenalizedCandidate: (PlatformService.prototype as unknown as { isPenalizedCandidate: () => unknown }).isPenalizedCandidate,
    enginePenalized: PlatformService.prototype.enginePenalized,
  } as unknown as PlatformService;
}

async function candidates(service: PlatformService): Promise<ModelFallbackCandidate[]> {
  return PlatformService.prototype.modelFallbackCandidates.call(
    service,
    "gpt-5.3",
    "/v1/chat/completions",
    { messages: [{ role: "user", content: "hi" }] },
  );
}

function labels(result: ModelFallbackCandidate[]): string[] {
  return result.map((entry) => `${entry.engine}/${entry.model}:${entry.reason}`);
}

test("modelFallbackCandidates：两条惩罚证据不吞名额，健康第三条仍入选", async () => {
  // 惩罚键与 service 内部一致：modelKey(catalogName(...)) 归一化后的模型名。
  const service = fakeService([
    ["kimik31pro", "magpie"],
    ["gemini4neon", "magpie"],
  ]);
  const result = await candidates(service);
  assert.deepEqual(labels(result), [
    "agent2api/kimi-k3.1-pro:recent-success",
    "agent2api/gemini-4-neon:recent-success",
  ]);
  assert.equal(result.length <= MODEL_FALLBACK_LIMIT, true);
  assert.equal(
    new Set(result.map((entry) => modelKey(catalogName(entry.engine, entry.model)))).size <= MODEL_FALLBACK_LIMIT,
    true,
  );
});

test("modelFallbackCandidates：惩罚只来自保险丝状态，未惩罚时原顺序不变", async () => {
  const result = await candidates(fakeService([]));
  assert.deepEqual(labels(result), [
    "magpie/zcode/Kimi-K3.1-Pro:recent-success",
    "magpie/zcode/Gemini-4-Neon:recent-success",
  ]);
});

test("modelFallbackCandidates：惩罚过期后模型重新可选", async () => {
  const now = Date.now();
  const service = fakeService([["kimik31pro", "magpie"]], now - 60_001);
  const result = await candidates(service);
  assert.deepEqual(labels(result), [
    "magpie/zcode/Gemini-4-Neon:recent-success",
    "agent2api/kimi-k3.1-pro:recent-success",
  ]);
});

test("engineCandidates：中转前缀不同但同一发行版仍进入跨引擎级联", async () => {
  const service = {
    catalogCache: null,
    adapters: {
      magpie: { models: async () => [{ id: "zcode/gpt-6.2-sol" }] },
      agent2api: { models: async () => [{ id: "casa-gpt-6.2-sol" }] },
    },
    store: {
      listAccounts: () => [
        { engine: "magpie", enabled: true },
        { engine: "agent2api", enabled: true },
      ],
      defaultEngine: () => "agent2api",
    },
    engineCatalog: (PlatformService.prototype as unknown as { engineCatalog: () => unknown }).engineCatalog,
    catalogPairs: (PlatformService.prototype as unknown as { catalogPairs: () => unknown }).catalogPairs,
  } as unknown as PlatformService;
  const result = await PlatformService.prototype.engineCandidates.call(service, "gpt-6.2-sol");
  assert.deepEqual(result, [
    { engine: "agent2api", model: "casa-gpt-6.2-sol" },
    { engine: "magpie", model: "zcode/gpt-6.2-sol" },
  ]);
});

test("engineCatalog: an older in-flight read cannot republish after refresh", async () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  };
  type Model = { id: string };
  const oldMagpie = deferred<Model[]>();
  const oldAgent = deferred<Model[]>();
  const freshMagpie = deferred<Model[]>();
  const freshAgent = deferred<Model[]>();
  const calls = { magpie: 0, agent: 0 };
  const service = {
    catalogCache: null,
    catalogLoad: null,
    catalogGeneration: 0,
    adapters: {
      magpie: { models: () => (++calls.magpie === 1 ? oldMagpie.promise : freshMagpie.promise) },
      agent2api: { models: () => (++calls.agent === 1 ? oldAgent.promise : freshAgent.promise) },
    },
    routingPolicy: { invalidate() {} },
  } as unknown as PlatformService;
  const engineCatalog = PlatformService.prototype.engineCatalog as unknown as
    (this: PlatformService) => Promise<{ entries: Map<string, Array<{ engine: string; model: string }>> }>;
  const oldRead = engineCatalog.call(service);
  assert.deepEqual(calls, { magpie: 1, agent: 1 });
  PlatformService.prototype.refreshEngineCatalog.call(service);
  const freshRead = engineCatalog.call(service);
  assert.deepEqual(calls, { magpie: 2, agent: 2 });
  freshMagpie.resolve([{ id: "fresh-magpie-model" }]);
  freshAgent.resolve([{ id: "fresh-agent-model" }]);
  const fresh = await freshRead;
  assert.ok([...fresh.entries.values()].flat().some((candidate) => candidate.model === "fresh-magpie-model"));
  oldMagpie.resolve([{ id: "old-magpie-model" }]);
  oldAgent.resolve([{ id: "old-agent-model" }]);
  assert.strictEqual(await oldRead, fresh, "waiters from an invalidated generation retry onto the newest snapshot");
  assert.strictEqual(await engineCatalog.call(service), fresh, "a late stale completion cannot replace the fresh cache");
  assert.equal(calls.magpie, 2);
  assert.equal(calls.agent, 2);
});

test("engineCandidates：精确名优先，裸 casa- 名不会被同发行版的其他中转顶替", async () => {
  const service = {
    catalogCache: null,
    adapters: {
      magpie: { models: async () => [{ id: "zcode/gpt-6.2-sol" }] },
      agent2api: { models: async () => [{ id: "gpt-6.2-sol" }, { id: "casa-gpt-6.2-sol" }] },
    },
    store: {
      listAccounts: () => [{ engine: "magpie", enabled: true }, { engine: "agent2api", enabled: true }],
      defaultEngine: () => "agent2api",
    },
    engineCatalog: (PlatformService.prototype as unknown as { engineCatalog: () => unknown }).engineCatalog,
  } as unknown as PlatformService;
  assert.deepEqual(await PlatformService.prototype.engineCandidates.call(service, "casa-gpt-6.2-sol"), [
    { engine: "agent2api", model: "casa-gpt-6.2-sol" },
    { engine: "magpie", model: "zcode/gpt-6.2-sol" },
  ]);
  assert.deepEqual(await PlatformService.prototype.engineCandidates.call(service, "gpt-6.2-sol"), [
    { engine: "agent2api", model: "gpt-6.2-sol" },
    { engine: "magpie", model: "zcode/gpt-6.2-sol" },
  ]);
});
