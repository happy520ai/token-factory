import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import {
  Agent2ApiError,
  type Agent2ApiRoutingCatalogEntry,
  type Agent2ApiRoutingGroup,
  type Agent2ApiRoutingGroupsSnapshot,
  type EngineAccountSummary,
  type EngineModel,
} from "@coding-hub/engines";
import type { MeshSnapshot } from "../src/mesh.js";
import {
  ACCOUNT_MODELS_STATE_KEY,
  ACCOUNT_MODELS_SETTINGS_KEY,
  accountModelAlias,
  accountModelAccessError,
  isAccountModelInternalId,
  mappedAccountModels,
  mappingAlias,
  mappingGatewayModel,
  mappingStatus,
  publicModelIndex,
  publishedAccountModels,
  readAccountModelState,
  reconcileMappingGroups,
  registerAccountModelRoutes,
  resolveAccountModel,
  type AccountModelService,
  type Publication,
} from "../src/account-models.js";
import { groupIdFor } from "../src/workboard-models.js";
import type { WorkboardRouteRecord } from "../src/workboard-models.js";

// ── 假实现 ──────────────────────────────────────────────────────────────────

interface FakeOptions {
  accounts?: Array<Record<string, unknown>>;
  catalog?: Agent2ApiRoutingCatalogEntry[];
  groups?: Array<{ group: Agent2ApiRoutingGroup; revision: string }>;
  poolModels?: EngineModel[];
  magpieProviders?: EngineAccountSummary[];
  magpieModels?: EngineModel[];
  meshModels?: Record<string, string[]>;
  routes?: WorkboardRouteRecord[];
  /** testModel 的返回（undefined = 抛错）。 */
  testResult?: Record<string, unknown>;
  /** 探活应答里的 account_id 回显请求的账号（多账号场景）。 */
  echoAccount?: boolean;
  testError?: Error;
  /** 前几次非 fresh 读取返回过期的 revision（模拟缓存落后于引擎）。 */
  staleRevisions?: number;
  /** 第一次写入时，别的编辑者抢走同名（写入得 409）。 */
  rivalOnSave?: Agent2ApiRoutingGroup;
  /** 每次写入都 409（一直有人在改）。 */
  alwaysConflict?: boolean;
  /** 引擎转发队列（`ordered` 可用 / `blocked` 被拦及原因）；缺省 acc-1 可用。 */
  queue?: {
    blocked?: Array<{ id: string; state?: string; reason?: string }>;
    ordered?: Array<{ id: string; state?: string }>;
  };
  /** 队列响应里的 model 字段；设成别的模型 = 引擎对这个名字回的是别的模型的队列。 */
  queueModel?: string;
  /** 队列读取抛错（此时预检放行，交给真实转发去证明）。 */
  queueError?: Error;
  /** forwardCheck 的返回（undefined = 通过）。 */
  forwardCheck?: { ok: boolean; status: number | null; message: string };
  forwardCheckError?: Error;
}

const bump = (revision: string): string => `rev-${Number(/\d+$/.exec(revision)?.[0] ?? 0) + 1}`;

function fakeService(options: FakeOptions = {}) {
  const kv = new Map<string, string>();
  const calls: string[] = [];
  let revision = "rev-0";
  const groups: Array<{ group: Agent2ApiRoutingGroup; revision: string }> = [...(options.groups ?? [])];
  const routes: WorkboardRouteRecord[] = [...(options.routes ?? [])];
  const routeIds = new Map<string, string>();
  let routeSeq = 0;
  let staleReads = options.staleRevisions ?? 0;
  let rivalInjected = false;

  const store = {
    listRoutes: () => routes.map((row) => ({ ...row, id: routeIds.get(row.pattern) })),
    upsertRoute: (input: WorkboardRouteRecord) => {
      calls.push(`route:${input.pattern}`);
      const id = routeIds.get(input.pattern) ?? `r-${routeSeq++}`;
      routeIds.set(input.pattern, id);
      routes.push({ ...input });
      return { ...input, id };
    },
    deleteRoute: (id: string) => {
      calls.push(`deleteRoute:${id}`);
      const pattern = [...routeIds.entries()].find(([, value]) => value === id)?.[0];
      if (pattern) {
        const index = routes.findIndex((row) => row.pattern === pattern);
        if (index >= 0) routes.splice(index, 1);
        routeIds.delete(pattern);
      }
    },
    kvGet: (key: string) => kv.get(key) ?? null,
    kvSet: (key: string, value: string) => {
      kv.set(key, value);
    },
  };

  const service: AccountModelService = {
    adapters: {
      agent2api: {
        accountRecords: async () => options.accounts ?? [],
        models: async () => options.poolModels ?? [],
        modelMappings: async () => [],
        routingGroups: async (read?: { fresh?: boolean }): Promise<Agent2ApiRoutingGroupsSnapshot> => {
          calls.push(read?.fresh ? "routingGroups:fresh" : "routingGroups");
          const stale = !read?.fresh && staleReads > 0;
          if (stale) staleReads -= 1;
          return {
            groups: groups.map((row) => ({ group: row.group, revision: stale ? "rev-stale" : row.revision })),
            newRevision: stale ? "rev-stale" : revision,
            catalog: options.catalog ?? [],
          };
        },
        saveRoutingGroup: async (id, group, expected) => {
          calls.push(`save:${id}:${group ? group.model : "delete"}:${expected}`);
          if (options.alwaysConflict) {
            throw new Agent2ApiError("路由配置已在其他位置修改，请刷新后重试", 409);
          }
          // Another editor takes the name between this writer's read and its write.
          if (options.rivalOnSave && !rivalInjected) {
            rivalInjected = true;
            groups.push({ group: options.rivalOnSave, revision: "rev-rival" });
            revision = bump(revision);
            throw new Agent2ApiError("路由配置已被其他位置修改", 409);
          }
          // 引擎实测的乐观锁（2026-12-05）：新建带工作区 revision；改/删已有组必须带
          // 该组自己的 revision，带工作区 revision 去改已有组会 409。
          const index = groups.findIndex((row) => row.group.id === id);
          const wanted = index >= 0 ? groups[index].revision : revision;
          if (expected !== wanted) {
            throw new Agent2ApiError("路由配置已在其他位置修改，请刷新后重试", 409);
          }
          revision = bump(revision);
          if (group) {
            const row = { group, revision };
            if (index >= 0) groups.splice(index, 1, row);
            else groups.push(row);
          } else if (index >= 0) {
            groups.splice(index, 1);
          }
          return {
            groups: groups.map((row) => ({ group: row.group, revision: row.revision })),
            newRevision: revision,
            catalog: options.catalog ?? [],
          };
        },
        testModel: async (input: { provider: string; model: string; accountId?: string }) => {
          calls.push("testModel");
          calls.push(`testModel:${input.provider}|${input.model}|${input.accountId ?? ""}`);
          if (options.testError) throw options.testError;
          if (!options.testResult) throw new Error("探活未配置");
          return options.echoAccount ? { ...options.testResult, account_id: input.accountId } : options.testResult;
        },
        routingQueue: async (model: string) => {
          calls.push(`routingQueue:${model}`);
          if (options.queueError) throw options.queueError;
          return {
            ...(options.queueModel ? { model: options.queueModel } : {}),
            strategy: "order",
            sticky: "off",
            blocked: [...(options.queue?.blocked ?? [])],
            ordered: [...(options.queue?.ordered ?? [{ id: "acc-1", state: "usable" }])],
          };
        },
        forwardCheck: async (model: string) => {
          calls.push(`forwardCheck:${model}`);
          if (options.forwardCheckError) throw options.forwardCheckError;
          return options.forwardCheck ?? { ok: true, status: 200, message: "真实转发验证通过", preview: "可用" };
        },
      },
      magpie: {
        accounts: async () => options.magpieProviders ?? [],
        models: async () => options.magpieModels ?? [],
        // 安全回环：端口 1 保证 connection refused，绝不触达真实 Magpie 3430。
        gatewayBase: "http://127.0.0.1:1",
      },
    },
    mesh: {
      snapshot: async (): Promise<MeshSnapshot> => {
        const models = Object.entries(options.meshModels ?? {}).map(([model, accounts]) => ({
          model,
          available: accounts.length,
          blocked: 0,
          accounts: accounts.map((accountId) => ({
            accountId,
            name: accountId,
            provider: "workbuddy",
            state: "ready",
            blocked: false,
            remaining: null,
            expiry: null,
          })),
        }));
        return {
          generatedAt: Date.now(),
          options: { usageDays: 30, expiryWarnDays: 7, idleDays: 14, maxModels: 100 },
          summary: { accounts: 0, enabled: 0, disabled: 0, expiring: 0, idle: 0, empty: 0, degraded: 0, models: models.length, actions: 0 },
          accounts: [],
          models,
          actions: [],
          notes: [],
        };
      },
    },
    store,
    refreshEngineCatalog: () => {},
    mergedModels: async () => [
      ...(options.poolModels ?? []).map((model) => ({ ...model, id: `pool/${model.id}` })),
      ...(options.magpieModels ?? []).map((model) => ({ ...model, id: `magpie/${model.id}` })),
    ],
    engineKeys: { magpieWebKey: "web-key-for-tests" },
  };

  return { service, calls, groups, routes, kv, setStaleReads: (count: number) => { staleReads = count; } };
}

