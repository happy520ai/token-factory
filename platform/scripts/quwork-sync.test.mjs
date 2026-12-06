/**
 * quwork-sync.mjs 多账号同步契约测试（不联网、不碰真实客户端库、不起网关）。
 *
 * 运行：node --test scripts/quwork-sync.test.mjs
 *
 * 覆盖：
 *   凭证读取（缺库/缺 session/缺 llmToken/正常 + 新增 userId）
 *   身份 marker / markerName / identityHashFor / parseMarker 严格性
 *   mock 引擎下：用户 A/B 追加不覆盖、同身份 token 更新定向 PATCH、
 *   相同尾 4 不同身份不混淆、跨 provider 无匹配、legacy 未 adopt 不覆盖、
 *   adopt 他人身份/跨 provider 拒绝、同 marker 多账号拒绝、
 *   dry-run（含无 provider）零写入、模型 merge 保留、列表接口失败 fail closed。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readQuWorkToken, identityHashFor, markerName, parseMarker, syncQuWorkAccount, syncModels } from "./quwork-sync.mjs";

function makeDb(rows) {
  const dir = mkdtempSync(join(tmpdir(), "quwork-test-"));
  const dbPath = join(dir, "qurwork-desktop.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("create table auth_session (session_json text)");
  for (const value of rows) {
    db.prepare("insert into auth_session (session_json) values (?)").run(value);
  }
  db.close();
  return dbPath;
}

test("会话库不存在时报明确错误", () => {
  assert.throws(() => readQuWorkToken(join(tmpdir(), "no-such-quwork.sqlite")), /找不到 QuWork 会话库/);
});

test("缺 session_json 报未登录", () => {
  const p = makeDb([]);
  assert.throws(() => readQuWorkToken(p), /没有 session_json/);
});

test("session_json 缺 llmToken 时报错", () => {
  const p = makeDb([JSON.stringify({ accessToken: "at", expiresAt: 1 })]);
  assert.throws(() => readQuWorkToken(p), /缺 llmToken/);
});

test("正常会话读出四个字段（含 userId）", () => {
  const p = makeDb([JSON.stringify({ accessToken: "at", llmToken: "sk-test", expiresAt: 1798189624000, user: { id: 42 } })]);
  const t = readQuWorkToken(p);
  assert.equal(t.llmToken, "sk-test");
  assert.equal(t.accessToken, "at");
  assert.equal(t.expiresAt, 1798189624000);
  assert.equal(t.userId, 42);
});

test("identityHashFor 稳定、不同 userId 不同、拒绝非法输入", () => {
  const a = identityHashFor(1);
  assert.equal(a, identityHashFor("1"));
  assert.notEqual(a, identityHashFor(2));
  assert.equal(a.length, 64);
  assert.throws(() => identityHashFor({ id: 1 }), /必须是数字/);
  assert.throws(() => identityHashFor(-1), /正整数/);
  assert.throws(() => identityHashFor("abc"), /必须是数字/);
  assert.throws(() => identityHashFor(null), /必须是数字/);
});

test("markerName 内嵌完整 hash 且 parseMarker 严格", () => {
  const h = identityHashFor(7);
  const name = markerName(h, "小号");
  assert.match(name, new RegExp(`^QuWork \\[quwork:${h}\\] 小号$`));
  assert.equal(parseMarker(name), h);
  assert.equal(parseMarker("随便一个名字"), null);
  assert.equal(parseMarker(`QuWork [quwork:${h}`), null);            // 缺右括号
  assert.equal(parseMarker("QuWork [quwork:xyz]"), null);             // 非 64 hex
  assert.equal(parseMarker(`XQuWork [quwork:${h}]`), null);          // 前缀不对
});

// ── mock 引擎 ─────────────────────────────────────────────────────────────

function makeMockEngine({
  existingProvider = null,
  existingAccounts = [],
  failList = false,          // GET /api/accounts 返回 500
  failProviders = false,     // GET /api/custom-providers 返回 500
} = {}) {
  const state = {
    providers: existingProvider ? [{ models: [], mappings: [], ...existingProvider }] : [],
    accounts: existingAccounts.map((a) => ({ ...a })),
    modelsWrites: [],
    calls: [],
  };
  let nextId = 1000;
  async function engine(path, init = {}) {
    const method = (init.method || "GET").toUpperCase();
    state.calls.push({ method, path });
    const json = () => (init.body ? JSON.parse(init.body) : {});
    if (path === "/api/custom-providers" && method === "GET") {
      if (failProviders) return { status: 500, body: { error: { code: "boom" } } };
      return { status: 200, body: { providers: state.providers } };
    }
    if (path === "/api/custom-providers" && method === "POST") {
      const b = json();
      const id = `prov-${++nextId}`;
      const provider = { id, name: b.name, baseUrl: b.baseUrl, models: [], mappings: [] };
      state.providers.push(provider);
      const accId = `acc-${++nextId}`;
      state.accounts.push({ id: accId, provider: id, name: `${b.name} 首账号`, tokenTail: b.apiKey.slice(-4) });
      return { status: 201, body: { provider, account: { id: accId } } };
    }
    if (path === "/api/custom-providers/models" && method === "POST") {
      const b = json();
      state.modelsWrites.push(b);
      const provider = state.providers.find((p) => String(p.id) === String(b.providerId));
      if (provider) {
        provider.models = b.models;
        provider.mappings = b.mappings;
      }
      return { status: 200, body: { models: b.models, mappings: b.mappings } };
    }
    if (path === "/api/accounts" && method === "GET") {
      if (failList) return { status: 500, body: { error: { code: "boom" } } };
      return { status: 200, body: { accounts: state.accounts } };
    }
    if (path === "/api/accounts" && method === "POST") {
      const b = json();
      const id = `acc-${++nextId}`;
      state.accounts.push({ id, provider: String(b.provider), name: b.name ?? "", tokenTail: b.apiKey.slice(-4) });
      return { status: 201, body: { account: { id } } };
    }
    const patchMatch = path.match(/^\/api\/accounts\/([^/]+)$/);
    if (patchMatch && method === "PATCH") {
      const b = json();
      const acc = state.accounts.find((a) => String(a.id) === patchMatch[1]);
      if (!acc) return { status: 404, body: { error: { code: "not_found", message: "account not found" } } };
      if ("apiKey" in b) acc.tokenTail = b.apiKey.slice(-4);
      if (b.name) acc.name = b.name;
      return { status: 200, body: { account: acc } };
    }
    return { status: 404, body: { error: { code: "no_route", message: path } } };
  }
  engine.state = state;
  return engine;
}

const PROVIDER = {
  id: "prov-1",
  name: "QuWork",
  baseUrl: "https://llm.quwork.cn/v1",
  models: [],
  mappings: [],
};
const ID_A = identityHashFor(1);
const ID_B = identityHashFor(2);
const BASE_URL = "https://llm.quwork.cn/v1";

test("用户 A 新建 provider 原子首账号并绑 marker", async () => {
  const engine = makeMockEngine();
  const r = await syncQuWorkAccount(engine, { llmToken: "token-aaaa", identityHash: ID_A });
  assert.equal(r.created, true);
  assert.ok(r.accountId);
  assert.equal(r.accountCreated, true);
  const acc = engine.state.accounts.find((a) => String(a.id) === r.accountId);
  assert.equal(parseMarker(acc.name), ID_A);
});

test("用户 B 追加，不覆盖 A", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [{ id: "acc-A", provider: "prov-1", name: markerName(ID_A), tokenTail: "aaaa" }],
  });
  const r = await syncQuWorkAccount(engine, { llmToken: "token-bbbb", identityHash: ID_B });
  assert.equal(r.action, "create");
  assert.equal(engine.state.accounts.length, 2);
  assert.equal(engine.state.accounts.find((a) => a.id === "acc-A").tokenTail, "aaaa");
  assert.equal(engine.state.accounts.find((a) => parseMarker(a.name) === ID_B).tokenTail, "bbbb");
});

test("同身份 token 更新走定向 PATCH，仅该 id", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [
      { id: "acc-A1", provider: "prov-1", name: markerName(ID_A), tokenTail: "old1" },
      { id: "acc-B1", provider: "prov-1", name: markerName(ID_B), tokenTail: "bbbb" },
    ],
  });
  const r = await syncQuWorkAccount(engine, { llmToken: "token-newA", identityHash: ID_A });
  assert.equal(r.action, "patch");
  assert.equal(r.accountId, "acc-A1");
  assert.equal(engine.state.accounts.find((a) => a.id === "acc-A1").tokenTail, "newA");
  assert.equal(engine.state.accounts.find((a) => a.id === "acc-B1").tokenTail, "bbbb");
});

test("相同尾 4 不同身份不混淆", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [{ id: "acc-X", provider: "prov-1", name: markerName(ID_B), tokenTail: "zzzz" }],
  });
  const r = await syncQuWorkAccount(engine, { llmToken: "token-zzzz", identityHash: ID_A });
  assert.equal(r.action, "create");
  assert.equal(engine.state.accounts.length, 2);
  assert.equal(engine.state.accounts.find((a) => a.id === "acc-X").tokenTail, "zzzz");
});

test("跨 provider 无匹配：只在本 provider 内找，不跨家兜底", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [{ id: "acc-other", provider: "prov-OTHER", name: markerName(ID_A), tokenTail: "zzzz" }],
  });
  const r = await syncQuWorkAccount(engine, { llmToken: "token-zzzz", identityHash: ID_A });
  assert.equal(r.action, "create");
  assert.ok(engine.state.accounts.find((a) => String(a.provider) === "prov-1" && parseMarker(a.name) === ID_A));
});

test("legacy 无 marker 账号：未 adopt 时不覆盖、报错", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [{ id: "acc-legacy", provider: "prov-1", name: "旧号", tokenTail: "zzzz" }],
  });
  await assert.rejects(
    () => syncQuWorkAccount(engine, { llmToken: "token-new", identityHash: ID_A }),
    /无 marker 旧账号|不自动覆盖/,
  );
  assert.equal(engine.state.accounts.find((a) => a.id === "acc-legacy").tokenTail, "zzzz");
});

test("adopt 他人身份/跨 provider 账号被拒绝", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [{ id: "acc-B", provider: "prov-1", name: markerName(ID_B), tokenTail: "bbbb" }],
  });
  await assert.rejects(
    () => syncQuWorkAccount(engine, { llmToken: "token-A", identityHash: ID_A, adoptAccountId: "acc-B" }),
    /已绑定其他身份/,
  );
  assert.equal(engine.state.accounts.find((a) => a.id === "acc-B").tokenTail, "bbbb");

  const engine2 = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [{ id: "acc-other", provider: "prov-OTHER", name: "别家", tokenTail: "zzzz" }],
  });
  await assert.rejects(
    () => syncQuWorkAccount(engine2, { llmToken: "token-A", identityHash: ID_A, adoptAccountId: "acc-other" }),
    /不在该 provider 名下/,
  );
});

test("adopt 同 provider 未绑定账号成功并绑 marker", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [{ id: "acc-legacy", provider: "prov-1", name: "旧号", tokenTail: "zzzz" }],
  });
  const r = await syncQuWorkAccount(engine, { llmToken: "token-aaaa", identityHash: ID_A, adoptAccountId: "acc-legacy" });
  assert.equal(r.action, "adopt");
  const acc = engine.state.accounts.find((a) => a.id === "acc-legacy");
  assert.equal(parseMarker(acc.name), ID_A);
  assert.equal(acc.tokenTail, "aaaa");
});

test("同 marker 多账号拒绝，不 find first", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [
      { id: "acc-A1", provider: "prov-1", name: markerName(ID_A), tokenTail: "aaaa" },
      { id: "acc-A2", provider: "prov-1", name: markerName(ID_A), tokenTail: "bbbb" },
    ],
  });
  await assert.rejects(
    () => syncQuWorkAccount(engine, { llmToken: "token-cccc", identityHash: ID_A }),
    /同身份 marker|拒绝盲选/,
  );
});

test("dry-run 有 legacy 也不写", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [{ id: "acc-legacy", provider: "prov-1", name: "旧号", tokenTail: "zzzz" }],
  });
  const snap = (s) => JSON.stringify({ providers: s.providers, accounts: s.accounts });
  const before = snap(engine.state);
  const r = await syncQuWorkAccount(engine, { llmToken: "token-aaaa", identityHash: ID_A, dryRun: true });
  assert.equal(snap(engine.state), before);
  assert.equal(r.action, "blocked-legacy(dry-run)");
});

test("dry-run 新身份也不追加", async () => {
  const engine = makeMockEngine({ existingProvider: PROVIDER, existingAccounts: [] });
  const snap = (s) => JSON.stringify({ providers: s.providers, accounts: s.accounts });
  const before = snap(engine.state);
  const r = await syncQuWorkAccount(engine, { llmToken: "token-aaaa", identityHash: ID_A, dryRun: true });
  assert.equal(snap(engine.state), before);
  assert.equal(r.action, "create(dry-run)");
});

test("dry-run 无 provider 时零写入（不 POST 建提供商）", async () => {
  const engine = makeMockEngine({ existingProvider: null, existingAccounts: [] });
  const snap = (s) => JSON.stringify({ providers: s.providers, accounts: s.accounts });
  const before = snap(engine.state);
  const r = await syncQuWorkAccount(engine, { llmToken: "token-aaaa", identityHash: ID_A, dryRun: true });
  assert.equal(snap(engine.state), before);
  assert.equal(r.action, "create(dry-run)");
  assert.equal(r.providerId, null);
  // 只允许 GET，绝不出现 POST
  assert.ok(engine.state.calls.every((c) => c.method === "GET"), `dry-run 出现非 GET：${JSON.stringify(engine.state.calls)}`);
});

test("syncModels merge：保留已有 models/mappings 并追加 deepseek-flash", async () => {
  const engine = makeMockEngine({
    existingProvider: {
      id: "prov-1",
      name: "QuWork",
      baseUrl: BASE_URL,
      models: [{ id: "glm-x", enabled: true }],
      mappings: [{ alias: "old-alias", target: "glm-x", enabled: true }],
    },
  });
  const provider = engine.state.providers[0];
  const r = await syncModels(engine, provider);
  assert.deepEqual(r.models, [{ id: "glm-x", enabled: true }, { id: "deepseek-flash", enabled: true }]);
  assert.deepEqual(r.mappings, [
    { alias: "old-alias", target: "glm-x", enabled: true },
    { alias: "quwork-deepseek-flash", target: "deepseek-flash", enabled: true },
  ]);
  // 旧映射没被清掉
  assert.ok(engine.state.modelsWrites[0].mappings.some((m) => m.alias === "old-alias"));
});

test("syncModels fail closed：provider 缺 models/mappings 不写表", async () => {
  const engine = makeMockEngine({ existingProvider: { id: "prov-1", name: "QuWork", baseUrl: BASE_URL } });
  const provider = { ...engine.state.providers[0], models: undefined, mappings: undefined };
  await assert.rejects(() => syncModels(engine, provider), /fail closed/);
  assert.equal(engine.state.modelsWrites.length, 0);
});

test("syncModels fail closed：provider 缺 id 不写表", async () => {
  const engine = makeMockEngine();
  await assert.rejects(() => syncModels(engine, {}), /需要 provider 对象/);
  assert.equal(engine.state.modelsWrites.length, 0);
});

test("listAccounts 失败 fail closed：不建重复、不覆写", async () => {
  const engine = makeMockEngine({
    existingProvider: PROVIDER,
    existingAccounts: [{ id: "acc-A", provider: "prov-1", name: markerName(ID_A), tokenTail: "aaaa" }],
    failList: true,
  });
  await assert.rejects(
    () => syncQuWorkAccount(engine, { llmToken: "token-new", identityHash: ID_A }),
    /HTTP 500/,
  );
  // 没有发生任何写：账号数不变，tokenTail 未被改
  assert.equal(engine.state.accounts.length, 1);
  assert.equal(engine.state.accounts[0].tokenTail, "aaaa");
});

test("findProvider 同名不同 baseUrl 拒绝复用也拒绝新建", async () => {
  const engine = makeMockEngine({
    existingProvider: { id: "prov-other", name: "QuWork", baseUrl: "https://other.example/v1", models: [], mappings: [] },
    existingAccounts: [],
  });
  await assert.rejects(
    () => syncQuWorkAccount(engine, { llmToken: "token-aaaa", identityHash: ID_A }),
    /同名提供商|拒绝复用/,
  );
  assert.equal(engine.state.providers.length, 1);
});

test("findProvider providers 接口失败 fail closed", async () => {
  const engine = makeMockEngine({ failProviders: true });
  await assert.rejects(
    () => syncQuWorkAccount(engine, { llmToken: "token-aaaa", identityHash: ID_A }),
    /HTTP 500/,
  );
  assert.equal(engine.state.providers.length, 0);
});
