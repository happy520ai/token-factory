import { test } from "node:test";
import assert from "node:assert/strict";
import {
  groupIdFor,
  isValidAlias,
  modelKey,
} from "../src/workboard-models.js";

test("modelKey: 大小写与分隔符归一，同一模型的多种写法得到同一个键", () => {
  const keys = ["glm-5", "GLM_5", "glm5", "Glm 5", " glm.5 "].map(modelKey);
  assert.equal(new Set(keys).size, 1);
  assert.equal(keys[0], "glm5");
});

test("modelKey: 中文与符号被剥掉，不产生空键以外的残留", () => {
  assert.equal(modelKey("豆包-pro"), "pro");
  assert.equal(modelKey("!!!"), "");
  assert.equal(modelKey(""), "");
});

test("modelKey: 不同模型不会被归一成同一个键", () => {
  assert.notEqual(modelKey("gpt-6.2-sol"), modelKey("gpt-6.2-astra"));
});

test("modelKey: 点号也被剥掉，m1.2 与 m12 视为同一个键（有意的激进归一）", () => {
  // 这不是缺陷：跨引擎比对宁可把同族写法认成同一个，也不能漏认导致流量被别家抢走。
  // 代价是同一族里仅靠标点区分的大小版本无法共存，需用别名区分。
  assert.equal(modelKey("m1.2"), modelKey("m12"));
});

test("isValidAlias: 合法别名", () => {
  for (const alias of ["glm-5", "kimi-k3.1-pro", "a", "gpt_4o.mini", "x9"]) {
    assert.equal(isValidAlias(alias), true, alias);
  }
});

test("isValidAlias: 拒绝路径分隔符、控制字符与非法首字符", () => {
  for (const alias of ["", " pool/x", "pool/x", "a/b", "a\\b", "-lead", ".lead", "_lead", "UP", "a b", "a\tb"]) {
    assert.equal(isValidAlias(alias), false, JSON.stringify(alias));
  }
});

test("isValidAlias: 拒绝 .. 与超长别名", () => {
  assert.equal(isValidAlias("a..b"), false);
  assert.equal(isValidAlias("a".repeat(128)), true, "128 字符仍在上限内");
  assert.equal(isValidAlias("a".repeat(129)), false);
});

test("isValidAlias: 保留字与保留前缀不能被占用", () => {
  for (const alias of ["default", "models", "auto", "group", "magpie", "pool", "gw"]) {
    assert.equal(isValidAlias(alias), false, alias);
  }
  for (const alias of ["pool/x", "magpie/y", "group/z", "auto/w", "gw/v", "v1/models"]) {
    assert.equal(isValidAlias(alias), false, alias);
  }
});

test("groupIdFor: 同一别名永远同一组 id", () => {
  assert.equal(groupIdFor("glm-5"), groupIdFor("glm-5"));
  assert.match(groupIdFor("glm-5"), /^wb-[0-9a-f]{8}$/);
});

test("groupIdFor: 不同别名不碰撞（抽查常见模型名）", () => {
  const aliases = [
    "glm-5", "kimi-k3.1-pro", "gpt-6.2-sol", "gpt-6.2-astra", "claude-fable-5.2",
    "deepseek-v4.1-flash", "gemini-4-neon", "minimax-m3", "qwen4-max", "doubao-pro",
  ];
  const ids = aliases.map(groupIdFor);
  assert.equal(new Set(ids).size, aliases.length, `发生碰撞：${ids.join(",")}`);
});

test("groupIdFor: 大小写不同算不同别名（保留原样哈希）", () => {
  assert.notEqual(groupIdFor("GLM-5"), groupIdFor("glm-5"));
});