function buildApp(service: AccountModelService) {
  const app = Fastify({ logger: false });
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, input, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = input as Buffer;
    done(null, input);
  });
  registerAccountModelRoutes(app, service);
  return app;
}

const baseOptions: FakeOptions = {
  accounts: [{ id: "acc-1", provider: "workbuddy", nickname: "一号", enabled: true }],
  catalog: [{ provider: "workbuddy", model: "glm-5", name: "GLM-5" }],
  poolModels: [{ id: "glm-5", name: "GLM-5", kind: "chat" }],
  magpieProviders: [{ engineId: "zcode", provider: "magpie", name: "ZCode 池", enabled: true, payload: {} }],
  magpieModels: [{ id: "zcode/GLM-5.3", ownedBy: "zcode", name: "GLM-5.3", kind: "chat" }],
  testResult: { success: true, account_id: "acc-1", status: 200, data: { content: "可用" } },
};

/** 勾选/取消一个账号；断言 HTTP 200 后返回响应体（失败也是 200 + error）。 */
async function tick(
  app: ReturnType<typeof buildApp>,
  accountId: string,
  model: string,
  enabled = true,
  engine: "agent2api" | "magpie" = "agent2api",
) {
  const response = await app.inject({
    method: "PUT",
    url: "/api/account-models/publication",
    payload: { engine, accountId, model, enabled },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as {
    ok: boolean;
    error?: string;
    publication?: Publication;
    probe?: { ok: boolean; message: string; ms: number; status: number | null };
  };
}

const saves = (fake: ReturnType<typeof fakeService>): string[] =>
  fake.calls.filter((call) => call.startsWith("save:"));

// ── GET ─────────────────────────────────────────────────────────────────────

test("GET /api/account-models 返回目录 + registry + managedOnly + notes", async (t) => {
  const { service } = fakeService(baseOptions);
  const app = buildApp(service);
  t.after(() => app.close());

  const response = await app.inject({ url: "/api/account-models" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(typeof body.catalog.generatedAt, "number");
  assert.ok(Array.isArray(body.catalog.accounts));
  assert.ok(Array.isArray(body.publications));
  assert.equal(body.managedOnly, false);
  assert.ok(Array.isArray(body.notes));
  assert.ok(body.catalog.accounts.some((item: { id: string }) => item.id === "acc-1"));
});

test("GET: 模型清单用引擎对外 id，带前缀的自定义提供商同时给出提供商自己的 id", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    accounts: [{ id: "acc-t", provider: "custom-xiaotu", nickname: "小图", enabled: true }],
    catalog: [
      { provider: "custom-xiaotu", model: "gpt-6.1-terra", name: "GPT 6.1 Terra" },
      { provider: "custom-xiaotu", model: "not-exposed", name: "没对外列出" },
    ],
    poolModels: [{ id: "xiaotu-gpt-6.1-terra", ownedBy: "custom-xiaotu", name: "GPT 6.1 Terra", kind: "chat" }],
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({ url: "/api/account-models" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  const account = body.catalog.accounts.find((item: { id: string }) => item.id === "acc-t");
  assert.deepEqual(
    account.models,
    [{ id: "xiaotu-gpt-6.1-terra", name: "GPT 6.1 Terra", available: true, ownModel: "gpt-6.1-terra" }],
    "清单按对外 id 给出；没对外列出名字的模型上不了网关，不列",
  );
  assert.match(body.notes.join("\n"), /1 个模型引擎没有对外列出名字/);
});

// ── POST /test ──────────────────────────────────────────────────────────────

test("test: 定向探活成功走真实 testModel 路径并返回 ProbeResult", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  assert.equal(response.statusCode, 200);
  const probe = response.json();
  assert.equal(probe.ok, true);
  assert.equal(probe.status, 200);
  assert.equal(typeof probe.ms, "number");
  assert.equal(typeof probe.checkedAt, "number");
  assert.equal(probe.preview, "可用");
  assert.ok(fake.calls.includes("testModel"), "必须真的调用 testModel");
});

test("test: 引擎把请求改派到别的账号 → 拒绝（account_id 不匹配）", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    testResult: { success: true, account_id: "acc-other", status: 200, data: { content: "可用" } },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  assert.equal(response.statusCode, 200, "探活失败也是 200 + ProbeResult.ok=false");
  const probe = response.json();
  assert.equal(probe.ok, false);
  assert.match(probe.message, /acc-other/);
  // 失败也记录 Publication（enabled=false + lastProbe）。
  const state = readAccountModelState(fake.service.store);
  assert.equal(state.publications.length, 1);
  assert.equal(state.publications[0].enabled, false);
  assert.equal(state.publications[0].lastProbe.ok, false);
});

test("test: success=true + account_id 精确 + status 无 error、无正文字段 → 成功（schema 本就没有内容字段）", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    testResult: { success: true, account_id: "acc-1", status: 200 },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  const probe = response.json();
  assert.equal(probe.ok, true, "真实 schema 只有 success/account_id/status/error，success 即推理通过");
  assert.equal(probe.status, 200);
});

test("test: 探活成功也不直接发布（enabled 保持 false，不建入口）", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ok, true, "探活本身成功");

  const state = readAccountModelState(fake.service.store);
  assert.equal(state.publications.length, 1);
  assert.equal(state.publications[0].enabled, false, "单点测试成功不等于发布授权");
  assert.equal(fake.groups.length, 0, "test 绝不能建入口/启用路由");
});

test("test: 已 enabled 的发布被 test 更新时保留 enabled（lastProbe 更新不改状态）", async (t) => {
  const fake = fakeService(baseOptions);
  fake.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([
    {
      id: "acct-existing", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
      accountName: "一号", model: "glm-5", alias: "account-existing", gatewayModel: "account-existing",
      scope: "account", enabled: true, verifiedAt: 111, lastProbe: null,
    },
  ]));
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  assert.equal(response.statusCode, 200);

  const state = readAccountModelState(fake.service.store);
  assert.equal(state.publications.length, 1, "不新增重复记录");
  assert.equal(state.publications[0].enabled, true, "已有 enabled 保留");
  assert.equal(state.publications[0].verifiedAt, 111, "verifiedAt 不被 test 覆盖");
  assert.equal(state.publications[0].lastProbe.ok, true, "lastProbe 已更新");
});

test("test: 已 enabled 的发布被失败 test 更新时仍保留 enabled", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    testResult: { success: false, account_id: null, status: 500, error: "boom" },
  });
  fake.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([
    {
      id: "acct-existing", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
      accountName: "一号", model: "glm-5", alias: "account-existing", gatewayModel: "account-existing",
      scope: "account", enabled: true, verifiedAt: 111, lastProbe: null,
    },
  ]));
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  assert.equal(response.statusCode, 200);

  const state = readAccountModelState(fake.service.store);
  assert.equal(state.publications[0].enabled, true, "失败的 test 不能把已有发布禁用");
  assert.equal(state.publications[0].lastProbe.ok, false, "lastProbe 记录失败");
});

test("test: account_id 缺失 → 无法确认承载账号，拒绝", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    testResult: { success: true, status: 200 },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  const probe = response.json();
  assert.equal(probe.ok, false);
  assert.match(probe.message, /account_id|承载账号/);
});

test("test: success=true 但带非空 error → 拒绝", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    testResult: { success: true, account_id: "acc-1", status: 200, error: "upstream said no" },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  const probe = response.json();
  assert.equal(probe.ok, false);
  assert.match(probe.message, /upstream said no/);
});

test("test: success=false（带 error）→ 拒绝并分类", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    testResult: { success: false, account_id: null, status: 401, error: "invalid api key" },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  const probe = response.json();
  assert.equal(probe.ok, false);
  assert.equal(probe.status, 401);
  assert.match(probe.message, /credential/);
});

test("test: 探活抛错（引擎不可达）→ 拒绝", async (t) => {
  const fake = fakeService({ ...baseOptions, testError: new Error("fetch failed") });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "glm-5" },
  });
  const probe = response.json();
  assert.equal(probe.ok, false);
  assert.match(probe.message, /fetch failed/);
});

test("test: 媒体模型被明确拒绝（不是聊天模型）", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    catalog: [{ provider: "workbuddy", model: "flux-1", name: "Flux" }],
    poolModels: [{ id: "flux-1", kind: "image", outputModalities: ["image"] }],
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "flux-1" },
  });
  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /不是聊天模型/);
  assert.equal(fake.calls.filter((call) => call === "testModel").length, 0, "媒体模型不能发探活");
});

