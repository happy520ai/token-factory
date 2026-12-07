import { test } from "node:test";
import assert from "node:assert/strict";
import { providerDraft } from "../src/magpie-provider.js";

test("providerDraft: 清空 key/balanceToken，避免掩码回写", () => {
  const draft = providerDraft({ id: "p", name: "P", key: "sk-**masked**", balanceToken: "bt-**" });
  assert.equal(draft.key, "");
  assert.equal(draft.balanceToken, "");
  assert.equal(draft.id, "p");
  assert.equal(draft.name, "P");
});

test("providerDraft: 剥掉只在读取时存在的派生字段", () => {
  const draft = providerDraft({
    id: "p",
    accessKey: "ak",
    account: "acct",
    stepPlan: { plan: "x" },
    move: 1,
    proxyGone: true,
    anonKey: "anon",
    ready: true,
    chosen: "a",
    speaks: ["zh"],
  });
  for (const key of ["accessKey", "account", "stepPlan", "move", "proxyGone", "anonKey", "ready", "chosen", "speaks"]) {
    assert.equal(key in draft, false, `${key} 应被剥离`);
  }
});

test("providerDraft: 模型字符串去重且过滤空串", () => {
  const draft = providerDraft({ models: ["a", "", "b", "a"] });
  assert.deepEqual(draft.models, ["a", "b"]);
});

test("providerDraft: 对象模型只取 on !== false 且有 id 的", () => {
  const draft = providerDraft({
    models: [
      { id: "m1", on: true },
      { id: "m2", on: false },
      { id: "m3" },
      { id: "" },
      { id: 42 },
      null,
      "m4",
    ],
  });
  assert.deepEqual(draft.models, ["m1", "m3", "m4"]);
});

test("providerDraft: 模型全被过滤掉时删除该字段，而不是留空数组", () => {
  const draft = providerDraft({ models: [{ id: "m2", on: false }, ""] });
  assert.equal("models" in draft, false);
});

test("providerDraft: models 非数组时删除字段", () => {
  assert.equal("models" in providerDraft({ models: "m1,m2" }), false);
  assert.equal("models" in providerDraft({}), false);
});

test("providerDraft: 不改动传入对象", () => {
  const source = { id: "p", key: "sk-real", models: ["a"] };
  providerDraft(source);
  assert.equal(source.key, "sk-real");
  assert.deepEqual(source.models, ["a"]);
});
