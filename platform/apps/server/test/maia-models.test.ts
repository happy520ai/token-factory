import { test } from "node:test";
import assert from "node:assert/strict";
import { PlatformService } from "../src/service.js";
import { MAIA_MODELS } from "@coding-hub/engines";

test("PlatformService.mergedModels advertises the MAIA picker models under maia/ when a session exists", async () => {
  const service = {
    adapters: {
      magpie: { models: async () => [] },
      agent2api: { models: async () => [] },
    },
    maiaSessions: { list: () => [{ id: "maia-1" }] },
    config: { dataDir: "F:/tmp", gush: undefined },
    doubaoCliClient: null,
    gushHost: null,
    vibeClient: null,
    hordeImages: { models: () => [] },
    hexideImages: { models: () => [] },
    voiceModels: () => [],
    // mergedModels 会读账号模型发布登记（kv）；没有 kvGet 的假 store 按「无发布」处理。
    store: {},
  } as unknown as PlatformService;
  const models = await PlatformService.prototype.mergedModels.call(service);
  const maia = models.filter((model) => model.id.startsWith("maia/"));
  assert.equal(maia.length, MAIA_MODELS.length);
  assert.ok(maia.some((model) => model.id === "maia/gpt-6.2-sol"));
  assert.ok(maia.every((model) => model.kind === "chat"));
});

test("PlatformService.mergedModels hides maia/* when no MAIA session is registered", async () => {
  const service = {
    adapters: {
      magpie: { models: async () => [] },
      agent2api: { models: async () => [] },
    },
    maiaSessions: { list: () => [] },
    config: { dataDir: "F:/tmp", gush: undefined },
    doubaoCliClient: null,
    gushHost: null,
    vibeClient: null,
    hordeImages: { models: () => [] },
    hexideImages: { models: () => [] },
    voiceModels: () => [],
    store: {},
  } as unknown as PlatformService;
  const models = await PlatformService.prototype.mergedModels.call(service);
  assert.equal(models.filter((model) => model.id.startsWith("maia/")).length, 0);
});