test("test: 未知账号 404 / 停用账号 400 / 模型不属于该账号 400", async (t) => {
  const { service } = fakeService(baseOptions);
  const app = buildApp(service);
  t.after(() => app.close());

  const unknown = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-nope", model: "glm-5" },
  });
  assert.equal(unknown.statusCode, 404);

  const disabled = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-2", model: "glm-5" },
  });
  // baseOptions 只有 acc-1；先补一个停用账号。
  service.adapters.agent2api.accountRecords = async () => [
    { id: "acc-1", provider: "workbuddy", nickname: "一号", enabled: true },
    { id: "acc-2", provider: "workbuddy", nickname: "二号", enabled: false },
  ];
  const disabledResp = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-2", model: "glm-5" },
  });
  assert.equal(disabledResp.statusCode, 400);

  const wrongModel = await app.inject({
    method: "POST",
    url: "/api/account-models/test",
    payload: { engine: "agent2api", accountId: "acc-1", model: "gpt-9" },
  });
  assert.equal(wrongModel.statusCode, 400);
});
// ── PUT /publication（勾选 / 取消勾选）────────────────────────────────────────

test("publication: 勾选 = 探活 → 建映射组 → 映射名真实转发 → 登记；网关名保留原模型名", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, true, body.error);
  assert.equal(body.probe?.ok, true);
  assert.match(body.probe?.message ?? "", /真实转发验证通过/);
  assert.match(body.probe?.message ?? "", /现有 1 个账号/);

  const alias = mappingAlias("agent2api", "glm-5");
  const [row] = readAccountModelState(fake.service.store).publications;
  assert.equal(row.scope, "model");
  assert.equal(row.engine, "agent2api");
  assert.equal(row.accountId, "acc-1");
  assert.equal(row.model, "glm-5", "登记的是原模型名");
  assert.equal(row.alias, alias, "Agent2API 里走内部映射名");
  assert.equal(row.gatewayModel, "pool/glm-5", "网关上仍是原模型名");
  assert.equal(row.enabled, true);
  assert.equal(typeof row.verifiedAt, "number");
  assert.equal(row.lastProbe?.ok, true);
  assert.equal(body.publication?.id, row.id);

  const id = groupIdFor(alias);
  assert.equal(fake.groups.length, 1);
  assert.equal(fake.groups[0].group.id, id);
  assert.equal(fake.groups[0].group.model, alias);
  assert.match(fake.groups[0].group.name, /^账号映射 glm-5$/);
  assert.deepEqual(fake.groups[0].group.members, [
    { id: "m1", provider: "workbuddy", model: "glm-5", included: true, accounts: ["acc-1"] },
  ]);
  // 顺序：队列预检 → 定向探活 → 读路由设置 → 写映射组 → 映射名真实转发。
  assert.deepEqual(
    fake.calls.filter((call) => /^(routingQueue|testModel$|save:|forwardCheck)/.test(call)),
    ["routingQueue:glm-5", "testModel", "routingQueue:glm-5", `save:${id}:${alias}:rev-0`, `forwardCheck:${alias}`],
  );
});

test("publication: 同一个模型勾选多个账号、跨提供商 → 同一个映射组，每个提供商一个成员", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    echoAccount: true,
    accounts: [
      { id: "acc-1", provider: "workbuddy", nickname: "一号", enabled: true },
      { id: "acc-2", provider: "workbuddy", nickname: "二号", enabled: true },
      { id: "acc-x", provider: "custom-novapis", nickname: "诺", enabled: true },
    ],
    catalog: [{ provider: "workbuddy", model: "glm-5" }, { provider: "custom-novapis", model: "glm-5" }],
    queue: { ordered: [{ id: "acc-1" }, { id: "acc-2" }, { id: "acc-x" }] },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  for (const accountId of ["acc-x", "acc-1", "acc-2"]) {
    const body = await tick(app, accountId, "glm-5");
    assert.equal(body.ok, true, `${accountId}: ${body.error ?? ""}`);
  }

  const alias = mappingAlias("agent2api", "glm-5");
  assert.equal(fake.groups.length, 1, "三个账号、两个提供商，只有一个映射组（一个网关名）");
  assert.equal(fake.groups[0].group.model, alias);
  assert.deepEqual(
    fake.groups[0].group.members.map((member) => [member.provider, member.model, member.accounts]),
    [
      ["custom-novapis", "glm-5", ["acc-x"]],
      ["workbuddy", "glm-5", ["acc-1", "acc-2"]],
    ],
    "成员按提供商排序，账号白名单就是各自勾选的账号",
  );
  const rows = readAccountModelState(fake.service.store).publications;
  assert.equal(rows.length, 3, "每个 (账号, 模型) 一条记录");
  assert.ok(rows.every((row) => row.enabled && row.gatewayModel === "pool/glm-5"));
});

test("publication: 带前缀的自定义提供商按对外名登记，路由组成员用提供商自己的模型 id", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    accounts: [{ id: "acc-t", provider: "custom-xiaotu", nickname: "小图", enabled: true }],
    catalog: [{ provider: "custom-xiaotu", model: "gpt-6.1-terra", name: "GPT 6.1 Terra" }],
    poolModels: [{ id: "xiaotu-gpt-6.1-terra", ownedBy: "custom-xiaotu", kind: "chat" }],
    queue: { ordered: [{ id: "acc-t" }] },
    testResult: { success: true, account_id: "acc-t", status: 200, data: { content: "可用" } },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-t", "xiaotu-gpt-6.1-terra");
  assert.equal(body.ok, true, body.error);
  const alias = mappingAlias("agent2api", "xiaotu-gpt-6.1-terra");
  assert.ok(fake.calls.includes("testModel:custom-xiaotu|xiaotu-gpt-6.1-terra|acc-t"), "探活用对外名");
  assert.ok(fake.calls.includes("routingQueue:xiaotu-gpt-6.1-terra"), "队列预检用对外名");
  assert.ok(fake.calls.includes(`forwardCheck:${alias}`), "真实转发走内部映射名");
  assert.deepEqual(
    fake.groups[0].group.members.map((member) => [member.provider, member.model, member.accounts]),
    [["custom-xiaotu", "gpt-6.1-terra", ["acc-t"]]],
    "成员要用提供商自己的模型 id",
  );
  const [row] = readAccountModelState(fake.service.store).publications;
  assert.equal(row.model, "xiaotu-gpt-6.1-terra");
  assert.equal(row.gatewayModel, "pool/xiaotu-gpt-6.1-terra");

  // 提供商自己的 id 不是登记键：界面上给的是对外名。
  const own = await app.inject({
    method: "PUT",
    url: "/api/account-models/publication",
    payload: { engine: "agent2api", accountId: "acc-t", model: "gpt-6.1-terra", enabled: false },
  });
  assert.equal(own.statusCode, 400);
  assert.match(own.json().error, /不属于该账号的提供商/);
});

test("publication: 探活失败 → HTTP 200 + error，不建映射组，登记只留一条失败记录", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    testResult: { success: false, account_id: null, status: 401, error: "invalid api key" },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /credential/);
  assert.equal(fake.groups.length, 0, "探活失败绝不建映射组");
  assert.equal(saves(fake).length, 0);
  assert.equal(
    fake.calls.some((call) => call.startsWith("forwardCheck:")),
    false,
    "探活失败不做真实转发",
  );
  const rows = readAccountModelState(fake.service.store).publications;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled, false);
  assert.equal(rows[0].verifiedAt, null);
  assert.equal(rows[0].lastProbe?.ok, false);
  assert.equal(mappingStatus(rows).status, "untouched", "从没成功加入过，等同没动过");
});

test("publication: 引擎没把映射组写进去 → 登记未改（不落勾选）", async (t) => {
  const fake = fakeService(baseOptions);
  fake.service.adapters.agent2api.saveRoutingGroup = async () => {
    throw new Error("engine down");
  };
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /引擎侧映射没有写进去，登记未改：engine down/);
  const rows = readAccountModelState(fake.service.store).publications;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled, false);
  assert.equal(rows[0].verifiedAt, null);
  assert.equal(
    fake.calls.includes(`forwardCheck:${mappingAlias("agent2api", "glm-5")}`),
    false,
    "映射组没写好就不做真实转发",
  );
});

test("publication: 映射名真实转发失败 → 回滚引擎映射组，登记未改，HTTP 200 + 带原因的 error", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    forwardCheck: { ok: false, status: 503, message: "no available account" },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /真实转发未通过，已回滚：no available account/);
  assert.equal(fake.groups.length, 0, "刚建的映射组已回滚");
  const alias = mappingAlias("agent2api", "glm-5");
  const id = groupIdFor(alias);
  assert.deepEqual(saves(fake), [`save:${id}:${alias}:rev-0`, `save:${id}:delete:rev-1`]);
  const rows = readAccountModelState(fake.service.store).publications;
  assert.equal(rows[0].enabled, false);
  assert.equal(rows[0].verifiedAt, null);
  assert.equal(rows[0].lastProbe?.ok, false);
});

