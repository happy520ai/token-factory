import { test } from "node:test";
import assert from "node:assert/strict";
import { enrichDeal, filterDeals } from "../src/deal-enrichment.js";
import { parseFeed } from "../src/radar-sources.js";

const NOW = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "x",
    source: "aihot",
    sourceName: "AIHOT Token 羊毛",
    provider: "某平台",
    title: "某平台 免费额度 100 元",
    detail: "",
    url: "https://example.test/",
    yuan: null,
    endsAt: null,
    kind: "free",
    baseUrl: "",
    apiKeyUrl: "",
    worth: null,
    code: "",
    firstSeenAt: NOW,
    fetchedAt: NOW,
    ...overrides,
  } as never;
}

test("enrichDeal: 源声明 info 的条目不算真福利", () => {
  // llm-intel 这类「额度变更播报」由源自己声明形态为 info。
  const declared = enrichDeal(row({ kind: "info", title: "额度变化 · 某平台：免费额度调整" }), NOW);
  assert.equal(declared.isFreebie, false);
  assert.equal(declared.contentKind, "info");
  // 普通活动源即使标题里出现「额度变化」，仍是可领取福利。
  const activity = enrichDeal(row({ title: "额度变化 · 某平台：新增一款免费对话模型" }), NOW);
  assert.equal(activity.isFreebie, true);
});

test("enrichDeal: 新闻源（aihot-news）形态为 news", () => {
  const result = enrichDeal(row({ source: "aihot-news", title: "某平台宣布免费额度调整" }), NOW);
  assert.equal(result.contentKind, "news");
  assert.equal(result.isFreebie, false);
});

test("enrichDeal: 直接白嫖判为 free 并标记真福利", () => {
  const result = enrichDeal(row(), NOW);
  assert.equal(result.obtain, "free");
  assert.equal(result.isFreebie, true);
  assert.equal(result.isFresh, true);
  assert.ok(result.score > 0);
});

test("enrichDeal: 抽奖/试用/有条件/推广分档互不串味", () => {
  assert.equal(enrichDeal(row({ title: "抽 10 份会员" }), NOW).obtain, "lottery");
  assert.equal(enrichDeal(row({ title: "免费试用 7 天" }), NOW).obtain, "trial");
  assert.equal(enrichDeal(row({ title: "关注后领取免费额度" }), NOW).obtain, "conditional");
  assert.equal(enrichDeal(row({ title: "注册即送体验金，充值后使用" }), NOW).obtain, "promo");
});

test("enrichDeal: 撤销免费不算福利", () => {
  const result = enrichDeal(row({ title: "该平台免费额度已取消" }), NOW);
  assert.equal(result.isFreebie, false);
  assert.equal(result.obtain, "unknown");
  assert.match(result.reason, /撤销/);
});

test("enrichDeal: 求助类标题不算可领取福利", () => {
  const result = enrichDeal(row({ title: "有没有免费的额度？求助" }), NOW);
  assert.equal(result.isFreebie, false);
  assert.match(result.reason, /求助|疑问/);
});

test("enrichDeal: 超过保鲜期的时效性条目判为过时", () => {
  const old = row({ firstSeenAt: NOW - 20 * DAY });
  const result = enrichDeal(old, NOW);
  assert.equal(result.isStale, true);
  assert.equal(result.isFresh, false);
  assert.match(result.reason, /超过/);
});

test("enrichDeal: 常青清单不按时间过期", () => {
  const old = row({ source: "free-for-dev", firstSeenAt: NOW - 200 * DAY });
  const result = enrichDeal(old, NOW);
  assert.equal(result.isStale, false);
  assert.equal(result.isFresh, true);
});

test("enrichDeal: 截止时间已过算过期", () => {
  const result = enrichDeal(row({ endsAt: new Date(NOW - DAY).toISOString() }), NOW);
  assert.equal(result.isExpired, true);
  assert.equal(result.isFresh, false);
});

test("enrichDeal: 抽取兑换码", () => {
  const result = enrichDeal(row({ title: "免费游戏，兑换码: ABC123XYZ" }), NOW);
  assert.ok(result.codes.includes("ABC123XYZ"));
});

test("enrichDeal: 价值字段不影响免费判定", () => {
  const result = enrichDeal(row({ title: "免费领取", yuan: 100 }), NOW);
  assert.equal(result.obtain, "free");
});

test("filterDeals: 获取方式/真福利/时效/关键词过滤与服务端同口径", () => {
  const items = [
    enrichDeal(row({ id: "a", title: "免费额度直接领" }), NOW),
    enrichDeal(row({ id: "b", title: "抽 5 份免费会员" }), NOW),
    enrichDeal(row({ id: "c", title: "免费额度已取消" }), NOW),
  ];
  assert.deepEqual(filterDeals(items, { obtain: "lottery" }).map((item) => item.id), ["b"]);
  assert.deepEqual(filterDeals(items, { freebieOnly: true }).map((item) => item.id).sort(), ["a", "b"]);
  assert.deepEqual(filterDeals(items, { q: "抽" }).map((item) => item.id), ["b"]);
  assert.deepEqual(filterDeals(items, { minScore: 90 }).map((item) => item.id), ["a"]);
});

test("filterDeals: 结果按分数降序", () => {
  const items = [
    enrichDeal(row({ id: "low", title: "免费试用 7 天" }), NOW),
    enrichDeal(row({ id: "high", title: "免费额度直接领" }), NOW),
  ];
  assert.deepEqual(filterDeals(items, {}).map((item) => item.id), ["high", "low"]);
});

test("parseFeed: 解析 RSS 2.0 条目", () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
    <item><title><![CDATA[Free Game Giveaway]]></title><link>https://example.test/1</link>
    <pubDate>Sat, 05 Dec 2026 18:51:30 +0100</pubDate><description>100% off today</description></item>
  </channel></rss>`;
  const items = parseFeed(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.title, "Free Game Giveaway");
  assert.equal(items[0]?.link, "https://example.test/1");
  assert.equal(items[0]?.summary, "100% off today");
  assert.ok(items[0]?.publishedAt);
});

test("parseFeed: 解析 Atom 条目", () => {
  const xml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>
    <entry><title>Atom 标题</title><link href="https://example.test/2"/><updated>2026-12-05T10:00:00Z</updated>
    <summary>摘要内容</summary></entry></feed>`;
  const items = parseFeed(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.title, "Atom 标题");
  assert.equal(items[0]?.link, "https://example.test/2");
  assert.equal(items[0]?.summary, "摘要内容");
});

test("parseFeed: 缺少标题或链接的条目被丢弃", () => {
  const xml = `<rss><channel><item><title>只有标题</title></item><item><link>https://example.test/3</link></item></channel></rss>`;
  assert.deepEqual(parseFeed(xml), []);
});
