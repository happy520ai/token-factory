import { test } from "node:test";
import assert from "node:assert/strict";
import {
  categoryLabel,
  freshnessLabel,
  obtainLabel,
  scoreTier,
  OBTAIN_ORDER,
} from "../src/deal-display.js";

test("obtainLabel: 六档获取方式都有中文文案，未知回落到未判定", () => {
  assert.equal(obtainLabel("free"), "直接白嫖");
  assert.equal(obtainLabel("conditional"), "有条件");
  assert.equal(obtainLabel("lottery"), "抽奖");
  assert.equal(obtainLabel("trial"), "试用");
  assert.equal(obtainLabel("promo"), "推广");
  assert.equal(obtainLabel("paid"), "需付费");
  assert.equal(obtainLabel("unknown"), "未判定");
  assert.equal(obtainLabel("nonsense"), "未判定");
  assert.equal(obtainLabel(null), "未判定");
});

test("OBTAIN_ORDER: 确定性从高到低排列", () => {
  assert.deepEqual(OBTAIN_ORDER, ["free", "conditional", "trial", "lottery", "promo", "paid", "unknown"]);
});

test("categoryLabel: 已知领域有名称，未知回落其它", () => {
  assert.equal(categoryLabel("ai"), "AI 额度");
  assert.equal(categoryLabel("game"), "游戏");
  assert.equal(categoryLabel("unknown-category"), "其它");
  assert.equal(categoryLabel(undefined), "其它");
});

test("freshnessLabel: 过期优先，其次过时，其次截止日期", () => {
  assert.equal(freshnessLabel({ isExpired: true, ageDays: 20 }), "已过期");
  assert.equal(freshnessLabel({ isStale: true, ageDays: 20 }), "已过时（20 天前）");
  assert.equal(freshnessLabel({ endsAt: "2026-12-31T00:00:00.000Z" }), "至 2026-12-31");
  assert.equal(freshnessLabel({ ageDays: 0 }), "今天");
  assert.equal(freshnessLabel({ ageDays: 1 }), "昨天");
  assert.equal(freshnessLabel({ ageDays: 5 }), "5 天前");
  assert.equal(freshnessLabel({ ageDays: null }), "—");
});

test("scoreTier: 分数分档用于优先级展示", () => {
  assert.equal(scoreTier(88), "high");
  assert.equal(scoreTier(70), "high");
  assert.equal(scoreTier(69), "mid");
  assert.equal(scoreTier(45), "mid");
  assert.equal(scoreTier(44), "low");
  assert.equal(scoreTier(0), "low");
});
