import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { readFile, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import Fastify from "fastify";
import { registerWorkboardRoutes } from "../apps/server/src/workboard.js";
import { beginLiveGatewayRequest } from "../apps/server/src/workboard-live.js";

const dist = fileURLToPath(new URL("../packages/ui/dist/", import.meta.url));
assert.ok(existsSync(join(dist, "index.html")), "Build UI before running this test");
const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
const executablePath = [
  process.env.CODING_HUB_BROWSER_EXECUTABLE,
  chromium.executablePath(),
  ...roots.flatMap((root) => [
    join(root, "Google", "Chrome", "Application", "chrome.exe"),
    join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
  ]),
].find((candidate) => candidate && existsSync(candidate));
assert.ok(executablePath, "Install Chromium/Chrome/Edge or set CODING_HUB_BROWSER_EXECUTABLE");

const sampleSupply = (overrides = {}) => ({
  engine: "agent2api", accountId: "account-a", accountName: "Account A", provider: "provider-a",
  model: "model-alpha", enabled: true, blocked: false, state: "ok", requests: 120, errors: 3,
  successRate: 0.975, avgMs: 1200, avgTtftMs: 240, tokensPerSecond: 32.5,
  outputTokens: 2400, lastUsedAt: Date.now(), ...overrides,
});
const supplies = [
  sampleSupply(),
  sampleSupply({ accountId: "account-b", accountName: "Account B", model: "model-beta", requests: 80, errors: 8, successRate: 0.9, avgMs: 1800, avgTtftMs: 310, tokensPerSecond: 21, outputTokens: 1600 }),
  sampleSupply({ engine: "magpie", accountId: "magpie:provider-a", accountName: "Magpie provider A", model: "model-alpha", requests: 25, errors: 0, successRate: 1, avgMs: 950, avgTtftMs: null, tokensPerSecond: null, outputTokens: null }),
  sampleSupply({ accountId: "account-c", accountName: "Account C", model: "model-unmetered", requests: 10, errors: 1, successRate: 0.9, avgMs: 2000, avgTtftMs: null, tokensPerSecond: null, outputTokens: null }),
];

let completedRequests = 235;
const fixtureEvents = [];
const fixtureErrors = [];
const blockedExternal = [];
const liveOwner = {};
const liveApp = Fastify();
registerWorkboardRoutes(liveApp, liveOwner);
await liveApp.listen({ host: "127.0.0.1", port: 0 });
const liveOrigin = `http://127.0.0.1:${liveApp.server.address().port}`;
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  if (pathname === "/api/workboard/live/stream") {
    const abort = new AbortController();
    request.once("close", () => abort.abort());
    try {
      const upstream = await fetch(`${liveOrigin}${pathname}`, { headers: { accept: "text/event-stream" }, signal: abort.signal });
      response.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
      if (upstream.body) for await (const chunk of upstream.body) response.write(chunk);
    } catch (error) {
      if (error?.name !== "AbortError") throw error;
    } finally {
      response.end();
    }
    return;
  }
  if (pathname.startsWith("/api/")) {
    fixtureEvents.push({ method: request.method, pathname });
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    if (pathname === "/api/session") return response.end(JSON.stringify({ authenticated: true }));
    if (pathname === "/api/status") return response.end(JSON.stringify({
      engines: [], gateway: { requests: 0, errors: 0, avgMs: 0 },
      summaries: { magpie: null, agent2api: null }, accounts: { magpie: 0, agent2api: 0 },
      tokens: 0, routes: 0, defaultEngine: "agent2api", readiness: {},
      config: { host: "127.0.0.1", port: 0, ports: {} },
    }));
    if (pathname === "/api/workboard") return response.end(JSON.stringify({
      generatedAt: Date.now(), since: Date.now() - 86_400_000, until: Date.now(),
      summary: { accounts: 3, models: 3, trafficAccounts: 3, requests: completedRequests, errors: 12, successRate: (completedRequests - 12) / completedRequests, avgMs: 1300, avgTtftMs: 275, tokensPerSecond: 32.5, active: 1 },
      accounts: [], supplies,
      requests: {
        items: [
          { id: "live-1", source: "live", ts: Date.now() - 1500, engine: "agent2api", provider: null, accountId: "account-a", accountName: "Account A", model: "model-alpha", upstreamModel: null, status: null, state: "active", ms: 1500, ttftMs: null, inputTokens: null, outputTokens: null, totalTokens: null, tokensPerSecond: null, attempts: null, error: null, stream: true },
          { id: "done-1", source: "agent2api", ts: Date.now() - 4000, engine: "agent2api", provider: null, accountId: "account-b", accountName: "Account B", model: "model-beta", upstreamModel: null, status: 200, state: "success", ms: 1200, ttftMs: 200, inputTokens: 100, outputTokens: 80, totalTokens: 180, tokensPerSecond: 20, attempts: 1, error: null, stream: false },
        ],
        total: 2, limit: 20, offset: 0,
      }, notes: [],
    }));
    if (pathname === "/api/workboard/catalog") return response.end(JSON.stringify({ generatedAt: Date.now(), accounts: [], notes: [] }));
    if (pathname === "/api/routing-policy") return response.end(JSON.stringify({
      enabled: true, expiryDays: 3, intervalMs: 30_000, mode: "expiry", preferredAccountId: null,
      running: false, lastRunAt: Date.now() - 60_000, lastError: null, updatedAt: Date.now(), expiring: [],
      models: [{
        model: "model-alpha", strategy: "order", providers: ["provider-a", "provider-b"], excluded: 1, expiring: 2, guarded: 1, unverified: 1,
        assessments: [
          { accountId: "account-a", accountName: "Account A", state: "pass", reasons: ["近期成功率达到底线", "首响应低于上限"], samples: 12, successRate: 0.975, avgFirstResponseMs: 240, tokensPerSecond: 32.5 },
          { accountId: "account-b", accountName: "Account B", state: "degraded", reasons: ["近期生成速度低于底线"], samples: 3, successRate: 0.9, avgFirstResponseMs: 310, tokensPerSecond: 14 },
        ],
      }, {
        model: "model-beta", strategy: "rotate", providers: ["provider-c"], excluded: 0, expiring: 0, guarded: 0, unverified: 1,
        assessments: [{ accountId: "account-c", accountName: "Account C", state: "unverified", reasons: ["样本不足"], samples: 1, successRate: null, avgFirstResponseMs: null, tokensPerSecond: null }],
      }],
    }));
    if (pathname === "/api/usage/models") return response.end(JSON.stringify({
      windowDays: 7, generatedAt: Date.now(),
      totals: { calls: 40, errors: 2, inputTokens: 10000, cacheReadTokens: 1000, outputTokens: 5000, totalTokens: 16000, cost: 1.25, unpricedCalls: 2, models: 2 },
      rows: [
        { engines: ["agent2api"], model: "model-alpha", name: "Model Alpha", calls: 30, errors: 1, inputTokens: 7000, cacheReadTokens: 500, outputTokens: 3500, totalTokens: 11000, cost: 0.95, unpricedCalls: 1, share: 0.68, cacheRate: 0.08 },
        { engines: ["magpie"], model: "model-beta", name: "Model Beta", calls: 10, errors: 1, inputTokens: 3000, cacheReadTokens: 500, outputTokens: 1500, totalTokens: 5000, cost: 0.30, unpricedCalls: 1, share: 0.32, cacheRate: 0.1 },
      ], daily: [], notes: [],
    }));
    response.writeHead(404).end(JSON.stringify({ error: `Unmocked endpoint: ${pathname}` }));
    return;
  }

  try {
    const path = resolve(dist, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!path.startsWith(resolve(dist) + sep)) { response.writeHead(403).end(); return; }
    const body = await readFile(path);
    const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp" };
    response.writeHead(200, { "Content-Type": types[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolveListen, rejectListen) => {
  server.once("error", rejectListen);
  server.listen(0, "127.0.0.1", resolveListen);
});
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
const report = { cases: [], screenshots: null };
const record = (name, evidence) => report.cases.push({ name, ...evidence });
const screenshotDir = await mkdtemp(join(tmpdir(), "coding-hub-workboard-e2e-"));
try {
  browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.on("pageerror", (error) => fixtureErrors.push(error.message));
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { blockedExternal.push(url.origin); await route.abort(); return; }
    await route.continue();
  });
  await page.goto(`${origin}/#workboard`);
  await page.getByRole("region", { name: "工作看板可视化驾驶舱", exact: true }).waitFor({ state: "visible" });
  const panel = page.getByRole("region", { name: "模型与账号消耗分布", exact: true });
  await panel.getByRole("button", { name: "按模型", exact: true }).waitFor({ state: "visible" });
  await page.getByRole("heading", { name: "账号 × 模型 工作看板" }).waitFor({ state: "visible" });
  assert.match(await page.getByRole("heading", { name: "账号 × 模型 工作看板" }).locator("..").innerText(), /3 个接入账号/);
  assert.match(await page.getByRole("region", { name: "供给速度对比" }).innerText(), /40/);
  assert.match(await panel.innerText(), /模型 × 账号|完整供给快照/);
  assert.match(await panel.innerText(), /已记录输出 Token/);
  assert.match(await page.getByRole("region", { name: "当前路由决策解释" }).innerText(), /非历史请求决策记录/);
  assert.match(await page.getByRole("region", { name: "当前路由决策解释" }).innerText(), /近期生成速度低于底线/);
  assert.match(await page.getByRole("region", { name: "全局模型费用快照" }).innerText(), /\$1\.25/);
  assert.match(await page.getByRole("region", { name: "全局模型费用快照" }).innerText(), /不随上方账号/);

  const accountGroup = panel.getByRole("button", { name: "按账号", exact: true });
  await accountGroup.click();
  assert.equal(await accountGroup.getAttribute("aria-pressed"), "true");
  assert.equal(await panel.getByRole("button", { name: "按模型", exact: true }).getAttribute("aria-pressed"), "false");
  assert.match(await panel.innerText(), /Account A|Account B|Magpie provider A/);
  assert.match(await panel.innerText(), /共 4 个账号/);
  await panel.screenshot({ path: join(screenshotDir, "consumption-by-account.png") });
  record("desktop consumption group switch", { selected: "按账号", displayedAccountRows: true });

  const metric = panel.getByRole("combobox", { name: "消耗指标", exact: true });
  await metric.selectOption("requests");
  assert.equal(await metric.inputValue(), "requests");
  assert.match(await panel.innerText(), /供给请求数/);
  await panel.getByRole("img", { name: "Account A：120 次请求", exact: true }).waitFor();
  await metric.selectOption("outputTokens");
  assert.match(await panel.innerText(), /已记录输出 Token/);
  record("output token and request metric switch", { metrics: ["outputTokens", "requests"] });

  const route = page.getByRole("region", { name: "当前路由决策解释", exact: true });
  await route.getByRole("combobox", { name: "路由评估模型", exact: true }).selectOption("model-beta");
  assert.match(await route.innerText(), /model-beta/);
  assert.match(await route.innerText(), /轮转分配/);
  assert.match(await route.innerText(), /样本不足/);
  record("routing assessment model switch", { model: "model-beta", evidence: "sample count and unverified reason" });

  const livePulse = page.getByRole("region", { name: "最近请求动态", exact: true });
  await livePulse.waitFor({ state: "visible" });
  assert.match(await livePulse.innerText(), /1 个进行中/);
  assert.match(await livePulse.innerText(), /（本地计时）/);
  const firstElapsed = Number((await livePulse.innerText()).match(/已用时 ([\d.]+) s/) ? RegExp.$1 : 0);
  await page.waitForTimeout(1100);
  const secondElapsed = Number((await livePulse.innerText()).match(/已用时 ([\d.]+) s/) ? RegExp.$1 : 0);
  assert.ok(secondElapsed > firstElapsed, `active elapsed must tick locally: ${firstElapsed} -> ${secondElapsed}`);
  record("running request local timing", { firstElapsed, secondElapsed });

  await livePulse.getByText("实时流已连接", { exact: false }).waitFor();
  const streamReply = new EventEmitter();
  streamReply.statusCode = 200;
  beginLiveGatewayRequest(liveOwner, streamReply, { model: "model-stream", stream: true });
  await livePulse.getByText("2 个进行中", { exact: false }).waitFor();
  const activeBeforeFinish = await livePulse.innerText();
  assert.match(activeBeforeFinish, /model-stream/);
  streamReply.emit("finish");
  await livePulse.getByText("1 个进行中", { exact: false }).waitFor();
  const afterFinish = await livePulse.innerText();
  assert.match(afterFinish, /已完成/);
  assert.match(afterFinish, /model-stream/);
  assert.match(afterFinish, /实测耗时/);
  record("SSE completion updates without page refresh", { state: "200 success", pageRefresh: false, active: "2 -> 1" });

  completedRequests += 1;
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await page.getByText(String(completedRequests), { exact: true }).waitFor({ timeout: 3000 });
  const beforeSettle = await livePulse.innerText();
  assert.match(beforeSettle, /已完成/);
  assert.match(beforeSettle, /1\.20 s · 实测耗时/);
  assert.match(beforeSettle, /20 tok\/s/);
  record("completed response replaces running request", { requests: completedRequests, measuredDurationMs: 1200, measuredSpeed: "20.0 tok/s" });

  const autoRefresh = page.getByRole("checkbox", { name: "实时流 · 30秒校准", exact: true });
  await autoRefresh.uncheck();
  assert.equal(await autoRefresh.isChecked(), false);
  record("automatic refresh switch", { checked: false });

  await page.screenshot({ path: join(screenshotDir, "dashboard-desktop.png"), fullPage: true });
  const desktopSize = await page.evaluate(() => ({ width: innerWidth, documentWidth: document.documentElement.scrollWidth }));
  assert.ok(desktopSize.documentWidth <= desktopSize.width, JSON.stringify(desktopSize));
  record("desktop layout", desktopSize);

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileSize = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    documentWidth: document.documentElement.scrollWidth,
    wideElements: [...document.querySelectorAll("body *")].map((element) => {
      const rect = element.getBoundingClientRect();
      return { tag: element.tagName, className: typeof element.className === "string" ? element.className : "", width: rect.width, right: rect.right, scrollWidth: element.scrollWidth };
    }).filter((element) => element.right > innerWidth + 1).slice(0, 20),
  }));
  await page.screenshot({ path: join(screenshotDir, "dashboard-mobile.png"), fullPage: true });
  assert.ok(mobileSize.documentWidth <= mobileSize.width, JSON.stringify(mobileSize));
  record("390px mobile layout", mobileSize);
  await page.locator(".wb-cockpit").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, "dashboard-mobile-cockpit.png") });
  record("mobile cockpit visual evidence", { visible: await page.locator(".wb-cockpit").isVisible() });

  await page.emulateMedia({ reducedMotion: "reduce" });
  const reducedMotion = await page.evaluate(() => ({
    valueAnimation: getComputedStyle(document.querySelector(".wb-value-tween") ?? document.querySelector(".wb-stat-value span")).animationName,
    dotAnimation: getComputedStyle(document.querySelector(".wb-live-dot")).animationName,
    barTransition: getComputedStyle(document.querySelector(".wb-bar-track > span")).transitionDuration,
  }));
  assert.equal(reducedMotion.valueAnimation, "none");
  assert.equal(reducedMotion.dotAnimation, "none");
  assert.ok(reducedMotion.barTransition.split(",").every((value) => value.trim().endsWith("ms") ? Number.parseFloat(value) <= 0.01 : Number.parseFloat(value) * 1000 <= 0.01), JSON.stringify(reducedMotion));
  record("prefers-reduced-motion disables motion", reducedMotion);

  assert.deepEqual(fixtureErrors, []);
  assert.deepEqual(blockedExternal, [], "end-to-end test must not make external requests");
  assert.ok(fixtureEvents.some((event) => event.pathname === "/api/workboard"));
  assert.ok(fixtureEvents.some((event) => event.pathname === "/api/routing-policy"));
  assert.ok(fixtureEvents.some((event) => event.pathname === "/api/usage/models"));
  record("synthetic endpoints and console", {
    endpoints: [...new Set(fixtureEvents.map((event) => event.pathname))],
    pageErrors: fixtureErrors.length,
    blockedExternalRequests: blockedExternal.length,
  });
  report.ok = true;
  report.syntheticOnly = true;
  report.screenshots = screenshotDir;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (browser) console.error("Workboard E2E failure:", JSON.stringify({ message: error.message, page: await browser.contexts()[0]?.pages()[0]?.locator("body").innerText().catch(() => "")?.then?.((text) => text.slice(-1200)) }, null, 2));
  throw error;
} finally {
  if (browser) await browser.close();
  await new Promise((resolveClose) => server.close(resolveClose));
  await liveApp.close();
}