test("publication: 真实转发抛错（超时等）→ 同样回滚，不遗留映射组", async (t) => {
  const fake = fakeService({ ...baseOptions, forwardCheckError: new Error("timeout") });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /已回滚：timeout/);
  assert.equal(fake.groups.length, 0);
  assert.equal(readAccountModelState(fake.service.store).publications[0].enabled, false);
});

test("publication: 已有账号在映射里，新账号转发失败 → 只回滚新账号，原有成员与登记不动", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    echoAccount: true,
    accounts: [
      { id: "acc-1", provider: "workbuddy", nickname: "一号", enabled: true },
      { id: "acc-2", provider: "workbuddy", nickname: "二号", enabled: true },
    ],
    queue: { ordered: [{ id: "acc-1" }, { id: "acc-2" }] },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);
  const alias = mappingAlias("agent2api", "glm-5");
  const id = groupIdFor(alias);

  fake.service.adapters.agent2api.forwardCheck = async () => ({ ok: false, status: 503, message: "限流" });
  const body = await tick(app, "acc-2", "glm-5");
  assert.equal(body.ok, false);
  assert.deepEqual(fake.groups[0].group.members[0].accounts, ["acc-1"], "映射组回到只含 acc-1");
  // 改组（acc-1+acc-2）→ 回滚成只有 acc-1，两次都带该组自己的 revision。
  assert.deepEqual(saves(fake).slice(1), [`save:${id}:${alias}:rev-1`, `save:${id}:${alias}:rev-2`]);
  const byAccount = new Map(
    readAccountModelState(fake.service.store).publications.map((row) => [row.accountId, row]),
  );
  assert.equal(byAccount.get("acc-1")?.enabled, true, "原有勾选不受影响");
  assert.equal(byAccount.get("acc-2")?.enabled, false);
  assert.equal(byAccount.get("acc-2")?.verifiedAt, null);
});

test("publication: 账号被引擎限制器拦下 → 不花推理直接失败，不建映射组", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    queue: { blocked: [{ id: "acc-1", state: "limited", reason: "并发已满" }], ordered: [] },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /并发已满/, "带回引擎的原因");
  assert.equal(fake.calls.includes("testModel"), false, "不花这次推理");
  assert.equal(fake.groups.length, 0);
});

test("publication: 账号不在该模型的候选队列 → 失败并说明不适用", async (t) => {
  const fake = fakeService({ ...baseOptions, queue: { ordered: [{ id: "acc-other" }] } });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /候选队列里没有该账号/);
  assert.equal(fake.calls.includes("testModel"), false);
});

test("publication: 队列读不到时预检放行，由后面的探活与真实转发裁决", async (t) => {
  const fake = fakeService({ ...baseOptions, queueError: new Error("queue endpoint down") });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, true, body.error);
  assert.equal(fake.groups.length, 1);
});

test("publication: 引擎对这个名字回的是别的模型的队列 → 预检结果不作数，照常走探活与真实转发", async (t) => {
  const fake = fakeService({ ...baseOptions, queueModel: "some-other-model", queue: { ordered: [] } });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, true, body.error);
  assert.equal(fake.groups.length, 1);
});

test("publication: 取消勾选 → 只把这个账号移出映射组，还有账号在就保留组", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    echoAccount: true,
    accounts: [
      { id: "acc-1", provider: "workbuddy", nickname: "一号", enabled: true },
      { id: "acc-2", provider: "workbuddy", nickname: "二号", enabled: true },
    ],
    queue: { ordered: [{ id: "acc-1" }, { id: "acc-2" }] },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);
  assert.equal((await tick(app, "acc-2", "glm-5")).ok, true);
  assert.deepEqual(fake.groups[0].group.members[0].accounts, ["acc-1", "acc-2"]);

  const body = await tick(app, "acc-2", "glm-5", false);
  assert.equal(body.ok, true, body.error);
  assert.deepEqual(fake.groups.map((row) => row.group.model), [mappingAlias("agent2api", "glm-5")], "组保留");
  assert.deepEqual(fake.groups[0].group.members[0].accounts, ["acc-1"]);
  const byAccount = new Map(
    readAccountModelState(fake.service.store).publications.map((row) => [row.accountId, row]),
  );
  assert.equal(byAccount.get("acc-1")?.enabled, true);
  assert.equal(byAccount.get("acc-2")?.enabled, false);
  assert.equal(typeof byAccount.get("acc-2")?.verifiedAt, "number", "发布过的记录留痕");
});

test("publication: 最后一个账号取消 → 映射组删除，模型变为「已撤下」；重新勾选会重建", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);
  const body = await tick(app, "acc-1", "glm-5", false);
  assert.equal(body.ok, true, body.error);
  assert.equal(fake.groups.length, 0, "没有账号服务了，组删掉");
  const alias = mappingAlias("agent2api", "glm-5");
  const id = groupIdFor(alias);
  assert.deepEqual(saves(fake), [`save:${id}:${alias}:rev-0`, `save:${id}:delete:rev-1`]);
  const rows = readAccountModelState(fake.service.store).publications;
  assert.equal(mappingStatus(rows).status, "withdrawn");
  assert.equal(rows[0].enabled, false);

  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true, "重新勾选");
  assert.equal(fake.groups.length, 1);
  assert.equal(readAccountModelState(fake.service.store).publications[0].enabled, true);
});

test("publication: 没勾过也能取消（幂等）→ 只留一条失败记录，不写引擎", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5", false);
  assert.equal(body.ok, true, body.error);
  assert.equal(saves(fake).length, 0);
  const rows = readAccountModelState(fake.service.store).publications;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled, false);
  assert.equal(rows[0].verifiedAt, null, "从没发布过，不算撤下");
  assert.equal(mappingStatus(rows).status, "untouched");
});

test("publication: 取消勾选时引擎写失败 → 登记未改（仍是勾选状态）", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);
  fake.service.adapters.agent2api.saveRoutingGroup = async () => {
    throw new Error("engine down");
  };
  const body = await tick(app, "acc-1", "glm-5", false);
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /引擎侧映射没有更新，登记未改：engine down/);
  assert.equal(readAccountModelState(fake.service.store).publications[0].enabled, true);
  assert.equal(fake.groups.length, 1, "引擎里的组还在");
});

test("publication: 账号已停用时勾选被拒（400）；取消勾选允许", async (t) => {
  const alias = mappingAlias("agent2api", "glm-5");
  const fake = fakeService({
    ...baseOptions,
    accounts: [
      { id: "acc-1", provider: "workbuddy", nickname: "一号", enabled: true },
      { id: "acc-2", provider: "workbuddy", nickname: "二号", enabled: false },
    ],
    // acc-2 是停用前勾选过的：登记与引擎侧都在。
    groups: [
      {
        group: {
          id: groupIdFor(alias), name: "账号映射 glm-5", model: alias, description: "",
          strategy: "order", sticky: "off",
          members: [{ id: "m1", provider: "workbuddy", model: "glm-5", included: true, accounts: ["acc-2"] }],
        },
        revision: "rev-7",
      },
    ],
  });
  fake.kv.set(
    ACCOUNT_MODELS_STATE_KEY,
    JSON.stringify([
      {
        id: "acct-acc-2", engine: "agent2api", accountId: "acc-2", provider: "workbuddy", accountName: "二号",
        model: "glm-5", alias, gatewayModel: "pool/glm-5", scope: "model", enabled: true, verifiedAt: 5, lastProbe: null,
      },
    ]),
  );
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const on = await app.inject({
    method: "PUT",
    url: "/api/account-models/publication",
    payload: { engine: "agent2api", accountId: "acc-2", model: "glm-5", enabled: true },
  });
  assert.equal(on.statusCode, 400);
  assert.match(on.json().error, /已停用/);

  const off = await tick(app, "acc-2", "glm-5", false);
  assert.equal(off.ok, true, off.error);
  assert.equal(fake.groups.length, 0);
  assert.equal(readAccountModelState(fake.service.store).publications[0].enabled, false);
});

test("publication: 重复勾选同一账号 → 成员没变不重复写引擎", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);
  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);
  assert.equal(saves(fake).length, 1, "引擎每写一次要重建目录（约 55 秒），成员没变就不写");
  assert.equal(readAccountModelState(fake.service.store).publications.length, 1);
});

