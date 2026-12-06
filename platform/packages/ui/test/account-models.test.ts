import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  buildAccountRows,
  catalogEvidence,
  checkboxInteractive,
  disablingConfirmText,
  filterAccountModels,
  focusCatalogId,
  mappingGatewayName,
  mappingSummary,
  paginateAccountModels,
  planForAccount,
  probeStatus,
  publishedStatus,
  runSerial,
  scopeLabel,
  targetEnabled,
  totalPages,
} from "../src/account-models-helper.ts";
import {
  fetchAccountModels,
  resetAccountModelMapping,
  testAccountModel,
  updatePublication,
  updateAccountModelSettings,
} from "../src/account-models-api.ts";
import type { Publication } from "../src/account-models-api.ts";
import type { WorkBoardCatalogAccount } from "../src/api.ts";

interface RecordedCall {
  path: RequestInfo | URL;
  init: RequestInit;
}

function stubFetch(
  t: TestContext,
  payload: unknown,
  status = 200,
) {
  const calls: RecordedCall[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (path: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ path, init });
      return new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  );
  return calls;
}

const ACCOUNT: WorkBoardCatalogAccount = {
  id: "magpie:eng-1",
  engine: "magpie",
  provider: "openai",
  name: "账号A",
  enabled: true,
  scope: "account",
  models: [
    { id: "gpt-4o", name: "GPT-4o", available: true },
    { id: "gpt-5", name: "GPT-5", available: false, reason: "未开通" },
  ],
};

const PUBLISHED: Publication = {
  id: "pub-1",
  engine: "magpie",
  accountId: "magpie:eng-1",
  provider: "openai",
  accountName: "账号A",
  model: "gpt-4o",
  alias: "gpt-4o",
  gatewayModel: "gw/gpt-4o",
  scope: "account",
  enabled: true,
  verifiedAt: 1,
  lastProbe: { ok: true, status: 200, ms: 120, checkedAt: 1730000000000, message: "ok" },
};

test("focusCatalogId：Magpie focus id 带 magpie: 前缀映射回 catalog.id，其余原样", () => {
  assert.equal(focusCatalogId("magpie", "eng-1"), "magpie:eng-1");
  assert.equal(focusCatalogId("agent2api", "acct-9"), "acct-9");
});

test("scopeLabel：account=固定账号，provider=提供商密钥池，model=原模型名多账号映射", () => {
  assert.equal(scopeLabel("account"), "固定账号");
  assert.equal(scopeLabel("provider"), "提供商密钥池（不固定单 key）");
  assert.equal(scopeLabel("model"), "原模型名 · 多账号映射");
});

test("mappingGatewayName：映射保留原模型名（Agent2API pool/、Magpie magpie/）", () => {
  assert.equal(mappingGatewayName("agent2api", "gpt-6.2-astra"), "pool/gpt-6.2-astra");
  assert.equal(mappingGatewayName("magpie", "zcode/GLM-5.3"), "magpie/zcode/GLM-5.3");
});

/** 现行方案的一条记录：勾选 = enabled。 */
const mapRow = (accountId: string, model: string, enabled: boolean, verifiedAt: number | null): Publication => ({
  id: `pub-${accountId}-${model}`,
  engine: "agent2api",
  accountId,
  provider: "workbuddy",
  accountName: accountId,
  model,
  alias: `account-map-1a2b3c4d-${model}`,
  gatewayModel: `pool/${model}`,
  scope: "model",
  enabled,
  verifiedAt,
  lastProbe: null,
});

test("mappingSummary：按模型汇总全部账号的勾选（跨账号、忽略大小写、不串别的引擎/模型）", () => {
  const publications = [
    mapRow("acc-1", "hy4flash-free", true, 1),
    { ...mapRow("acc-2", "hy4flash-free", true, 1), model: "HY4Flash-Free" },
    mapRow("acc-3", "hy4flash-free", false, null),
    mapRow("acc-9", "other-model", true, 1),
    { ...mapRow("acc-8", "hy4flash-free", true, 1), engine: "magpie" as const },
  ];
  assert.deepEqual(mappingSummary(publications, "agent2api", "hy4flash-free"), { state: "mapped", accounts: 2 });
  assert.deepEqual(mappingSummary(publications, "agent2api", "other-model"), { state: "mapped", accounts: 1 });
  // 发布过又被全部取消 = 已撤下；只有失败尝试 = 没动过。
  assert.deepEqual(
    mappingSummary([mapRow("acc-1", "m", false, 1), mapRow("acc-2", "m", false, null)], "agent2api", "m"),
    { state: "withdrawn", accounts: 0 },
  );
  assert.deepEqual(mappingSummary([mapRow("acc-1", "m", false, null)], "agent2api", "m"), { state: "untouched", accounts: 0 });
  assert.deepEqual(mappingSummary(publications, "agent2api", "never-touched"), { state: "untouched", accounts: 0 });
});

