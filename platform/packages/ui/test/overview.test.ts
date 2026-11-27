import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Overview, { gatewayMetrics } from "../src/Overview.js";
import type { StatusResponse } from "../src/api.js";

const status = (): StatusResponse => ({
  engines: [{ id: "magpie", title: "Magpie", status: "running", pid: 123, detail: "healthy", restarts: 0, lastHealth: null, lastError: null }],
  gateway: { requests: 0, errors: 0, avgMs: 0 },
  summaries: { magpie: null, agent2api: null }, accounts: { magpie: 0, agent2api: 0 },
  tokens: 0, routes: 0, defaultEngine: "magpie", readiness: { magpie: null, agent2api: null },
  config: { host: "127.0.0.1", port: 8480, dataDir: "data", enginesDir: "engines", adminTokenPath: "admin-token", ports: { magpieGateway: 3425, magpieWeb: 3430, agent2api: 3065 } },
});
const render = (data: StatusResponse) => renderToStaticMarkup(createElement(Overview, { status: data, onNavigate: () => undefined }));

test("gateway metrics keep empty request rate and latency unknown", () => {
  assert.deepEqual(gatewayMetrics({ requests: 0, errors: 0, avgMs: 0 }), { successes: 0, successRate: null, avgMs: null });
});

test("gateway metrics use HTTP errors and round total-request latency", () => {
  assert.deepEqual(gatewayMetrics({ requests: 20, errors: 5, avgMs: 123.6 }), { successes: 15, successRate: 75, avgMs: 124 });
  assert.equal(gatewayMetrics({ requests: 1, errors: 1, avgMs: 0 }).successRate, 0);
  assert.equal(gatewayMetrics({ requests: 1, errors: 0, avgMs: 0 }).successRate, 100);
});

test("invalid gateway values never produce misleading percentages or SVG values", () => {
  for (const gateway of [{ requests: 1, errors: 2, avgMs: -1 }, { requests: -1, errors: 0, avgMs: 0 }, { requests: Number.NaN, errors: 0, avgMs: Infinity }]) {
    const metrics = gatewayMetrics(gateway);
    assert.equal(metrics.successRate, null);
    assert.equal(metrics.avgMs, null);
    const markup = render({ ...status(), gateway });
    assert.doesNotMatch(markup, /stroke-dasharray="[^"]*(?:NaN|Infinity)/);
  }
});

test("overview does not turn missing snapshots or no requests into healthy usage", () => {
  const markup = render(status());
  assert.match(markup, /暂无请求，等待首个调用/);
  assert.match(markup, /尚无调用记录，图表将在有请求后显示/);
  assert.match(markup, /用量尚未同步/);
  assert.match(markup, /最近24小时请求成功率：暂无数据/);
  assert.doesNotMatch(markup, /100\.0%/);
  assert.doesNotMatch(markup, /class="stat-value stat-positive"/);
  assert.match(markup, /class="ui-icon /);
});

test("overview keeps gateway and engine snapshot scopes separate", () => {
  const data = status();
  data.gateway = { requests: 20, errors: 5, avgMs: 124 };
  data.summaries.magpie = { requests: 99, successes: 90, tokens: 999, cacheHitTokens: 0, updatedAt: Date.parse("2026-11-27T00:00:00Z") };
  const markup = render(data);
  assert.match(markup, /最近24小时请求成功率：75\.0%/);
  assert.match(markup, /stroke-dasharray="75 25"/);
  assert.match(markup, /按 HTTP 状态区分；不代表模型输出质量/);
  assert.match(markup, /非首字延迟/);
  assert.match(markup, /统计窗口可能不同，不作合计/);
  assert.match(markup, /近 7 日请求趋势/);
  assert.match(markup, /模型 Token Top 5/);
});

test("overview usage starts busy without inventing chart data", () => {
  const markup = render(status());
  assert.match(markup, /aria-label="引擎用量可视化" aria-busy="true"/);
  assert.match(markup, /disabled=""[^>]*>[\s\S]*?读取中<\/button>/);
  assert.equal((markup.match(/正在读取引擎用量…/g) ?? []).length, 2);
  assert.doesNotMatch(markup, /role="meter"/);
  assert.doesNotMatch(markup, /class="daily-bar /);
});