test("publication: 缓存 revision 过期（409）→ 强制重读后重试一次成功", async (t) => {
  // 缓存落后于引擎：入参解析（账号的模型清单）也会读几次目录，所以给足够多次过期读，
  // 保证写映射组前那一次读拿到的也是过期 revision。
  const fake = fakeService({ ...baseOptions, staleRevisions: 10 });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, true, body.error);
  const alias = mappingAlias("agent2api", "glm-5");
  const id = groupIdFor(alias);
  assert.deepEqual(saves(fake), [`save:${id}:${alias}:rev-stale`, `save:${id}:${alias}:rev-0`]);
  assert.equal(fake.calls.includes("routingGroups:fresh"), true);
  assert.equal(fake.groups.length, 1);
});

test("publication: 改已有映射组带该组自己的 revision（带工作区 revision 会被引擎 409）", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    echoAccount: true,
    accounts: [
      { id: "acc-1", provider: "workbuddy", nickname: "一号", enabled: true },
      { id: "acc-2", provider: "workbuddy", nickname: "二号", enabled: true },
    ],
    catalog: [{ provider: "workbuddy", model: "glm-5" }, { provider: "workbuddy", model: "glm-4" }],
    poolModels: [
      { id: "glm-5", kind: "chat" },
      { id: "glm-4", kind: "chat" },
    ],
    queue: { ordered: [{ id: "acc-1" }, { id: "acc-2" }] },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true); // glm-5 组：rev-1
  assert.equal((await tick(app, "acc-1", "glm-4")).ok, true); // glm-4 组：rev-2（工作区也是 rev-2）
  const body = await tick(app, "acc-2", "glm-5");
  assert.equal(body.ok, true, body.error);
  const alias5 = mappingAlias("agent2api", "glm-5");
  assert.ok(
    saves(fake).includes(`save:${groupIdFor(alias5)}:${alias5}:rev-1`),
    "改 glm-5 组用的是它自己的 revision，不是工作区的 rev-2",
  );
  assert.equal(saves(fake).length, 3, "一次写成，没有靠 409 重试");
  assert.equal(fake.calls.includes("routingGroups:fresh"), false);
});

test("publication: 409 暴露真冲突（同名路由组是别人的）→ 如实失败，绝不覆盖", async (t) => {
  const alias = mappingAlias("agent2api", "glm-5");
  const rival: Agent2ApiRoutingGroup = {
    id: groupIdFor(alias),
    name: "别人建的组",
    model: alias,
    description: "",
    strategy: "order",
    sticky: "off",
    members: [{ id: "m1", provider: "workbuddy", model: "glm-5", included: true, accounts: ["someone-else"] }],
  };
  const fake = fakeService({ ...baseOptions, rivalOnSave: rival });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, false);
  assert.match(body.error ?? "", /已被别的配置占用/);
  assert.deepEqual(fake.groups[0].group.members[0].accounts, ["someone-else"], "别人的组原样保留");
  assert.equal(saves(fake).length, 1, "重读发现是别人的组后不再写");
  assert.equal(readAccountModelState(fake.service.store).publications[0].enabled, false);
});

test("publication: 409 重试一次后仍冲突 → 失败，不无限重试", async (t) => {
  const fake = fakeService({ ...baseOptions, alwaysConflict: true });
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const body = await tick(app, "acc-1", "glm-5");
  assert.equal(body.ok, false);
  assert.equal(saves(fake).length, 2);
  assert.equal(fake.calls.filter((call) => call === "routingGroups:fresh").length, 1);
  assert.equal(fake.groups.length, 0);
  assert.equal(readAccountModelState(fake.service.store).publications[0].enabled, false);
});

// ── Magpie ─────────────────────────────────────────────────────────────────

test("publication: Magpie 勾选/取消只改登记（映射名就是原模型名，不建路由规则）", async (t) => {
  // 本地回环 mock：只在本机临时端口应答，绝不触达真实 Magpie 3430。
  const mock = Fastify({ logger: false });
  mock.post("/v1/chat/completions", async (_request, reply) => {
    reply.header("content-type", "application/json");
    return {
      choices: [{ message: { content: "可用" } }],
      model: "zcode/GLM-5.3",
    };
  });
  await mock.listen({ port: 0, host: "127.0.0.1" });
  const port = (mock.server.address() as { port: number }).port;
  t.after(() => mock.close());

  const fake = fakeService(baseOptions);
  fake.service.adapters.magpie.gatewayBase = `http://127.0.0.1:${port}`;
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const on = await tick(app, "magpie:zcode", "zcode/GLM-5.3", true, "magpie");
  assert.equal(on.ok, true, on.error);
  assert.equal(on.publication?.scope, "model");
  assert.equal(on.publication?.alias, "zcode/GLM-5.3");
  assert.equal(on.publication?.gatewayModel, "magpie/zcode/GLM-5.3");
  assert.equal(fake.routes.length, 0, "不建路由规则");
  assert.equal(fake.calls.some((call) => call.startsWith("save:")), false, "不碰 Agent2API");

  const off = await tick(app, "magpie:zcode", "zcode/GLM-5.3", false, "magpie");
  assert.equal(off.ok, true, off.error);
  assert.equal(fake.routes.length, 0);
  const rows = readAccountModelState(fake.service.store).publications;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled, false);
  assert.equal(typeof rows[0].verifiedAt, "number");
});

// ── 恢复自动 ─────────────────────────────────────────────────────────────────

test("mapping/reset: 清掉该模型的全部映射记录，之后网关按原名自动调度；别的模型不受影响", async (t) => {
  const fake = fakeService({
    ...baseOptions,
    echoAccount: true,
    accounts: [
      { id: "acc-1", provider: "workbuddy", nickname: "一号", enabled: true },
      { id: "acc-2", provider: "workbuddy", nickname: "二号", enabled: true },
    ],
    catalog: [{ provider: "workbuddy", model: "glm-5" }, { provider: "workbuddy", model: "glm-4" }],
    poolModels: [
      { id: "glm-5", kind: "chat" },
      { id: "glm-4", kind: "chat" },
    ],
    queue: { ordered: [{ id: "acc-1" }, { id: "acc-2" }] },
  });
  const app = buildApp(fake.service);
  t.after(() => app.close());
  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);
  assert.equal((await tick(app, "acc-2", "glm-5")).ok, true);
  assert.equal((await tick(app, "acc-2", "glm-5", false)).ok, true);
  assert.equal((await tick(app, "acc-1", "glm-4")).ok, true);
  assert.equal((await tick(app, "acc-1", "glm-5", false)).ok, true);
  const glm5Rows = () => readAccountModelState(fake.service.store).publications.filter((row) => row.model === "glm-5");
  assert.equal(mappingStatus(glm5Rows()).status, "withdrawn");
  assert.equal(accountModelAccessError(fake.service.store, "pool/glm-5") !== null, true, "撤下状态先拒绝");

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "agent2api", model: "glm-5" },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { ok: true, removed: 2 });
  assert.deepEqual(
    readAccountModelState(fake.service.store).publications.map((row) => `${row.accountId}:${row.model}`),
    ["acc-1:glm-4"],
    "别的模型的记录不动",
  );
  assert.equal(resolveAccountModel(fake.service.store, "pool/glm-5"), undefined, "等同没动过：网关按原名走");
  assert.equal(accountModelAccessError(fake.service.store, "pool/glm-5"), null, "默认模式放行");
  assert.deepEqual(fake.groups.map((row) => row.group.model), [mappingAlias("agent2api", "glm-4")]);
});

test("mapping/reset: 仍在映射里的模型 → 先删引擎映射组再清登记；引擎删不掉就不改登记", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());
  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);

  const reset = () =>
    app.inject({
      method: "POST",
      url: "/api/account-models/mapping/reset",
      payload: { engine: "agent2api", model: "glm-5" },
    });
  const first = await reset();
  assert.deepEqual(first.json(), { ok: true, removed: 1 });
  assert.equal(fake.groups.length, 0, "映射组已删");
  assert.equal(readAccountModelState(fake.service.store).publications.length, 0);

  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);
  fake.service.adapters.agent2api.saveRoutingGroup = async () => {
    throw new Error("engine down");
  };
  const failed = await reset();
  assert.equal(failed.json().ok, false);
  assert.match(failed.json().error ?? "", /引擎侧映射组没有删掉，登记未改：engine down/);
  assert.equal(readAccountModelState(fake.service.store).publications[0].enabled, true, "登记未改");
});