test("buildAccountRows：带前缀的提供商给出提供商内名字；勾选记录按对外名匹配（忽略大小写）", () => {
  const account: WorkBoardCatalogAccount = {
    ...ACCOUNT,
    id: "acc-t",
    engine: "agent2api",
    provider: "custom-xiaotu",
    scope: "account",
    models: [
      { id: "xiaotu-gpt-6.1-terra", name: "GPT 6.1 Terra", available: true, ownModel: "gpt-6.1-terra" },
      { id: "plain-model", available: true, ownModel: "plain-model" },
    ],
  };
  const rows = buildAccountRows(account, [{ ...mapRow("acc-t", "XIAOTU-GPT-6.1-TERRA", true, 1) }]);
  assert.equal(rows[0]!.model, "xiaotu-gpt-6.1-terra", "显示的是网关上的对外名");
  assert.equal(rows[0]!.ownModel, "gpt-6.1-terra", "与对外名不同才给提供商内名字");
  assert.equal(rows[0]!.publication?.enabled, true, "记录按对外名对上");
  assert.equal(rows[1]!.ownModel, null, "与对外名相同不重复显示");
  assert.equal(rows[1]!.publication, null);
});

test("checkbox 目标状态：已发布默认勾选；未勾选已发布=待撤下；勾选未发布=待发布", () => {
  const rows = buildAccountRows(ACCOUNT, [PUBLISHED]);
  const publishedRow = rows[0]!;
  // 无草稿时 checked = publication.enabled = true
  assert.equal(targetEnabled(publishedRow, new Map()), true);
  // 撤下已发布：草稿覆盖为 false
  const disableDraft = new Map([["gpt-4o", false]]);
  const plan = planForAccount(rows, disableDraft);
  assert.deepEqual(plan.items, [{ model: "gpt-4o", enabled: false }]);
  assert.equal(plan.disabling, 1);
  assert.equal(plan.enabling, 0);

  // 勾选未发布模型 = 待发布
  const enableDraft = new Map([["gpt-5", true]]);
  const enablePlan = planForAccount(rows, enableDraft);
  assert.deepEqual(enablePlan.items, [{ model: "gpt-5", enabled: true }]);
  assert.equal(enablePlan.enabling, 1);
});

test("checkbox 目标状态：目标与当前一致时无待保存项；草稿按账号隔离不跨账号串联", () => {
  const rows = buildAccountRows(ACCOUNT, [PUBLISHED]);
  assert.deepEqual(planForAccount(rows, new Map()), { items: [], enabling: 0, disabling: 0 });

  // 草稿 key 在组件中按账号前缀隔离：同 model 在不同账号互不影响。
  const draftForOtherAccount = new Map([["other-acct::gpt-4o", false]]);
  const plan = planForAccount(rows, draftForOtherAccount);
  assert.equal(plan.items.length, 0);
});

test("checkbox 目标状态：账号禁用时禁启用但允许取消已有发布", () => {
  const disabledAccount: WorkBoardCatalogAccount = { ...ACCOUNT, enabled: false };
  const rows = buildAccountRows(disabledAccount, [PUBLISHED]);
  // 不可启用未发布模型
  const enableDraft = new Map([["gpt-5", true]]);
  assert.equal(planForAccount(rows, enableDraft).items.length, 0);
  // 已发布行可取消勾选（撤下）
  const disableDraft = new Map([["gpt-4o", false]]);
  const plan = planForAccount(rows, disableDraft);
  assert.deepEqual(plan.items, [{ model: "gpt-4o", enabled: false }]);
  // checkboxInteractive：禁用账号只有已发布行可操作
  assert.equal(checkboxInteractive(rows[0]!), true);
  assert.equal(checkboxInteractive(rows[1]!), false);
});

