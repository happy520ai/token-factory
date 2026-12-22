import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { EngineModel } from "@coding-hub/engines";
import {
  ZCODE_POOL_LEDGER_KEY,
  ZcodePoolError,
  buildZcodePoolsSnapshot,
  mapPoolModels,
  refreshPoolModels,
  registerZcodePoolRoutes,
  type ZcodePoolService,
} from "../src/zcode-pools.js";

const MODEL_RULE_TEMPLATE = {
  enabled: true,
  properties: {
    inputFormat: { supportsText: true, supportsImage: false },
    supportsToolCall: true,
    supportsJsonSchemaOutput: true,
    supportsMidConversationSystem: false,
  },
  optionSpecs: {},
};

function todayLogPath(dir: string): string {
  const date = new Date().toLocaleDateString("sv-SE");
  return join(dir, "logs", `${date}.log`);
}

function seedConfig(overrides: {
  personalIds?: string[];
  orderIds?: string[];
  modelRules?: Array<Record<string, unknown>>;
} = {}): Record<string, unknown> {
  const personalIds = overrides.personalIds ?? [
    "pool/b-m1",
    "pool/a-m1",
    "magpie/xingchi/gpt-x",
    "smart-route",
  ];
  const orderIds = overrides.orderIds ?? [...personalIds];
  const modelRules = overrides.modelRules ?? [
    { modelId: "pool/a-m1", providerId: "coding-hub", config: structuredClone(MODEL_RULE_TEMPLATE) },
    { modelId: "pool/b-m1", providerId: "coding-hub", config: structuredClone(MODEL_RULE_TEMPLATE) },
    { modelId: "magpie/xingchi/gpt-x", providerId: "coding-hub", config: { enabled: true } },
    { modelId: "pool/a-old", providerId: "coding-hub", config: structuredClone(MODEL_RULE_TEMPLATE) },
    { modelId: "other-model", providerId: "other", config: { enabled: true } },
  ];
  return {
    schemaVersion: 1,
    config: {
      providerOrder: ["other", "coding-hub"],
      providerConfigRules: {
        providerRules: [
          {
            providerId: "other",
            providerName: "Other Provider",
            config: {
              access: { type: "api-key", apiKey: "sk-other-secret" },
              personalModelIds: ["other-model"],
              modelOrder: ["other-model"],
            },
          },
          {
            providerId: "coding-hub",
            providerName: "Coding Hub 网关",
            config: {
              access: { type: "api-key", apiKey: "cp_hub_secret" },
              api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:8480/gw/v1" },
              personalModelIds: personalIds,
              modelOrder: orderIds,
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: modelRules,
      },
      untouched: { keep: ["me"] },
    },
  };
}

interface FakeState {
  models: EngineModel[];
  customProviders: Array<Record<string, unknown>>;
  providerOptions: Array<{ id: string; label: string }>;
  magpieAccounts: Array<{ engineId: string; name: string }>;
  fetchedModels: string[];
  nativeRefreshStatus?: "refreshed" | "failed" | "skipped";
  magpieRefresh?: (models: EngineModel[]) => void;
  nativeRefresh?: (models: EngineModel[]) => void;
  kv: Map<string, string>;
  calls: string[];
  refreshEngineCatalogCalls: number;
}

function createFakeService(initial: Partial<FakeState> = {}): { service: ZcodePoolService; state: FakeState } {
  const state: FakeState = {
    models: [
      { id: "pool/a-m1", name: "A M1", ownedBy: "custom-a", kind: "chat", reasoningLevels: ["low", "high"] },
      { id: "pool/a-m2", name: "A M2", ownedBy: "custom-a", kind: "chat", inputModalities: ["text", "image"] },
      { id: "pool/b-m1", name: "B M1", ownedBy: "custom-b", kind: "chat" },
      { id: "magpie/xingchi/gpt-x", name: "GPT-X", ownedBy: "xingchi", kind: "chat" },
      { id: "smart-route", name: "Smart Route (fast)", ownedBy: "coding-hub", kind: "chat" },
    ],
    customProviders: [
      {
        id: "custom-a",
        name: "号池 A",
        models: [
          { id: "a-m1", enabled: true, reasoning: "max" },
          { id: "a-m2", enabled: true, reasoning: "" },
        ],
        mappings: [
          { alias: "a-m1", target: "a-m1", enabled: true, reasoning: "" },
          { alias: "a-m2", target: "a-m2", enabled: true, reasoning: "" },
        ],
      },
      { id: "custom-b", name: "号池 B", models: [], mappings: [] },
    ],
    providerOptions: [{ id: "native-x", label: "原生 X" }],
    magpieAccounts: [{ engineId: "xingchi", name: "星驰 API" }],
    fetchedModels: [],
    kv: new Map<string, string>(),
    calls: [],
    refreshEngineCatalogCalls: 0,
    ...initial,
  };

  const updateModelsFromProviders = () => {
    const next: EngineModel[] = state.models.filter((model) => !model.id.startsWith("pool/a-"));
    const custom = state.customProviders.find((item) => item.id === "custom-a");
    if (custom && Array.isArray(custom.mappings) && custom.mappings.length) {
      for (const mapping of custom.mappings as Array<Record<string, unknown>>) {
        const alias = String(mapping.alias ?? "");
        if (alias) next.unshift({ id: `pool/${alias}`, name: alias, ownedBy: "custom-a", kind: "chat" });
      }
    }
    state.models = next;
  };

  const service: ZcodePoolService = {
    adapters: {
      agent2api: {
        customProviders: async () => state.customProviders.map((provider) => ({
          ...provider,
          models: Array.isArray(provider.models) ? [...provider.models] : provider.models,
          mappings: Array.isArray(provider.mappings) ? [...provider.mappings] : provider.mappings,
        })),
        providerOptions: async () => state.providerOptions,
        fetchCustomModels: async (providerId) => {
          state.calls.push(`fetchCustomModels:${providerId}`);
          return { models: [...state.fetchedModels] };
        },
        setCustomModels: async (providerId, models, mappings = []) => {
          state.calls.push(`setCustomModels:${providerId}:${models.map((item) => String(item.id)).join(",")}`);
          const provider = state.customProviders.find((item) => item.id === providerId);
          if (provider) {
            provider.models = models;
            provider.mappings = mappings;
          }
          updateModelsFromProviders();
          return { ok: true };
        },
        refreshModels: async (options = {}) => {
          state.calls.push(`refreshModels:${(options.providers ?? []).join(",")}`);
          const providerId = options.providers?.[0] ?? "";
          const status = state.nativeRefreshStatus ?? "refreshed";
          if (status === "refreshed") {
            state.models = state.models.filter((model) => !(model.ownedBy === providerId && model.id === "pool/native-x-old"));
            if (!state.models.some((model) => model.id === "pool/native-x-new")) {
              state.models.push({ id: "pool/native-x-new", name: "new", ownedBy: providerId, kind: "chat" });
            }
            state.nativeRefresh?.(state.models);
          }
          return {
            results: [{ provider: providerId, providerLabel: state.providerOptions.find((item) => item.id === providerId)?.label ?? providerId, status, message: status === "failed" ? "上游拒绝" : "" }],
          };
        },
      },
      magpie: {
        accounts: async () => state.magpieAccounts,
        refreshProviderModels: async (providerId) => {
          state.calls.push(`refreshProviderModels:${providerId}`);
          state.magpieRefresh?.(state.models);
          return { count: state.models.filter((model) => model.ownedBy === providerId).length };
        },
      },
    },
    mergedModels: async () => state.models.map((model) => ({ ...model })),
    refreshEngineCatalog: () => {
      state.refreshEngineCatalogCalls += 1;
    },
    store: {
      kvGetJson: <T,>(key: string, fallback: T): T => {
        const raw = state.kv.get(key);
        return raw ? JSON.parse(raw) as T : fallback;
      },
      kvSetJson: (key: string, value: unknown) => {
        state.kv.set(key, JSON.stringify(value));
      },
    },
  };
  return { service, state };
}

function fixture(t: test.TestContext, config: Record<string, unknown> = seedConfig()): { dir: string; configPath: string; original: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "zcode-pools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "provider_config.json");
  const original = Buffer.from(`${JSON.stringify(config, null, 2)}\n`, "utf8");
  writeFileSync(configPath, original);
  mkdirSync(join(dir, "logs"), { recursive: true });
  writeFileSync(todayLogPath(dir), "startup ok\n");
  return { dir, configPath, original };
}

test("snapshot: groups models by pool, exposes mapped flags and provider names", async (t) => {
  const { configPath } = fixture(t);
  const { service } = createFakeService();
  const snapshot = await buildZcodePoolsSnapshot(service, { providerConfigPath: configPath });
  assert.equal(snapshot.configPath, configPath);
  assert.deepEqual(snapshot.codingHubModels, [
    "pool/b-m1",
    "pool/a-m1",
    "magpie/xingchi/gpt-x",
    "smart-route",
  ]);
  assert.equal(snapshot.selectedCount, 4);
  assert.equal(snapshot.providerRuleCount, 2);
  assert.equal(snapshot.modelRuleCount, 5);

  const poolA = snapshot.pools.find((pool) => pool.id === "agent2api:custom-a");
  assert.ok(poolA);
  assert.equal(poolA!.name, "号池 A");
  assert.equal(poolA!.modelCount, 2);
  assert.equal(poolA!.mappedCount, 1);
  assert.equal(poolA!.canRefresh, true);
  assert.equal(poolA!.models.find((model) => model.id === "pool/a-m1")?.mapped, true);
  assert.equal(poolA!.models.find((model) => model.id === "pool/a-m2")?.mapped, false);

  const poolB = snapshot.pools.find((pool) => pool.id === "agent2api:custom-b");
  assert.equal(poolB?.name, "号池 B");
  const magpiePool = snapshot.pools.find((pool) => pool.id === "magpie:xingchi");
  assert.equal(magpiePool?.name, "星驰 API");
  assert.equal(magpiePool?.models[0]?.id, "magpie/xingchi/gpt-x");
  const builtinPool = snapshot.pools.find((pool) => pool.id === "builtin:coding-hub");
  assert.equal(builtinPool?.name, "智能路由");
  assert.equal(builtinPool?.canRefresh, false);
});

test("map: only edits target pool contribution, preserves other pools, creates metadata, backs up atomically", async (t) => {
  const { dir, configPath, original } = fixture(t);
  const before = JSON.parse(original.toString("utf8")) as Record<string, any>;
  const { service, state } = createFakeService();
  const result = await mapPoolModels(
    service,
    { poolId: "agent2api:custom-a", models: ["pool/a-m2"] },
    { providerConfigPath: configPath, waitMs: 0 },
  );
  assert.equal(result.ok, true);
  assert.equal(result.poolName, "号池 A");
  assert.deepEqual(result.added, ["pool/a-m2"]);
  assert.deepEqual(result.removed, ["pool/a-m1"]);
  assert.equal(result.selectedCount, 1);
  assert.equal(result.total, 4);
  assert.equal(result.logCheck.before, 0);
  assert.equal(result.logCheck.after, 0);

  const after = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
  const hubRule = after.config.providerConfigRules.providerRules.find((rule: any) => rule.providerId === "coding-hub");
  assert.deepEqual(hubRule.config.personalModelIds, ["pool/b-m1", "magpie/xingchi/gpt-x", "smart-route", "pool/a-m2"]);
  assert.deepEqual(hubRule.config.modelOrder, hubRule.config.personalModelIds);
  assert.equal(after.schemaVersion, 1);
  assert.deepEqual(after.config.untouched, { keep: ["me"] });
  // other provider and its secret are untouched
  assert.deepEqual(
    after.config.providerConfigRules.providerRules.find((rule: any) => rule.providerId === "other"),
    before.config.providerConfigRules.providerRules.find((rule: any) => rule.providerId === "other"),
  );
  // no provider/model rules removed; selected metadata enabled, deselected disabled
  const rules = after.config.modelConfigRules.providerModelRules as Array<Record<string, any>>;
  assert.ok(rules.length >= before.config.modelConfigRules.providerModelRules.length);
  assert.equal(rules.find((rule) => rule.modelId === "pool/a-m1" && rule.providerId === "coding-hub")?.config.enabled, false);
  assert.equal(rules.find((rule) => rule.modelId === "pool/a-m2" && rule.providerId === "coding-hub")?.config.enabled, true);
  const newRule = rules.find((rule) => rule.modelId === "pool/a-m2" && rule.providerId === "coding-hub");
  assert.ok(newRule);
  assert.equal(newRule!.config.properties.inputFormat.supportsImage, true);
  assert.equal(newRule!.config.properties.supportsToolCall, true);
  assert.deepEqual(newRule!.config.optionSpecs, {});
  for (const id of ["pool/b-m1", "magpie/xingchi/gpt-x"]) {
    assert.equal(rules.find((rule) => rule.modelId === id && rule.providerId === "coding-hub")?.config.enabled, true);
  }

  // backup file exists with exact original bytes and follows the mandated name pattern
  const backups = readdirSync(dir).filter((name) => name.startsWith("provider_config.json.bak-zcode-pool-map-"));
  assert.equal(backups.length, 1);
  assert.match(backups[0]!, /^provider_config\.json\.bak-zcode-pool-map-\d{8}-\d{6}(?:-\d+)?$/);
  assert.deepEqual(readFileSync(join(dir, backups[0]!)), original);
  assert.equal(existsSync(result.backup), true);
  assert.equal(result.backup, join(dir, backups[0]!));
  // no leftover temp files
  assert.equal(readdirSync(dir).filter((name) => name.includes(".tmp-")).length, 0);

  const ledger = JSON.parse(state.kv.get(ZCODE_POOL_LEDGER_KEY) ?? "{}");
  assert.deepEqual(ledger.pools["agent2api:custom-a"], { name: "号池 A", models: ["pool/a-m2"] });
});

test("map: rejects a model that does not belong to the pool without touching the file", async (t) => {
  const { configPath, original } = fixture(t);
  const { service } = createFakeService();
  await assert.rejects(
    () => mapPoolModels(
      service,
      { poolId: "agent2api:custom-a", models: ["pool/b-m1"] },
      { providerConfigPath: configPath, waitMs: 0 },
    ),
    (error: unknown) => error instanceof ZcodePoolError && error.status === 400,
  );
  assert.deepEqual(readFileSync(configPath), original);
});

test("map: supports choosing zero models for a pool (removes only its contribution)", async (t) => {
  const { configPath } = fixture(t);
  const { service } = createFakeService();
  const result = await mapPoolModels(
    service,
    { poolId: "agent2api:custom-a", models: [] },
    { providerConfigPath: configPath, waitMs: 0 },
  );
  assert.deepEqual(result.removed, ["pool/a-m1"]);
  const after = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
  const hubRule = after.config.providerConfigRules.providerRules.find((rule: any) => rule.providerId === "coding-hub");
  assert.deepEqual(hubRule.config.personalModelIds, ["pool/b-m1", "magpie/xingchi/gpt-x", "smart-route"]);
  assert.deepEqual(hubRule.config.modelOrder, hubRule.config.personalModelIds);
});

test("map: normalizes personalModelIds/modelOrder order mismatch in the resulting list", async (t) => {
  const config = seedConfig({
    personalIds: ["pool/b-m1", "pool/a-m1", "smart-route"],
    orderIds: ["smart-route", "pool/a-m1", "pool/b-m1"],
  });
  const { configPath } = fixture(t, config);
  const { service } = createFakeService();
  await mapPoolModels(
    service,
    { poolId: "agent2api:custom-a", models: ["pool/a-m1", "pool/a-m2"] },
    { providerConfigPath: configPath, waitMs: 0 },
  );
  const after = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
  const hubRule = after.config.providerConfigRules.providerRules.find((rule: any) => rule.providerId === "coding-hub");
  assert.deepEqual(hubRule.config.modelOrder, hubRule.config.personalModelIds);
  assert.deepEqual(new Set(hubRule.config.personalModelIds), new Set(["smart-route", "pool/a-m1", "pool/b-m1", "pool/a-m2"]));
});

test("map: restores original config and reports error when ZCode log shows a new load failure", async (t) => {
  const { configPath, original } = fixture(t);
  const { service } = createFakeService();
  let logCalls = 0;
  await assert.rejects(
    () => mapPoolModels(
      service,
      { poolId: "agent2api:custom-a", models: ["pool/a-m2"] },
      {
        providerConfigPath: configPath,
        waitMs: 0,
        readLoadFailures: () => {
          logCalls += 1;
          return { log: "fake.log", available: true, count: logCalls <= 1 ? 0 : 1 };
        },
      },
    ),
    (error: unknown) => error instanceof ZcodePoolError && error.status === 502 && /已从备份恢复/.test(error.message),
  );
  assert.deepEqual(readFileSync(configPath), original);
});

test("snapshot/map: refuses empty or all-zero config instead of overwriting it", async (t) => {
  const { configPath } = fixture(t);
  writeFileSync(configPath, Buffer.alloc(128, 0));
  const { service } = createFakeService();
  await assert.rejects(
    () => buildZcodePoolsSnapshot(service, { providerConfigPath: configPath }),
    (error: unknown) => error instanceof ZcodePoolError && error.status === 503 && /全 0/.test(error.message),
  );
  assert.deepEqual(readFileSync(configPath), Buffer.alloc(128, 0));
});

test("refresh: custom Agent2API provider fetches upstream, preserves capabilities and mapping conventions", async (t) => {
  const { configPath } = fixture(t);
  const { service, state } = createFakeService({
    fetchedModels: ["gpt-6.1-sol", "gpt-6.3-astra"],
    customProviders: [
      {
        id: "custom-a",
        name: "apifuli",
        models: [
          { id: "gpt-6.1-sol", enabled: true, reasoning: "max" },
          { id: "gpt-6.2-sol", enabled: true, reasoning: "" },
        ],
        mappings: [
          { alias: "apifuli-gpt-6.1-sol", target: "gpt-6.1-sol", enabled: true, reasoning: "" },
          { alias: "apifuli-gpt-6.2-sol", target: "gpt-6.2-sol", enabled: true, reasoning: "" },
        ],
      },
    ],
    models: [
      { id: "pool/apifuli-gpt-6.1-sol", name: "gpt-6.1-sol", ownedBy: "custom-a", kind: "chat" },
      { id: "pool/apifuli-gpt-6.2-sol", name: "gpt-6.2-sol", ownedBy: "custom-a", kind: "chat" },
    ],
  });
  const result = await refreshPoolModels(service, { poolId: "agent2api:custom-a" }, { providerConfigPath: configPath });
  assert.equal(result.engine, "agent2api");
  assert.equal(result.provider, "custom-a");
  assert.equal(result.poolName, "apifuli");
  assert.equal(state.calls.some((call) => call === "fetchCustomModels:custom-a"), true);
  const saved = state.customProviders.find((item) => item.id === "custom-a")!;
  assert.deepEqual(saved.models, [
    { id: "gpt-6.1-sol", enabled: true, reasoning: "max" },
    { id: "gpt-6.3-astra", enabled: true, reasoning: "" },
  ]);
  assert.deepEqual(saved.mappings, [
    { alias: "apifuli-gpt-6.1-sol", target: "gpt-6.1-sol", enabled: true, reasoning: "" },
    { alias: "apifuli-gpt-6.3-astra", target: "gpt-6.3-astra", enabled: true, reasoning: "" },
  ]);
  assert.equal(state.refreshEngineCatalogCalls >= 1, true);
});

test("refresh: custom provider empty upstream list fails without overwriting models", async (t) => {
  const { configPath } = fixture(t);
  const { service, state } = createFakeService({
    fetchedModels: [],
    customProviders: [
      {
        id: "custom-a",
        name: "apifuli",
        models: [{ id: "gpt-6.1-sol", enabled: true }],
        mappings: [{ alias: "apifuli-gpt-6.1-sol", target: "gpt-6.1-sol", enabled: true }],
      },
    ],
    models: [{ id: "pool/apifuli-gpt-6.1-sol", ownedBy: "custom-a", kind: "chat" }],
  });
  await assert.rejects(
    () => refreshPoolModels(service, { poolId: "agent2api:custom-a" }, { providerConfigPath: configPath }),
    (error: unknown) => error instanceof ZcodePoolError && error.status === 502 && /0 个模型/.test(error.message),
  );
  assert.equal(state.calls.some((call) => call.startsWith("setCustomModels:")), false);
});

test("refresh: Agent2API native provider scopes refresh to that provider and reports catalog delta", async (t) => {
  const { configPath } = fixture(t);
  const { service, state } = createFakeService({
    models: [
      { id: "pool/native-x-old", ownedBy: "native-x", kind: "chat" },
      { id: "pool/other-m1", ownedBy: "other", kind: "chat" },
    ],
  });
  const result = await refreshPoolModels(service, { poolId: "agent2api:native-x" }, { providerConfigPath: configPath });
  assert.equal(result.engine, "agent2api");
  assert.equal(result.poolName, "原生 X");
  assert.deepEqual(state.calls.filter((call) => call.startsWith("refreshModels:")), ["refreshModels:native-x"]);
  assert.deepEqual(result.added, ["pool/native-x-new"]);
  assert.deepEqual(result.removed, ["pool/native-x-old"]);
  assert.equal(result.count, 1);
  assert.equal(state.models.some((model) => model.id === "pool/other-m1"), true);
});

test("refresh: native provider failure surfaces upstream reason", async (t) => {
  const { configPath } = fixture(t);
  const { service } = createFakeService({
    nativeRefreshStatus: "failed",
    models: [{ id: "pool/native-x-old", ownedBy: "native-x", kind: "chat" }],
  });
  await assert.rejects(
    () => refreshPoolModels(service, { poolId: "agent2api:native-x" }, { providerConfigPath: configPath }),
    (error: unknown) => error instanceof ZcodePoolError && error.status === 502 && /上游拒绝/.test(error.message),
  );
});

test("refresh: Magpie provider calls single-pool refresh and reports delta", async (t) => {
  const { configPath } = fixture(t);
  const { service, state } = createFakeService({
    models: [{ id: "magpie/xingchi/gpt-x", ownedBy: "xingchi", kind: "chat" }],
    magpieRefresh: (models) => {
      models.splice(0, models.length, {
        id: "magpie/xingchi/gpt-y",
        ownedBy: "xingchi",
        kind: "chat",
      });
    },
  });
  const result = await refreshPoolModels(service, { poolId: "magpie:xingchi" }, { providerConfigPath: configPath });
  assert.equal(result.engine, "magpie");
  assert.equal(result.poolName, "星驰 API");
  assert.deepEqual(state.calls.filter((call) => call.startsWith("refreshProviderModels:")), ["refreshProviderModels:xingchi"]);
  assert.deepEqual(result.added, ["magpie/xingchi/gpt-y"]);
  assert.deepEqual(result.removed, ["magpie/xingchi/gpt-x"]);
});

test("routes: GET snapshot, POST refresh and POST map work through HTTP", async (t) => {
  const { configPath } = fixture(t);
  const { service, state } = createFakeService();
  const app = Fastify({ logger: false });
  registerZcodePoolRoutes(app, service, { providerConfigPath: configPath, waitMs: 0 });
  t.after(() => app.close());

  const snapshotResponse = await app.inject({ method: "GET", url: "/api/zcode-pools" });
  assert.equal(snapshotResponse.statusCode, 200);
  const snapshot = snapshotResponse.json();
  assert.equal(snapshot.pools.some((pool: any) => pool.id === "agent2api:custom-a"), true);

  const mapResponse = await app.inject({
    method: "POST",
    url: "/api/zcode-pools/map",
    payload: { poolId: "agent2api:custom-a", models: ["pool/a-m2"] },
  });
  assert.equal(mapResponse.statusCode, 200);
  assert.equal(mapResponse.json().ok, true);

  state.fetchedModels = ["gpt-6.1-sol"];
  const refreshResponse = await app.inject({
    method: "POST",
    url: "/api/zcode-pools/refresh",
    payload: { poolId: "agent2api:custom-a" },
  });
  assert.equal(refreshResponse.statusCode, 200);
  assert.equal(refreshResponse.json().ok, true);

  const badResponse = await app.inject({
    method: "POST",
    url: "/api/zcode-pools/map",
    payload: { poolId: "agent2api:custom-a", models: ["pool/not-mine"] },
  });
  assert.equal(badResponse.statusCode, 400);
  assert.match(badResponse.json().error, /不属于号池/);
});
