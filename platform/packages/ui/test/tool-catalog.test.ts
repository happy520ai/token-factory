import { test } from "node:test";
import assert from "node:assert/strict";
import {
  filterTools,
  parseToolFavorites,
  TOOL_CATALOG,
  TOOL_CATEGORIES,
  toolCaveat,
  toolCategoryLabel,
  toolHash,
  toolIdFromHash,
  toggleToolFavorite,
  type CatalogTool,
} from "../src/tool-catalog.js";

const FIXTURES: CatalogTool[] = [
  { id: "alpha", name: "Alpha", category: "chat", url: "https://a.test", summary: "对话 工具", runtime: "cloud", access: "free-tier", tags: ["中文"], icon: "" },
  { id: "beta", name: "beta", category: "image", url: "https://b.test", summary: "Image gen", runtime: "local", access: "self-hosted", tags: ["GPU"], icon: "" },
  { id: "gamma", name: "Gamma", category: "audio", url: "https://c.test", summary: "TTS/STT", runtime: "client", access: "bring-model", tags: [], icon: "" },
];

test("TOOL_CATALOG: 目录非空且 id 唯一", () => {
  assert.ok(TOOL_CATALOG.length > 0);
  const ids = TOOL_CATALOG.map((tool) => tool.id);
  assert.equal(new Set(ids).size, ids.length, "目录 id 必须唯一");
});

test("TOOL_CATALOG: 每条都有必需字段与合法枚举值", () => {
  const categories = new Set<string>(TOOL_CATEGORIES.map((item) => item.id));
  for (const tool of TOOL_CATALOG) {
    assert.ok(tool.id && tool.name && tool.url, tool.id);
    assert.ok(categories.has(tool.category), `${tool.id} 分类 ${tool.category} 不在目录分类里`);
    assert.ok(["cloud", "local", "client"].includes(tool.runtime), tool.id);
    assert.ok(["free-tier", "self-hosted", "bring-model", "check"].includes(tool.access), tool.id);
  }
});

test("toolCategoryLabel: 已知分类给中文名，未知回落原值", () => {
  for (const category of TOOL_CATEGORIES) {
    assert.equal(toolCategoryLabel(category.id), category.label);
  }
  assert.equal(toolCategoryLabel("unknown" as never), "unknown");
});

test("filterTools: 无筛选返回全部（不改变原数组）", () => {
  const snapshot = [...FIXTURES];
  const result = filterTools(FIXTURES);
  assert.equal(result.length, FIXTURES.length);
  assert.deepEqual(FIXTURES, snapshot, "不得原地修改入参");
});

test("filterTools: 按 category / runtime / access 精确筛选", () => {
  assert.deepEqual(filterTools(FIXTURES, { category: "image" }).map((t) => t.id), ["beta"]);
  assert.deepEqual(filterTools(FIXTURES, { runtime: "client" }).map((t) => t.id), ["gamma"]);
  assert.deepEqual(filterTools(FIXTURES, { access: "free-tier" }).map((t) => t.id), ["alpha"]);
  // all 等价于不筛。
  assert.equal(filterTools(FIXTURES, { category: "all", runtime: "all", access: "all" }).length, 3);
});

test("filterTools: 关键词多词是 AND，匹配名称/摘要/分类名/标签", () => {
  assert.deepEqual(filterTools(FIXTURES, { query: "alpha" }).map((t) => t.id), ["alpha"]);
  assert.deepEqual(filterTools(FIXTURES, { query: "对话" }).map((t) => t.id), ["alpha"]);
  assert.deepEqual(filterTools(FIXTURES, { query: "gpu" }).map((t) => t.id), ["beta"]);
  assert.deepEqual(filterTools(FIXTURES, { query: "alpha 对话" }).map((t) => t.id), ["alpha"]);
  assert.deepEqual(filterTools(FIXTURES, { query: "alpha gpu" }), []);
});

