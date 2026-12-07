// 判定体系的验收用例（纯 ESM，不依赖 tsx）。
//
// 为什么单独有这个文件：ANO 验收闸只允许 `node --test <file>`，禁止 `--import tsx`
// 等预加载钩子；而仓库里的 *.test.ts 用 `./x.js` 指向 .ts 源，只有 tsx 能解析。
// 这里直接导入编译好的 .js 源，让闸能独立跑通判定规则的回归。
//
// UI 侧的文案测试仍是 packages/ui/test/deal-display.test.ts，由 `npm test` 负责。

import { test } from "node:test";
import assert from "node:assert/strict";
import { enrichDeal, filterDeals } from "../apps/server/src/deal-enrichment.js";
import { parseFeed } from "../apps/server/src/radar-sources.js";

const NOW = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function row(overrides = {}) {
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
  };
}

test("直接白嫖判为 free 并标记真福利", () => {
  const result = enrichDeal(row(), NOW);
  assert.equal(result.obtain, "free");
  assert.equal(result.isFreebie, true);
  assert.equal(result.isFresh, true);
  assert.ok(result.score > 0);
});

test("抽奖/试用/有条件/推广分档互不串味", () => {
  assert.equal(enrichDeal(row({ title: "抽 10 份会员" }), NOW).obtain, "lottery");
  assert.equal(enrichDeal(row({ title: "免费试用 7 天" }), NOW).obtain, "trial");
  assert.equal(enrichDeal(row({ title: "关注后领取免费额度" }), NOW).obtain, "conditional");
  assert.equal(enrichDeal(row({ title: "注册即送体验金，充值后使用" }), NOW).obtain, "promo");
});

test("撤销免费不算福利", () => {
  const result = enrichDeal(row({ title: "该平台免费额度已取消" }), NOW);
  assert.equal(result.isFreebie, false);
  assert.match(result.reason, /撤销/);
});

test("求助类标题不算可领取福利", () => {
  const result = enrichDeal(row({ title: "有没有免费的额度？求助" }), NOW);
  assert.equal(result.isFreebie, false);
  assert.match(result.reason, /求助|疑问/);
});

test("超过保鲜期的时效性条目判为过时", () => {
  const result = enrichDeal(row({ firstSeenAt: NOW - 20 * DAY }), NOW);
  assert.equal(result.isStale, true);
  assert.equal(result.isFresh, false);
});

test("常青清单不按时间过期", () => {
  const result = enrichDeal(row({ source: "free-for-dev", firstSeenAt: NOW - 200 * DAY }), NOW);
  assert.equal(result.isStale, false);
  assert.equal(result.isFresh, true);
});

test("截止时间已过算过期", () => {
  const result = enrichDeal(row({ endsAt: new Date(NOW - DAY).toISOString() }), NOW);
  assert.equal(result.isExpired, true);
  assert.equal(result.isFresh, false);
});

test("源声明 info 的额度播报不算真福利", () => {
  const declared = enrichDeal(row({ kind: "info", title: "额度变化 · 某平台：免费额度调整" }), NOW);
  assert.equal(declared.isFreebie, false);
  assert.equal(declared.contentKind, "info");
});

test("抽取兑换码", () => {
  const result = enrichDeal(row({ title: "免费游戏，兑换码: ABC123XYZ" }), NOW);
  assert.ok(result.codes.includes("ABC123XYZ"));
});

test("filterDeals 与服务端同口径", () => {
  const items = [
    enrichDeal(row({ id: "a", title: "免费额度直接领" }), NOW),
    enrichDeal(row({ id: "b", title: "抽 5 份免费会员" }), NOW),
    enrichDeal(row({ id: "c", title: "免费额度已取消" }), NOW),
  ];
  assert.deepEqual(filterDeals(items, { obtain: "lottery" }).map((item) => item.id), ["b"]);
  assert.deepEqual(filterDeals(items, { freebieOnly: true }).map((item) => item.id).sort(), ["a", "b"]);
  assert.deepEqual(filterDeals(items, { q: "抽" }).map((item) => item.id), ["b"]);
});

test("filterDeals 结果按分数降序", () => {
  const items = [
    enrichDeal(row({ id: "low", title: "免费试用 7 天" }), NOW),
    enrichDeal(row({ id: "high", title: "免费额度直接领" }), NOW),
  ];
  assert.deepEqual(filterDeals(items, {}).map((item) => item.id), ["high", "low"]);
});

test("parseFeed 解析 RSS 2.0", () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
    <item><title><![CDATA[Free Game Giveaway]]></title><link>https://example.test/1</link>
    <pubDate>Sat, 05 Dec 2026 18:51:30 +0100</pubDate><description>100% off today</description></item>
  </channel></rss>`;
  const items = parseFeed(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.title, "Free Game Giveaway");
  assert.equal(items[0]?.link, "https://example.test/1");
  assert.equal(items[0]?.summary, "100% off today");
});

test("parseFeed 解析 Atom", () => {
  const xml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>
    <entry><title>Atom 标题</title><link href="https://example.test/2"/><updated>2026-12-05T10:00:00Z</updated>
    <summary>摘要内容</summary></entry></feed>`;
  const items = parseFeed(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.title, "Atom 标题");
  assert.equal(items[0]?.link, "https://example.test/2");
});

test("parseFeed 丢弃缺标题或链接的条目", () => {
  const xml = `<rss><channel><item><title>只有标题</title></item><item><link>https://example.test/3</link></item></channel></rss>`;
  assert.deepEqual(parseFeed(xml), []);
});