test("publishedStatus 与 probeStatus 分列：已加入但新测试失败同时显示已加入+实测失败", () => {
  const rows = buildAccountRows(ACCOUNT, [PUBLISHED]);
  assert.deepEqual(publishedStatus(rows[0]!), { label: "已加入", cls: "published" });
  assert.deepEqual(probeStatus(rows[0]!), { label: "成功", cls: "ok" });

  const failed: Publication = {
    ...PUBLISHED,
    lastProbe: { ok: false, status: 503, ms: 900, checkedAt: 1730000001000, message: "upstream down" },
  };
  const failedRows = buildAccountRows(ACCOUNT, [failed]);
  assert.deepEqual(publishedStatus(failedRows[0]!), { label: "已加入", cls: "published" });
  assert.deepEqual(probeStatus(failedRows[0]!), { label: "失败", cls: "bad" });

  const unpublished = buildAccountRows(ACCOUNT, []);
  assert.deepEqual(publishedStatus(unpublished[0]!), { label: "未加入", cls: "unpublished" });
  assert.deepEqual(probeStatus(unpublished[0]!), { label: "未验证", cls: "pending" });

  // 这个账号没勾选，但模型被全部取消过 → 已撤下；别的账号还在服务 → 未加入。
  const off: Publication = { ...mapRow("acc-1", "gpt-4o", false, 1), engine: "magpie" as const };
  const offRow = buildAccountRows(ACCOUNT, [off])[0]!;
  assert.deepEqual(publishedStatus(offRow, { state: "withdrawn", accounts: 0 }), { label: "已撤下", cls: "unpublished" });
  assert.deepEqual(publishedStatus(offRow, { state: "mapped", accounts: 2 }), { label: "未加入", cls: "unpublished" });
  assert.deepEqual(publishedStatus(offRow), { label: "未加入", cls: "unpublished" });
});

test("catalogEvidence：本账号实测成功/失败优先于「目录未证实 · 需实测」；目录有证据不提示", () => {
  // 目录无证据、没测过 → 需实测（带目录给的原因）
  const untested = buildAccountRows(ACCOUNT, [])[1]!;
  assert.deepEqual(catalogEvidence(untested), { label: "目录未证实 · 需实测", ok: false, title: "未开通" });

  // 目录无证据、本账号实测成功过 → 不再写「需实测」
  const passed: Publication = {
    ...PUBLISHED,
    id: "pub-2",
    model: "gpt-5",
    alias: "gpt-5",
    gatewayModel: "account-gpt-5",
    enabled: false,
    verifiedAt: null,
  };
  const passedRow = buildAccountRows(ACCOUNT, [passed])[1]!;
  assert.equal(passedRow.available, false);
  assert.equal(catalogEvidence(passedRow)?.ok, true);
  assert.equal(catalogEvidence(passedRow)?.label, "本账号实测可用");

  // 目录无证据、本账号实测失败 → 把失败摆在眼前
  const failedRow = buildAccountRows(ACCOUNT, [
    { ...passed, lastProbe: { ok: false, status: 503, ms: 5, checkedAt: 1730000002000, message: "限制器" } },
  ])[1]!;
  assert.equal(catalogEvidence(failedRow)?.label, "目录未证实 · 本账号实测失败");
  assert.equal(catalogEvidence(failedRow)?.ok, false);

  // 目录本身有证据 → 不额外提示
  assert.equal(catalogEvidence(buildAccountRows(ACCOUNT, [])[0]!), null);
  // 目录外记录照旧提示
  const zombie = buildAccountRows(ACCOUNT, [{ ...PUBLISHED, model: "legacy-model", gatewayModel: "gw/legacy" }]);
  assert.equal(catalogEvidence(zombie.find((row) => row.model === "legacy-model")!)?.label, "目录外记录");
});