test("mapping/reset: 没记录的模型 → ok removed 0；目录里没有的名字 400；Magpie 只清登记", async (t) => {
  const fake = fakeService(baseOptions);
  fake.kv.set(
    ACCOUNT_MODELS_STATE_KEY,
    JSON.stringify([
      {
        id: "acct-zcode", engine: "magpie", accountId: "magpie:zcode", provider: "zcode", accountName: "ZCode 池",
        model: "zcode/GLM-5.3", alias: "zcode/GLM-5.3", gatewayModel: "magpie/zcode/GLM-5.3", scope: "model",
        enabled: false, verifiedAt: 3, lastProbe: null,
      },
    ]),
  );
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const empty = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "agent2api", model: "glm-5" },
  });
  assert.deepEqual(empty.json(), { ok: true, removed: 0 });

  const unknown = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "agent2api", model: "no-such-model" },
  });
  assert.equal(unknown.statusCode, 400);

  const badEngine = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "other", model: "glm-5" },
  });
  assert.equal(badEngine.statusCode, 400);

  const magpie = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "magpie", model: "zcode/GLM-5.3" },
  });
  assert.deepEqual(magpie.json(), { ok: true, removed: 1 });
  assert.equal(readAccountModelState(fake.service.store).publications.length, 0);
  assert.equal(fake.routes.length, 0);
  assert.equal(saves(fake).length, 0, "Magpie 没有引擎侧对象");
});

test("mapping/reset HTTP: 缺 engine / 缺 model / 未知 engine → 400", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const noEngine = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { model: "glm-5" },
  });
  assert.equal(noEngine.statusCode, 400);
  assert.match(noEngine.json().error, /engine/);

  const noModel = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "agent2api" },
  });
  assert.equal(noModel.statusCode, 400);
  assert.match(noModel.json().error, /model is required/);

  const badEngine = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "other", model: "glm-5" },
  });
  assert.equal(badEngine.statusCode, 400);
});

test("mapping/reset HTTP: 未知且无登记的模型 → 400；目录外但仍有登记的模型 → 清理成功", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const unknown = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "agent2api", model: "no-such-model" },
  });
  assert.equal(unknown.statusCode, 400);
  assert.match(unknown.json().error, /没有对应的映射登记/);

  // 模型已从引擎目录消失（registry-only），但登记里仍有 scope:model 记录：
  // 恢复自动照样能清理登记并删掉引擎里的组。
  const goneAlias = mappingAlias("agent2api", "gone-model");
  fake.kv.set(
    ACCOUNT_MODELS_STATE_KEY,
    JSON.stringify([
      {
        id: "acct-gone", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
        accountName: "一号", model: "gone-model", alias: goneAlias,
        gatewayModel: "pool/gone-model", scope: "model", enabled: true, verifiedAt: 9, lastProbe: null,
      },
    ]),
  );
  fake.groups.push({
    group: {
      id: groupIdFor(goneAlias), name: "账号映射 gone-model", model: goneAlias, description: "",
      strategy: "order", sticky: "off",
      members: [{ id: "m1", provider: "workbuddy", model: "glm-5", included: true, accounts: ["acc-1"] }],
    },
    revision: "rev-9",
  });

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "agent2api", model: "gone-model" },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { ok: true, removed: 1 });
  assert.deepEqual(readAccountModelState(fake.service.store).publications, [], "目录外模型的登记也被清掉");
  assert.equal(fake.groups.length, 0, "引擎里的映射组一并删掉");
  assert.deepEqual(saves(fake), [`save:${groupIdFor(goneAlias)}:delete:rev-9`]);
});

test("mapping/reset HTTP: 引擎报删除成功但读回仍在 → 不清登记（false-success 防护）", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());
  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);

  // 模拟引擎 save 报成功但实际没删（false-success）。
  fake.service.adapters.agent2api.saveRoutingGroup = async () => ({
    groups: [...fake.groups],
    newRevision: "rev-x",
    catalog: [],
  });

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "agent2api", model: "glm-5" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ok, false);
  assert.match(response.json().error ?? "", /读回仍然存在/);
  const rows = readAccountModelState(fake.service.store).publications;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled, true, "登记未改：enabled 行还在");
  assert.equal(fake.groups.length, 1, "引擎里的组也还在");
});

test("mapping/reset HTTP: 同名映射组被别的配置占用且仍有账号在映射 → 失败且不改登记", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());
  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);

  // 别的配置占用了同名组（本模块的组已被顶掉）：reset 不能覆盖它。
  const alias = mappingAlias("agent2api", "glm-5");
  fake.groups.length = 0;
  fake.groups.push({
    group: {
      id: groupIdFor(alias), name: "别人建的组", model: alias, description: "",
      strategy: "order", sticky: "off",
      members: [{ id: "m1", provider: "workbuddy", model: "glm-5", included: true, accounts: ["acc-1"] }],
    },
    revision: "rev-rival",
  });

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "agent2api", model: "glm-5" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().ok, false);
  assert.match(response.json().error ?? "", /已被别的配置占用/);
  const rows = readAccountModelState(fake.service.store).publications;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled, true, "登记未改");
  assert.equal(fake.groups.length, 1, "别人的组原样保留，没被覆盖");
});

test("mapping/reset HTTP: 大小写不敏感（目录外登记按小写归一命中）", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());
  fake.kv.set(
    ACCOUNT_MODELS_STATE_KEY,
    JSON.stringify([
      {
        id: "acct-case", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
        accountName: "一号", model: "Gone-Model", alias: mappingAlias("agent2api", "Gone-Model"),
        gatewayModel: "pool/Gone-Model", scope: "model", enabled: false, verifiedAt: 4, lastProbe: null,
      },
    ]),
  );

  const response = await app.inject({
    method: "POST",
    url: "/api/account-models/mapping/reset",
    payload: { engine: "agent2api", model: "gone-model" },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { ok: true, removed: 1 });
  assert.deepEqual(readAccountModelState(fake.service.store).publications, []);
});

// ── 启动对账 ─────────────────────────────────────────────────────────────────

test("reconcileMappingGroups: 登记在映射里而引擎缺组 → 补建；本模块建的废组 → 删除；一致时不写引擎", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());
  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);

  // 模拟「写到一半中断」：映射组丢了，还留着一个登记里已经不用的组。
  const alias5 = mappingAlias("agent2api", "glm-5");
  const alias4 = mappingAlias("agent2api", "glm-4");
  const workspace = fake.groups[0].revision;
  fake.groups.splice(0);
  fake.groups.push({
    group: {
      id: groupIdFor(alias4), name: "账号映射 glm-4", model: alias4, description: "旧",
      strategy: "order", sticky: "off",
      members: [{ id: "m1", provider: "workbuddy", model: "glm-4", included: true, accounts: ["acc-1"] }],
    },
    revision: workspace,
  });
  fake.calls.length = 0;

  assert.deepEqual(await reconcileMappingGroups(fake.service), { checked: 1, failed: [] });
  assert.deepEqual(fake.groups.map((row) => row.group.model), [alias5]);
  assert.deepEqual(fake.groups[0].group.members[0].accounts, ["acc-1"]);
  assert.deepEqual(saves(fake), [
    `save:${groupIdFor(alias5)}:${alias5}:${workspace}`,
    `save:${groupIdFor(alias4)}:delete:${workspace}`,
  ]);

  const written = saves(fake).length;
  assert.deepEqual(await reconcileMappingGroups(fake.service), { checked: 1, failed: [] });
  assert.equal(saves(fake).length, written, "一致时不写引擎");
});

test("reconcileMappingGroups: 同名路由组是别人的 → 不动它，也不让对账失败", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());
  assert.equal((await tick(app, "acc-1", "glm-5")).ok, true);
  fake.groups[0] = { ...fake.groups[0], group: { ...fake.groups[0].group, name: "别人建的组", members: [] } };
  fake.calls.length = 0;

  const result = await reconcileMappingGroups(fake.service);
  assert.equal(result.checked, 1);
  assert.equal(result.failed.length, 1, "失败原因交给调用方记日志");
  assert.match(result.failed[0] ?? "", /已被别的配置占用/);
  assert.equal(saves(fake).length, 0);
  assert.equal(fake.groups[0].group.name, "别人建的组");
});

// ── settings / registry 持久化 ─────────────────────────────────────────────

test("settings: managedOnly 写入并读回", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  const response = await app.inject({
    method: "PUT",
    url: "/api/account-models/settings",
    payload: { managedOnly: true },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { ok: true, managedOnly: true });
  assert.equal(readAccountModelState(fake.service.store).managedOnly, true);

  const invalid = await app.inject({
    method: "PUT",
    url: "/api/account-models/settings",
    payload: {},
  });
  assert.equal(invalid.statusCode, 400);
});

test("settings: 写入 managedOnly:false 后重读仍是 false（能关闭托管模式）", async (t) => {
  const fake = fakeService(baseOptions);
  const app = buildApp(fake.service);
  t.after(() => app.close());

  await app.inject({ method: "PUT", url: "/api/account-models/settings", payload: { managedOnly: true } });
  assert.equal(readAccountModelState(fake.service.store).managedOnly, true);

  await app.inject({ method: "PUT", url: "/api/account-models/settings", payload: { managedOnly: false } });
  assert.equal(readAccountModelState(fake.service.store).managedOnly, false, "关闭必须可读回");
});