test("filterTools: 关键词大小写不敏感，空白被忽略", () => {
  assert.deepEqual(filterTools(FIXTURES, { query: "  ALPHA  " }).map((t) => t.id), ["alpha"]);
  assert.equal(filterTools(FIXTURES, { query: "   " }).length, 3);
});

test("filterTools: favoritesOnly 只留收藏", () => {
  assert.deepEqual(filterTools(FIXTURES, { favoritesOnly: true, favorites: ["beta"] }).map((t) => t.id), ["beta"]);
  assert.deepEqual(filterTools(FIXTURES, { favoritesOnly: true, favorites: [] }), []);
});

test("filterTools: sort=name 大小写不敏感排序", () => {
  assert.deepEqual(filterTools(FIXTURES, { sort: "name" }).map((t) => t.id), ["alpha", "beta", "gamma"]);
});

test("filterTools: sort=category 按目录分类顺序，同分类内按名称", () => {
  const order = TOOL_CATEGORIES.map((item) => item.id);
  const result = filterTools(FIXTURES, { sort: "category" });
  const indexes = result.map((tool) => order.indexOf(tool.category));
  assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b));
});

test("parseToolFavorites: 只保留目录里存在的 id 并去重", () => {
  const [first, second] = TOOL_CATALOG.map((tool) => tool.id);
  assert.ok(first && second, "目录至少需要两个条目");
  assert.deepEqual(parseToolFavorites(JSON.stringify([first, first, "ghost", second])), [first, second]);
  assert.deepEqual(parseToolFavorites("[]"), []);
});

test("parseToolFavorites: 非法 JSON / 非数组 / null 都返回空", () => {
  const realId = TOOL_CATALOG[0]!.id;
  assert.deepEqual(parseToolFavorites(null), []);
  assert.deepEqual(parseToolFavorites("{broken"), []);
  assert.deepEqual(parseToolFavorites('{"a":1}'), []);
  assert.deepEqual(parseToolFavorites(JSON.stringify([realId, 1, null])), [realId]);
});

test("toggleToolFavorite: 加入、移除、未知 id 原样返回", () => {
  const realId = TOOL_CATALOG[0]!.id;
  assert.deepEqual(toggleToolFavorite([], realId), [realId]);
  assert.deepEqual(toggleToolFavorite([realId], realId), []);
  assert.deepEqual(toggleToolFavorite([realId], "ghost"), [realId]);
  // 不修改入参。
  const original = [realId];
  toggleToolFavorite(original, realId);
  assert.deepEqual(original, [realId]);
});

test("toolHash / toolIdFromHash: 合法 id 往返，非法回落 #tools", () => {
  const id = TOOL_CATALOG[0]!.id;
  const hash = toolHash(id);
  assert.equal(hash, `#tools?tool=${encodeURIComponent(id)}`);
  assert.equal(toolIdFromHash(hash), id);
  assert.equal(toolHash(), "#tools");
  assert.equal(toolHash("ghost"), "#tools");
  assert.equal(toolIdFromHash("#tools"), null);
  assert.equal(toolIdFromHash("#tools?tool=ghost"), null);
  assert.equal(toolIdFromHash("#other?tool=" + id), null);
  assert.equal(toolIdFromHash(""), null);
});

test("toolCaveat: 四种接入方式各有独立免责文案，且都提到核实", () => {
  const caveats = new Map<string, string>();
  for (const access of ["free-tier", "self-hosted", "bring-model", "check"] as const) {
    const text = toolCaveat({ ...FIXTURES[0]!, access });
    caveats.set(access, text);
    assert.ok(text.length > 10, access);
  }
  assert.equal(new Set(caveats.values()).size, 4, "四种文案不应重复");
  assert.match(caveats.get("self-hosted")!, /原仓库/);
  assert.match(caveats.get("bring-model")!, /不等于有免费模型额度/);
  assert.match(caveats.get("free-tier")!, /以官网实时方案为准/);
});
