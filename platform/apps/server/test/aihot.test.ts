import { test } from "node:test";
import assert from "node:assert/strict";
import { PROVIDER_ALIASES, resolveProviderId } from "../src/aihot.js";
import { matchProviderId, type ProviderAliasSource } from "../src/aihot-deals.js";
import { matchRegistryEntry } from "../src/provider-registry.js";

test("resolveProviderId: 常见平台名归一化到引擎 provider id", () => {
  assert.equal(resolveProviderId("腾讯 WorkBuddy"), "workbuddy");
  assert.equal(resolveProviderId("字节 TRAE"), "trae");
  assert.equal(resolveProviderId("阿里云 Qoder"), "qoder");
  assert.equal(resolveProviderId("魔搭社区"), "modelscope");
  assert.equal(resolveProviderId("千问办公"), "qwenwork");
  assert.equal(resolveProviderId("商汤小浣熊"), "raccoon");
});

test("resolveProviderId: 大小写不敏感", () => {
  assert.equal(resolveProviderId("workbuddy"), "workbuddy");
  assert.equal(resolveProviderId("  WorkBuddy "), "workbuddy");
});

test("resolveProviderId: 腾讯云开发不再被误映射到别家", () => {
  // 映射错会让面板把别家 provider 的账号数显示成这条活动的「池内 N」
  assert.equal(resolveProviderId("腾讯云开发"), "");
  assert.equal(PROVIDER_ALIASES["腾讯云开发"], undefined);
});

test("resolveProviderId: 认不出来的名字返回空串", () => {
  assert.equal(resolveProviderId("不存在的一家"), "");
  assert.equal(resolveProviderId(""), "");
});

const sources: ProviderAliasSource[] = [
  { id: "workbuddy", label: "WorkBuddy 国内版", engine: "agent2api" },
  { id: "qoder", label: "Qoder 中国版", engine: "agent2api" },
  { id: "raccoon", label: "小浣熊", engine: "agent2api" },
  { id: "doubaowork", label: "豆包工作", engine: "agent2api" },
  { id: "zcode", label: "ZCode 国内版", engine: "magpie" },
];

test("matchProviderId: 精确命中 label", () => {
  assert.equal(matchProviderId("小浣熊", sources)?.id, "raccoon");
});

test("matchProviderId: 中文子串（商汤小浣熊 ⊃ 小浣熊）", () => {
  assert.equal(matchProviderId("商汤小浣熊", sources)?.id, "raccoon");
});

test("matchProviderId: 中文被包含（豆包 ⊂ 豆包工作）", () => {
  assert.equal(matchProviderId("豆包", sources)?.id, "doubaowork");
});

test("matchProviderId: 通用词不造成误判（Kilo Code ≠ ZCode）", () => {
  assert.equal(matchProviderId("Kilo Code", sources), null);
});

test("matchProviderId: 引擎随来源走", () => {
  assert.equal(matchProviderId("ZCode 国内版", sources)?.engine, "magpie");
});

test("matchRegistryEntry: 名称/别名命中", () => {
  assert.equal(matchRegistryEntry("硅基流动")?.slug, "siliconflow");
  assert.equal(matchRegistryEntry("阿里云百炼")?.slug, "bailian");
  assert.equal(matchRegistryEntry("NVIDIA NIM")?.slug, "nvidia-nim");
});

test("matchRegistryEntry: 认不出返回 null（不乱贴）", () => {
  assert.equal(matchRegistryEntry("根本不存在的平台"), null);
});
