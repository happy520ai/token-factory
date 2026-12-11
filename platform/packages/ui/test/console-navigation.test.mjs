import assert from "node:assert/strict";
import test from "node:test";
import {
  commandPaletteSections,
  filterNavigationPages,
  mergeCommandItems,
  moveCommandSelection,
  recentNavigationPages,
  rememberRecentPage,
} from "../src/console-navigation.ts";

const pages = [
  { id: "overview", label: "总览", hint: "系统状态与健康" },
  { id: "accounts", label: "账号", hint: "管理账号池" },
  { id: "gateway", label: "网关", hint: "Token、模型路由与目录" },
  { id: "workboard", label: "工作看板", hint: "账号供给与请求速度" },
];

test("navigation search matches page labels, ids, hints and ignores case/outer spaces", () => {
  assert.deepEqual(filterNavigationPages(pages, " 网关 ").map((page) => page.id), ["gateway"]);
  assert.deepEqual(filterNavigationPages(pages, "ACCOUNTS").map((page) => page.id), ["accounts"]);
  assert.deepEqual(filterNavigationPages(pages, "请求速度").map((page) => page.id), ["workboard"]);
  assert.deepEqual(filterNavigationPages(pages, " "), pages);
});

test("recent pages move to front, dedupe and obey a bounded limit", () => {
  assert.deepEqual(rememberRecentPage(["accounts", "gateway", "overview"], "gateway"), ["gateway", "accounts", "overview"]);
  assert.deepEqual(rememberRecentPage(["accounts", "gateway", "overview", "workboard"], "mesh"), ["mesh", "accounts", "gateway", "overview"]);
  assert.deepEqual(rememberRecentPage(["accounts"], "mesh", 0), []);
});

test("recent navigation drops stale ids and retains the most recent order", () => {
  assert.deepEqual(recentNavigationPages(pages, ["gateway", "removed", "accounts"]), [pages[2], pages[1]]);
});

test("arrow key selection clamps at both ends and jumps Home/End", () => {
  assert.equal(moveCommandSelection(0, "ArrowDown", 4), 1);
  assert.equal(moveCommandSelection(3, "ArrowDown", 4), 3);
  assert.equal(moveCommandSelection(3, "ArrowUp", 4), 2);
  assert.equal(moveCommandSelection(0, "ArrowUp", 4), 0);
  assert.equal(moveCommandSelection(2, "Home", 4), 0);
  assert.equal(moveCommandSelection(2, "End", 4), 3);
});

test("arrow key selection survives empty lists and out-of-range indices", () => {
  assert.equal(moveCommandSelection(0, "ArrowDown", 0), 0);
  assert.equal(moveCommandSelection(99, "ArrowUp", 4), 2);
  assert.equal(moveCommandSelection(-1, "End", 4), 3);
});

test("command palette sections show recent only on empty query, filtered results otherwise", () => {
  const recent = commandPaletteSections(pages, ["gateway", "accounts"], "");
  assert.deepEqual(recent.recent.map((page) => page.id), ["gateway", "accounts"]);
  assert.deepEqual(recent.results.map((page) => page.id), pages.map((page) => page.id));

  const filtered = commandPaletteSections(pages, ["gateway", "accounts"], "网关");
  assert.deepEqual(filtered.recent, []);
  assert.deepEqual(filtered.results.map((page) => page.id), ["gateway"]);

  // 最近访问只保留页面 ID，最多 4 项；未知 ID 被丢弃。
  const capped = commandPaletteSections(pages, ["workboard", "gateway", "accounts", "overview", "removed"], "");
  assert.deepEqual(capped.recent.map((page) => page.id), ["workboard", "gateway", "accounts", "overview"]);
});

test("merged command items pin recent first and dedupe against results", () => {
  const recent = commandPaletteSections(pages, ["gateway", "accounts"], "").recent;
  const merged = mergeCommandItems(recent, commandPaletteSections(pages, ["gateway", "accounts"], "").results);
  assert.deepEqual(merged.map((page) => page.id), ["gateway", "accounts", "overview", "workboard"]);

  // 有查询时 recent 为空，合并即过滤结果本身。
  const filtered = mergeCommandItems([], commandPaletteSections(pages, ["gateway", "accounts"], "网关").results);
  assert.deepEqual(filtered.map((page) => page.id), ["gateway"]);
});