test("settings: 已存在但坏 JSON / 字段非 boolean → fail closed 为 true", () => {
  const broken = {
    kvGet: (key: string) =>
      key === ACCOUNT_MODELS_SETTINGS_KEY ? "{not json" : null,
    kvSet: () => {},
  };
  assert.equal(readAccountModelState(broken).managedOnly, true, "坏 JSON fail closed");

  const wrongType = {
    kvGet: (key: string) =>
      key === ACCOUNT_MODELS_SETTINGS_KEY ? JSON.stringify({ managedOnly: "yes" }) : null,
    kvSet: () => {},
  };
  assert.equal(readAccountModelState(wrongType).managedOnly, true, "字段非 boolean fail closed");

  const missing = { kvGet: () => null, kvSet: () => {} };
  assert.equal(readAccountModelState(missing).managedOnly, false, "全新库默认 false");
});

test("registry: Publication 记录缺 enabled 字段 → 视为禁用（失效记录全部禁用）", () => {
  const broken = {
    kvGet: (key: string) =>
      key === ACCOUNT_MODELS_STATE_KEY
        ? JSON.stringify([
            {
              id: "acct-bad", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
              accountName: "一号", model: "glm-5", alias: "account-bad", gatewayModel: "account-bad",
              scope: "account", verifiedAt: 1, lastProbe: null,
            },
          ])
        : null,
    kvSet: () => {},
  };
  const state = readAccountModelState(broken);
  assert.equal(state.publications.length, 1);
  assert.equal(state.publications[0].enabled, false, "缺 enabled 的失效记录按禁用");
});

test("registry: ACCOUNT_MODELS_STATE_KEY 可被外部 seed（集成测试 fixture）", async (t) => {
  const fake = fakeService(baseOptions);
  fake.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, JSON.stringify([
    {
      id: "acct-seeded",
      engine: "agent2api",
      accountId: "acc-1",
      provider: "workbuddy",
      accountName: "一号",
      model: "glm-5",
      alias: "account-seeded",
      gatewayModel: "account-seeded",
      scope: "account",
      enabled: true,
      verifiedAt: 123,
      lastProbe: { ok: true, status: 200, ms: 12, checkedAt: 123, message: "ok" },
    },
  ]));
  fake.service.store.kvSet(ACCOUNT_MODELS_SETTINGS_KEY, JSON.stringify({ managedOnly: true }));

  const state = readAccountModelState(fake.service.store);
  assert.equal(state.publications.length, 1);
  assert.equal(state.publications[0].id, "acct-seeded");
  assert.equal(state.managedOnly, true);
});

test("registry: 损坏的 JSON fail closed（按空处理，不抛）", async (t) => {
  const fake = fakeService(baseOptions);
  fake.service.store.kvSet(ACCOUNT_MODELS_STATE_KEY, "{broken json");
  const state = readAccountModelState(fake.service.store);
  assert.deepEqual(state, { publications: [], managedOnly: false });
});

test("registry: 假 store 没有 kvGet 时返回空默认", () => {
  const state = readAccountModelState({});
  assert.deepEqual(state, { publications: [], managedOnly: false });
});
// ── 集成 helper ────────────────────────────────────────────────────────────

/** 一条现行方案的记录（勾选 = enabled）。 */
const mapRow = (
  accountId: string,
  model: string,
  enabled: boolean,
  verifiedAt: number | null,
  engine: "agent2api" | "magpie" = "agent2api",
): Publication => ({
  id: `acct-${accountId}`,
  engine,
  accountId,
  provider: engine === "magpie" ? "zcode" : "workbuddy",
  accountName: accountId,
  model,
  alias: mappingAlias(engine, model),
  gatewayModel: mappingGatewayModel(engine, model),
  scope: "model",
  enabled,
  verifiedAt,
  lastProbe: null,
});

const storeOf = (publications: Publication[], managedOnly = false) => ({
  kvGet: (key: string) =>
    key === ACCOUNT_MODELS_STATE_KEY
      ? JSON.stringify(publications)
      : JSON.stringify({ managedOnly }),
  kvSet: () => {},
});

test("publicModelIndex: 对外名索引（同名直出 / 带前缀只认本提供商 / 最长的自己的 id 优先 / 没对外列出的不进）", () => {
  const catalog: Agent2ApiRoutingCatalogEntry[] = [
    { provider: "workbuddy-intl", model: "gpt-6.2-astra" },
    { provider: "custom-novapis", model: "gpt-6.2-astra" },
    { provider: "custom-xiaotu", model: "gpt-6.1-terra" },
    { provider: "custom-xiaotu", model: "terra" },
    { provider: "custom-p", model: "5-glm" },
    { provider: "custom-p", model: "glm" },
    { provider: "workbuddy", model: "hy4flash-free" },
    { provider: "workbuddy", model: "never-exposed" },
  ];
  const publicModels: EngineModel[] = [
    // 两家提供商共用同一个对外名：对外的名字就是自己的 id。
    { id: "gpt-6.2-astra", kind: "chat" },
    { id: "xiaotu-gpt-6.1-terra", ownedBy: "custom-xiaotu", kind: "chat" },
    { id: "p-5-glm", ownedBy: "custom-p", kind: "chat" },
    { id: "hy4flash-free", kind: "chat" },
  ];
  const index = publicModelIndex(publicModels, catalog);
  assert.equal(index.get("workbuddy-intl|gpt-6.2-astra"), "gpt-6.2-astra");
  assert.equal(index.get("custom-novapis|gpt-6.2-astra"), "gpt-6.2-astra");
  assert.equal(index.get("custom-xiaotu|gpt-6.1-terra"), "xiaotu-gpt-6.1-terra");
  assert.equal(index.get("custom-p|5-glm"), "p-5-glm", "最长的那个自己的 id 优先");
  assert.equal(index.has("custom-xiaotu|terra"), false, "terra 没有对外列出，不能冒认 xiaotu-gpt-6.1-terra");
  assert.equal(index.has("custom-p|glm"), false);
  assert.equal(index.get("workbuddy|hy4flash-free"), "hy4flash-free");
  assert.equal(index.has("workbuddy|never-exposed"), false, "引擎没对外列出的模型不进索引");
});

test("publishedAccountModels: 只回旧方案里仍启用的发布，附原模型能力；现行方案的映射不在这里", () => {
  const store = storeOf([
    {
      id: "acct-1", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
      accountName: "一号", model: "glm-5", alias: "account-a", gatewayModel: "account-a",
      scope: "account", enabled: true, verifiedAt: 1, lastProbe: null,
    },
    {
      id: "acct-2", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
      accountName: "一号", model: "kimi-k2", alias: "account-b", gatewayModel: "account-b",
      scope: "account", enabled: false, verifiedAt: null, lastProbe: null,
    },
    mapRow("acc-1", "glm-4", true, 1),
  ]);
  const models = publishedAccountModels(store, [
    { id: "glm-5", kind: "chat", outputModalities: ["text"], supportsReasoning: true, reasoningLevels: ["high"] },
  ]);
  assert.equal(models.length, 1, "disabled tombstone 不出现；现行方案保留原模型名，本来就在引擎目录里");
  assert.equal(models[0].id, "account-a");
  assert.equal(models[0].ownedBy, "workbuddy");
  assert.equal(models[0].kind, "chat");
  assert.deepEqual(models[0].reasoningLevels, ["high"], "原模型能力附回");
});

test("mappedAccountModels: 按 (engine, 模型) 汇总此刻在映射里的账号数", () => {
  const store = storeOf([
    mapRow("acc-1", "glm-5", true, 1),
    mapRow("acc-2", "glm-5", true, 1),
    mapRow("acc-1", "glm-4", false, 2),
    mapRow("acc-3", "glm-4", false, null),
    mapRow("magpie:zcode", "zcode/GLM-5.3", true, 1, "magpie"),
  ]);
  assert.deepEqual(mappedAccountModels(store), [
    { engine: "agent2api", model: "glm-5", key: "agent2api|glm-5", accounts: 2 },
    { engine: "magpie", model: "zcode/GLM-5.3", key: "magpie|zcode/glm-5.3", accounts: 1 },
  ]);
});