test("buildAccountRows：available=false 仍出现在清单；目录外 publication 追加可撤下防僵尸", () => {
  const rows = buildAccountRows(ACCOUNT, []);
  const unavailable = rows[1]!;
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.reason, "未开通");

  const zombie: Publication = {
    ...PUBLISHED,
    model: "legacy-model",
    gatewayModel: "gw/legacy-model",
  };
  const withZombie = buildAccountRows(ACCOUNT, [zombie]);
  const zombieRow = withZombie.find((row) => row.model === "legacy-model");
  assert.equal(zombieRow?.registryOnly, true);
  assert.equal(zombieRow?.publication?.enabled, true);
  // 可撤下：草稿覆盖 false 即进入计划
  const plan = planForAccount(withZombie, new Map([["legacy-model", false]]));
  assert.deepEqual(plan.items, [{ model: "legacy-model", enabled: false }]);
});

test("filterAccountModels：按 model id / name / alias 命中", () => {
  const rows = buildAccountRows(ACCOUNT, [PUBLISHED]);
  assert.equal(filterAccountModels(rows, "gpt-4o").length, 1);
  assert.equal(filterAccountModels(rows, "GPT-4o 别名不存在").length, 0);
  const withAlias: Publication = { ...PUBLISHED, alias: "fast-model" };
  const aliasRows = buildAccountRows(ACCOUNT, [withAlias]);
  assert.equal(filterAccountModels(aliasRows, "fast").length, 1);
  assert.equal(filterAccountModels(rows, "  ").length, 2);
});

test("分页：一次最多 60 条，totalPages 计算", () => {
  const many: WorkBoardCatalogAccount = {
    ...ACCOUNT,
    models: Array.from({ length: 125 }, (_, i) => ({
      id: `model-${i}`,
      name: `model-${i}`,
      available: true,
    })),
  };
  const rows = buildAccountRows(many, []);
  assert.equal(totalPages(rows.length), 3);
  assert.equal(paginateAccountModels(rows, 1).length, 60);
  assert.equal(paginateAccountModels(rows, 2)[0]!.model, "model-60");
  assert.equal(paginateAccountModels(rows, 3).length, 5);
  assert.equal(paginateAccountModels(rows, 99).length, 0);
});

test("runSerial：串行逐项执行并逐项回报进度，部分失败不误标成功", async () => {
  const order: string[] = [];
  const results = await runSerial(
    [{ model: "a", enabled: true }, { model: "b", enabled: true }, { model: "c", enabled: true }],
    async (item, index, total) => {
      order.push(`${item.model}@${index}/${total}`);
      if (item.model === "b") throw new Error("boom");
      return { saved: item.model };
    },
    (index, total) => order.push(`progress@${index}/${total}`),
  );
  assert.deepEqual(order, [
    "a@0/3",
    "progress@1/3",
    "b@1/3",
    "progress@2/3",
    "c@2/3",
    "progress@3/3",
  ]);
  assert.equal(results.length, 3);
  assert.equal(results[0]!.ok, true);
  assert.equal(results[1]!.ok, false);
  assert.equal((results[1]!.error ?? ""), "boom");
  assert.equal(results[2]!.ok, true);
});

test("disablingConfirmText：取消勾选的数量与影响面", () => {
  assert.equal(disablingConfirmText(0), "");
  assert.match(disablingConfirmText(1), /将把 1 个账号移出映射/);
  assert.match(disablingConfirmText(1), /全部移出.*撤下/);
  assert.match(disablingConfirmText(4), /将把 4 个账号移出映射/);
});

test("fetchAccountModels：GET same-origin、no-store、JSON 头并完整解析 catalog/publications", async (t) => {
  const payload = {
    catalog: { generatedAt: 1, accounts: [ACCOUNT], notes: ["n1"] },
    publications: [PUBLISHED],
    managedOnly: false,
    notes: ["n2"],
  };
  const calls = stubFetch(t, payload);
  const data = await fetchAccountModels();
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.path, "/api/account-models");
  assert.equal(call.init.method, undefined);
  assert.equal(call.init.credentials, "same-origin");
  assert.equal(call.init.cache, "no-store");
  assert.equal(new Headers(call.init.headers).get("content-type"), "application/json");
  assert.deepEqual(data.catalog.accounts, [ACCOUNT]);
  assert.deepEqual(data.publications, [PUBLISHED]);
  assert.equal(data.managedOnly, false);
  assert.deepEqual(data.notes, ["n2"]);
});