test("mappingStatus / mappingAlias / mappingGatewayModel: 三种状态与稳定的内部映射名", () => {
  assert.equal(mappingStatus([mapRow("acc-1", "glm-5", true, 1)]).status, "mapped");
  assert.equal(mappingStatus([mapRow("acc-1", "glm-5", false, 1)]).status, "withdrawn");
  assert.equal(mappingStatus([mapRow("acc-1", "glm-5", false, null)]).status, "untouched");
  assert.equal(mappingStatus([]).status, "untouched");

  const alias = mappingAlias("agent2api", "gpt-6.1-sol");
  assert.match(alias, /^account-map-[0-9a-f]{8}-[a-z0-9-]+$/);
  assert.equal(alias, mappingAlias("agent2api", "GPT-6.1-SOL"), "大小写不改变映射名");
  assert.notEqual(alias, mappingAlias("agent2api", "gpt-6.1-terra"));
  assert.equal(mappingAlias("magpie", "zcode/GLM-5.3"), "zcode/GLM-5.3", "Magpie 没有引擎侧对象");
  assert.equal(mappingGatewayModel("agent2api", "glm-5"), "pool/glm-5");
  assert.equal(mappingGatewayModel("magpie", "zcode/GLM-5.3"), "magpie/zcode/GLM-5.3");

  assert.equal(isAccountModelInternalId(alias), true);
  assert.equal(isAccountModelInternalId(accountModelAlias("agent2api", "acc-1", "glm-5")), true, "旧方案的账号别名也是内部名");
  assert.equal(isAccountModelInternalId("glm-5"), false);
});

test("resolveAccountModel: 现行方案按网关名与裸名命中并合成一条；撤下/没动过的区分", () => {
  const mapped = storeOf([mapRow("acc-1", "glm-5", true, 1), mapRow("acc-2", "glm-5", true, 1)]);
  const byGateway = resolveAccountModel(mapped, "pool/glm-5");
  assert.equal(byGateway?.enabled, true);
  assert.equal(byGateway?.scope, "model");
  assert.equal(byGateway?.accountName, "2 个账号");
  assert.equal(byGateway?.alias, mappingAlias("agent2api", "glm-5"), "网关拿它改写成内部映射名");
  assert.equal(resolveAccountModel(mapped, "glm-5")?.enabled, true, "裸名也认，否则能绕开勾选");
  assert.equal(resolveAccountModel(mapped, "pool/glm-4"), undefined);

  // 撤下：解析得到 enabled=false（网关拒绝）。
  assert.equal(resolveAccountModel(storeOf([mapRow("acc-1", "glm-5", false, 1)]), "pool/glm-5")?.enabled, false);
  // 只有失败尝试：等同没动过，不解析（网关按原名走）。
  assert.equal(resolveAccountModel(storeOf([mapRow("acc-1", "glm-5", false, null)]), "pool/glm-5"), undefined);

  assert.equal(
    resolveAccountModel(storeOf([mapRow("magpie:zcode", "zcode/GLM-5.3", true, 1, "magpie")]), "magpie/zcode/GLM-5.3")?.enabled,
    true,
  );
});

test("resolveAccountModel: 旧方案记录只认它自己的别名/网关名", () => {
  const store = storeOf([
    {
      id: "acct-1", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
      accountName: "一号", model: "glm-5", alias: "account-aaa", gatewayModel: "account-aaa",
      scope: "account", enabled: false, verifiedAt: null, lastProbe: null,
    },
  ]);
  assert.equal(resolveAccountModel(store, "account-aaa")?.id, "acct-1");
  assert.equal(resolveAccountModel(store, "pool/glm-5"), undefined, "旧记录不占原模型名");
  assert.equal(resolveAccountModel(store, "account-aaa "), undefined, "不做模糊匹配");
});

test("accountModelAccessError: 在映射里放行；撤下无论模式都拒绝；旧方案的禁用入口拒绝", () => {
  const mapped = storeOf([mapRow("acc-1", "glm-5", true, 1)]);
  assert.equal(accountModelAccessError(mapped, "pool/glm-5"), null);
  assert.equal(accountModelAccessError(mapped, "glm-5"), null);
  assert.equal(accountModelAccessError(storeOf([mapRow("acc-1", "glm-5", true, 1)], true), "pool/glm-5"), null);

  const withdrawn = storeOf([mapRow("acc-1", "glm-5", false, 1)]);
  const withdrawnManaged = storeOf([mapRow("acc-1", "glm-5", false, 1), mapRow("acc-2", "glm-4", true, 1)], true);
  assert.match(accountModelAccessError(withdrawn, "pool/glm-5") ?? "", /已撤下/, "默认模式下也不能发回全量池");
  assert.match(accountModelAccessError(withdrawn, "glm-5") ?? "", /已撤下/);
  assert.match(accountModelAccessError(withdrawnManaged, "pool/glm-5") ?? "", /已撤下/);

  const legacy = (enabled: boolean) =>
    storeOf([
      {
        id: "acct-1", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
        accountName: "一号", model: "glm-5", alias: "account-aaa", gatewayModel: "account-aaa",
        scope: "account", enabled, verifiedAt: null, lastProbe: null,
      },
    ]);
  assert.match(accountModelAccessError(legacy(false), "account-aaa") ?? "", /已禁用/);
  assert.equal(accountModelAccessError(legacy(true), "account-aaa"), null);
});

test("accountModelAccessError: 只有失败尝试（没动过）→ 默认模式放行、托管模式按白名单", () => {
  const untouched = storeOf([mapRow("acc-1", "glm-5", false, null)]);
  assert.equal(accountModelAccessError(untouched, "pool/glm-5"), null, "等同没动过，交给引擎");
  const untouchedManaged = storeOf([mapRow("acc-1", "glm-5", false, null), mapRow("acc-2", "glm-4", true, 1)], true);
  assert.match(accountModelAccessError(untouchedManaged, "pool/glm-5") ?? "", /白名单/, "没勾选过就不放行");
  assert.equal(accountModelAccessError(untouchedManaged, "pool/glm-4"), null);
});

test("accountModelAccessError: 内部映射名不接受直接调用", () => {
  const alias = mappingAlias("agent2api", "glm-5");
  const store = storeOf([mapRow("acc-1", "glm-5", true, 1)]);
  assert.match(accountModelAccessError(store, `pool/${alias}`) ?? "", /内部映射名/);
  assert.match(accountModelAccessError(store, alias) ?? "", /内部映射名/);
  assert.match(accountModelAccessError(store, "pool/account-0a1b2c3d-glm-5") ?? "", /内部映射名/);
});

test("accountModelAccessError: 无 pub 时 managedOnly 关放行；开启但零启用发布→护栏放行，`account-` 保留名仍拒绝", () => {
  const seed = (managedOnly: boolean, enabledCount = 0) => ({
    kvGet: (key: string) =>
      key === ACCOUNT_MODELS_STATE_KEY
        ? JSON.stringify(
            enabledCount > 0
              ? [{
                  id: "acct-1", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
                  accountName: "一号", model: "glm-5", alias: "account-aaa", gatewayModel: "account-aaa",
                  scope: "account", enabled: true, verifiedAt: null, lastProbe: null,
                }]
              : [],
          )
        : JSON.stringify({ managedOnly }),
    kvSet: () => {},
  });

  assert.equal(accountModelAccessError(seed(false), "glm-5"), null, "默认模式回退引擎池");
  assert.equal(accountModelAccessError(seed(false), "anything"), null);
  // 护栏：托管开启但没有任何启用发布 → 放行回退（否则全站 pool/* 一起 403）。
  assert.equal(accountModelAccessError(seed(true, 0), "glm-5"), null, "零启用发布时护栏放行");
  // 保留名无论如何都不回退。
  assert.match(
    accountModelAccessError(seed(true, 0), "account-unknown-alias") ?? "",
    /保留名/,
  );
  // 一旦存在启用发布，护栏失效，恢复严格白名单。
  assert.match(accountModelAccessError(seed(true, 1), "glm-5") ?? "", /白名单/);
});

test("accountModelAccessError: 只有 disabled tombstone 也算零启用发布（护栏放行）", () => {
  const seed = () => ({
    kvGet: (key: string) =>
      key === ACCOUNT_MODELS_STATE_KEY
        ? JSON.stringify([
            {
              id: "acct-1", engine: "agent2api", accountId: "acc-1", provider: "workbuddy",
              accountName: "一号", model: "glm-5", alias: "account-aaa", gatewayModel: "account-aaa",
              scope: "account", enabled: false, verifiedAt: null, lastProbe: null,
            },
          ])
        : JSON.stringify({ managedOnly: true }),
    kvSet: () => {},
  });

  assert.equal(accountModelAccessError(seed(), "glm-5"), null, "全 tombstone 等同零启用，护栏放行");
  assert.match(accountModelAccessError(seed(), "account-aaa") ?? "", /已禁用/, "disabled 精确命中仍拒绝");
});

test("accountModelAlias: 旧方案的账号别名，稳定且合法（小写字母数字与 -）", () => {
  const alias = accountModelAlias("agent2api", "acc-1", "glm-5");
  assert.match(alias, /^account-[0-9a-f]{8}-[a-z0-9-]+$/);
  assert.equal(alias, accountModelAlias("agent2api", "acc-1", "glm-5"), "同输入同输出");
  assert.notEqual(alias, accountModelAlias("agent2api", "acc-2", "glm-5"), "账号参与哈希");
  assert.notEqual(alias, accountModelAlias("magpie", "acc-1", "glm-5"), "引擎参与哈希");
});