test("fetchAccountModels：成功但非 JSON / 非对象明确报错", async (t) => {
  for (const body of ["<html>error</html>", "", "null", "[]", '"text"', "123"]) {
    await t.test(String(body || "empty"), async (subtest) => {
      subtest.mock.method(
        globalThis,
        "fetch",
        async () => new Response(body, { status: 200, headers: { "content-type": "text/html" } }),
      );
      await assert.rejects(fetchAccountModels(), { message: "服务响应格式异常，请稍后重试" });
    });
  }
});

test("fetchAccountModels：HTTP 失败优先服务端 error 文本，否则回退 HTTP 状态", async (t) => {
  stubFetch(t, { error: "目录服务不可用" }, 502);
  await assert.rejects(fetchAccountModels(), { message: "目录服务不可用" });

  stubFetch(t, {}, 429);
  await assert.rejects(fetchAccountModels(), { message: "HTTP 429" });
});

test("testAccountModel：POST body 精确 {engine,accountId,model}，Magpie 保留完整 catalog.id", async (t) => {
  const payload = { ok: true, status: 200, ms: 42, checkedAt: 1730000000000, message: "ok" };
  const calls = stubFetch(t, payload);
  const probe = await testAccountModel({
    engine: "magpie",
    accountId: "magpie:eng-1",
    model: "gpt-4o",
  });
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.path, "/api/account-models/test");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.credentials, "same-origin");
  assert.deepEqual(JSON.parse(String(call.init.body)), {
    engine: "magpie",
    accountId: "magpie:eng-1",
    model: "gpt-4o",
  });
  assert.deepEqual(probe, payload);
});

test("updatePublication：HTTP 200 但 ok:false 必须如实返回失败，不能只看 fulfilled", async (t) => {
  const calls = stubFetch(t, {
    ok: false,
    error: "实测失败，未发布",
    probe: { ok: false, status: 503, ms: 900, checkedAt: 1730000001000, message: "upstream down" },
  });
  const result = await updatePublication({
    engine: "magpie",
    accountId: "magpie:eng-1",
    model: "gpt-4o",
    enabled: true,
  });
  assert.equal(calls[0]!.init.method, "PUT");
  assert.equal(result.ok, false);
  assert.equal(result.error, "实测失败，未发布");
  assert.equal(result.probe?.ok, false);
});

test("updatePublication：ok:true 携带 publication 与 probe 结果", async (t) => {
  const payload = {
    ok: true,
    publication: PUBLISHED,
    probe: { ok: true, status: 200, ms: 88, checkedAt: 1730000002000, message: "ok" },
  };
  stubFetch(t, payload);
  const result = await updatePublication({
    engine: "magpie",
    accountId: "magpie:eng-1",
    model: "gpt-4o",
    enabled: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.publication?.id, "pub-1");
  assert.equal(result.publication?.enabled, true);
  assert.equal(result.probe?.ms, 88);
});

test("updatePublication：HTTP 失败时抛错，不返回伪成功", async (t) => {
  stubFetch(t, { error: "账号已停用" }, 403);
  await assert.rejects(
    updatePublication({ engine: "agent2api", accountId: "a", model: "m", enabled: true }),
    { message: "账号已停用" },
  );
});

test("resetAccountModelMapping：POST body 精确 {engine, model}；HTTP 200 但 ok:false 如实返回失败", async (t) => {
  const calls = stubFetch(t, { ok: true, removed: 2 });
  const result = await resetAccountModelMapping({ engine: "agent2api", model: "glm-5" });
  assert.equal(calls[0]!.path, "/api/account-models/mapping/reset");
  assert.equal(calls[0]!.init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { engine: "agent2api", model: "glm-5" });
  assert.deepEqual(result, { ok: true, removed: 2 });

  stubFetch(t, { ok: false, error: "引擎侧映射组没有删掉，登记未改：boom" });
  const failed = await resetAccountModelMapping({ engine: "agent2api", model: "glm-5" });
  assert.equal(failed.ok, false);
  assert.equal(failed.removed, 0);
  assert.equal(failed.error, "引擎侧映射组没有删掉，登记未改：boom");
});

test("updateAccountModelSettings：PUT managedOnly 并回读开关状态", async (t) => {
  const calls = stubFetch(t, { ok: true, managedOnly: true });
  const result = await updateAccountModelSettings(true);
  assert.equal(calls[0]!.init.method, "PUT");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { managedOnly: true });
  assert.deepEqual(result, { ok: true, managedOnly: true });
});
