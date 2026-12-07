import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

// Run after `npm run build:ui`. Every API and off-origin request is intercepted;
// this test cannot send real SMS messages or log in to any external provider.
const dist = fileURLToPath(new URL("../packages/ui/dist/", import.meta.url));
assert.ok(existsSync(join(dist, "index.html")), "Build the web UI before running this smoke test");
const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
const executablePath = [
  process.env.CODING_HUB_BROWSER_EXECUTABLE, chromium.executablePath(),
  ...roots.flatMap((root) => [join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe")]),
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => path && existsSync(path));
assert.ok(executablePath, "Install Chromium/Chrome/Edge or set CODING_HUB_BROWSER_EXECUTABLE");
const serverErrors = [];
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const path = resolve(dist, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!path.startsWith(resolve(dist) + sep)) { response.writeHead(403).end(); return; }
    const body = await readFile(path);
    const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    response.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch (cause) {
    serverErrors.push({ url: request.url, code: cause.code });
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
let page;
try {
  browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 } });
  page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const jpeg = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement("canvas"); canvas.width = 1024; canvas.height = 720;
    const paint = canvas.getContext("2d"); paint.fillStyle = "#f7f8fa"; paint.fillRect(0, 0, 1024, 720);
    paint.fillStyle = "#166534"; paint.font = "28px sans-serif"; paint.fillText("LOCAL TEST - NO REAL LOGIN", 230, 340);
    return canvas.toDataURL("image/jpeg").split(",")[1];
  }), "base64");
  const events = [];
  const sessions = new Map();
  let sequence = 0;
  let browserAvailable = true;
  const providers = [
    { id: "doubaowork", label: "豆包工作", count: 0, mode: "browser" },
    { id: "loomy", label: "Loomy", count: 0, mode: "sms" },
    { id: "qoder", label: "Qoder", count: 0, mode: "oauth" },
  ];
  const deals = providers.slice(0, 2).map((provider) => ({
    id: provider.id, providerId: provider.id, provider: provider.label, title: `测试 ${provider.label} 活动`, kind: "free",
    detail: "本地模拟数据", url: "https://example.test/", models: [], tags: [], source: "test", sourceName: "本地测试",
    onboardable: true, connectable: true, inPool: false, accountCount: 0, expired: false, yuan: null,
    obtain: "free", category: "ai", contentKind: "freebie", isFreebie: true, isFresh: true, isStale: false,
    ageDays: 0, score: 88, quality: 4, review: "rules", reason: "来源或文本包含明确免费福利信号",
    codes: [], worth: null, code: "", firstSeenAt: Date.now(), fetchedAt: Date.now(),
    registry: null, checkin: null, providerSource: "test",
  }));
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) { await route.abort(); return; }
    if (!url.pathname.startsWith("/api/")) { await route.continue(); return; }
    const path = url.pathname;
    let body = {};
    try { body = request.postDataJSON() ?? {}; } catch { /* Body-free GET and sendBeacon requests. */ }
    events.push({ path, method: request.method(), body });
    const json = (data) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
    if (path === "/api/session") return json({ authenticated: true });
    if (path === "/api/status") return json({ engines: [], gateway: { requests: 0, errors: 0, avgMs: 0 }, summaries: { magpie: null, agent2api: null }, accounts: { magpie: 0, agent2api: 0 }, tokens: 0, routes: 0, defaultEngine: "agent2api", readiness: {}, config: { host: "127.0.0.1", port: 0, ports: {} } });
    if (path === "/api/recommendations") return json({ items: [], note: "本地测试", generatedAt: Date.now() });
    if (path === "/api/accounts") return json({ accounts: [] });
    if (path === "/api/quotas") return json({ magpie: null, agent2api: null });
    if (path === "/api/agent2api/checkin-center") return json({ daily: { providers: [], outOfScope: [], todayDone: 0, todayEligible: 0 } });
    if (path === "/api/agent2api/providers") return json({ providers });
    if (path === "/api/onboard/capabilities") return json({ capabilities: providers.map((item) => ({ ...item, providerId: item.id })) });
    if (path === "/api/onboard/start") {
      const provider = providers.find((item) => item.id === body.provider);
      assert.ok(provider);
      return json({ providerId: provider.id, label: provider.label, mode: provider.mode, ...(provider.mode === "oauth" ? { state: "mock-oauth", authUrl: "https://auth.example.test/device" } : {}) });
    }
    if (path === "/api/onboard/browser/capabilities") return json({ available: browserAvailable, reason: browserAvailable ? undefined : "本地测试：服务器未安装浏览器", providers: [providers[0]], viewport: { width: 1024, height: 720 }, ttlMs: 600_000 });
    if (path === "/api/onboard/browser/start") {
      const session = { id: String(++sequence).padStart(32, "s"), providerId: "doubaowork", label: "豆包工作", status: "pending", hostname: "www.doubao.com", expiresAt: Date.now() + 600_000, viewport: { width: 1024, height: 720 } };
      sessions.set(session.id, session); return json(session);
    }
    const match = path.match(/^\/api\/onboard\/browser\/([^/]+)(?:\/(frame|input|complete|cancel))?$/);
    if (match) {
      const session = sessions.get(match[1]); assert.ok(session);
      if (match[2] === "frame") return route.fulfill({ status: 200, contentType: "image/jpeg", body: jpeg });
      if (match[2] === "input") return json({ ok: true });
      if (match[2] === "complete") { session.status = "complete"; session.accountId = "test-account"; }
      if (match[2] === "cancel") session.status = "cancelled";
      return json(session);
    }
    if (path === "/api/onboard/sms/send") return json({ msgid: "test-message" });
    if (path === "/api/onboard/sms/verify") return json({ ok: true });
    if (path === "/api/benefits") return json({ items: [], syncedAt: null, syncError: null });
    if (path === "/api/aihot/deals") return json({ items: deals, syncedAt: Date.now(), syncError: null });
    if (path === "/api/deals") return json({ items: deals, sources: [], total: deals.length, freshCount: deals.length, freebieCount: deals.length });
    return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: `Unmocked test endpoint: ${path}` }) });
  });
  const until = async (predicate) => { for (let attempt = 0; attempt < 100; attempt++) { if (predicate()) return; await sleep(50); } assert.fail("Timed out waiting for browser API event"); };
  const count = (suffix) => events.filter((event) => event.path.endsWith(suffix)).length;
  const accounts = async () => {
    await page.locator("nav").getByRole("button", { name: /^账号/ }).click();
    await page.getByRole("button", { name: "新增 Agent2API 账号", exact: true }).click();
  };
  const start = async (provider) => {
    await page.getByLabel("Provider").selectOption(provider);
    await page.getByRole("button", { name: "网页授权注册（免填字段）", exact: true }).click();
  };
  const dialog = page.getByRole("dialog");
  await page.goto(origin);
  await accounts();
  await start("doubaowork");
  await dialog.getByAltText(/官方授权页面/).waitFor();
  const screenshots = await mkdtemp(join(tmpdir(), "coding-hub-web-login-ui-"));
  await page.screenshot({ path: join(screenshots, "browser-login-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(screenshots, "browser-login-mobile.png"), fullPage: true });
  assert.equal(await dialog.evaluate((element) => element.getBoundingClientRect().right <= window.innerWidth), true);
  await page.setViewportSize({ width: 1360, height: 1000 });
  await dialog.getByRole("button", { name: "完成授权", exact: true }).click();
  await dialog.getByText(/授权完成/).waitFor();
  await dialog.getByRole("button", { name: /^关闭/ }).click();
  assert.equal(count("/complete"), 1);
  assert.equal(count("/cancel"), 0);
  await start("doubaowork");
  await dialog.getByAltText(/官方授权页面/).waitFor();
  await dialog.getByRole("button", { name: /^关闭/ }).click();
  await until(() => count("/cancel") === 1);
  await start("doubaowork");
  await dialog.getByAltText(/官方授权页面/).waitFor();
  await page.reload();
  await until(() => count("/cancel") === 2);
  await accounts();
  await start("loomy");
  await dialog.getByRole("heading", { name: /Loomy/ }).waitFor();
  assert.equal(count("/sms/send"), 0);
  await dialog.getByLabel("手机号", { exact: true }).fill("15555550123");
  await dialog.getByRole("button", { name: "发送验证码（真实短信）", exact: true }).click();
  await dialog.getByText(/短信已发送/).waitFor();
  assert.equal(count("/sms/send"), 1);
  assert.equal(await dialog.getByRole("button", { name: /秒后可重发/ }).isDisabled(), true);
  await dialog.getByLabel("验证码", { exact: true }).fill("123456");
  await dialog.getByRole("button", { name: "验证并入池", exact: true }).click();
  await dialog.getByText(/登录完成/).waitFor();
  assert.equal(count("/sms/verify"), 1);
  assert.equal(events.find((event) => event.path.endsWith("/sms/verify")).body.msgid, "test-message");
  await dialog.getByRole("button", { name: /^关闭/ }).click();
  await start("qoder");
  await page.getByRole("link", { name: "点击打开授权页", exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: "点击打开授权页", exact: true }).getAttribute("href"), "https://auth.example.test/device");
  await page.locator("nav").getByRole("button", { name: /^福利/ }).click();
  // 福利雷达是默认页签：条目带获取方式与真福利判定。
  const radarRow = page.getByRole("row").filter({ hasText: "测试 豆包工作 活动" });
  await radarRow.waitFor();
  assert.equal(await radarRow.getByText("直接白嫖").count(), 1);
  assert.equal(await radarRow.getByText(/真福利 88/).count(), 1);
  // 切到「Token 羊毛」页签仍能进入原有的接入流程。
  await page.getByRole("button", { name: "Token 羊毛", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: "测试 豆包工作 活动" });
  assert.equal(await row.getByPlaceholder(/API Key/).count(), 0);
  await row.getByRole("button").click();
  await dialog.getByAltText(/官方授权页面/).waitFor();
  await dialog.getByRole("button", { name: /^关闭/ }).click();
  await until(() => count("/cancel") === 3);
  await page.getByRole("row").filter({ hasText: "测试 Loomy 活动" }).getByRole("button").click();
  await dialog.getByRole("heading", { name: /Loomy/ }).waitFor();
  assert.equal(count("/sms/send"), 1, "Opening either SMS entry must never send a message automatically");
  await dialog.getByRole("button", { name: /^关闭/ }).click();
  browserAvailable = false;
  const startsBeforeUnavailable = count("/browser/start");
  await accounts();
  await start("doubaowork");
  await dialog.getByRole("alert").filter({ hasText: "服务器未安装浏览器" }).waitFor();
  assert.equal(count("/browser/start"), startsBeforeUnavailable);
  browserAvailable = true;
  await dialog.getByRole("button", { name: "重新打开授权窗口", exact: true }).click();
  await dialog.getByAltText(/官方授权页面/).waitFor();
  await dialog.getByRole("button", { name: /^关闭/ }).click();
  await until(() => count("/cancel") === 4);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, checks: ["account-browser-login", "single-completion", "cancel-cleanup", "reload-cleanup", "sms-explicit-send", "sms-cooldown-and-verification", "device-oauth-preserved", "radar-classification-badges", "deals-browser-entry", "deals-sms-entry", "mobile-dialog-fit", "missing-browser-recovery", "no-browser-errors"], screenshots, realProviderRequests: 0 }, null, 2));
} catch (cause) {
  console.error(JSON.stringify({ page: page?.url(), staticServerErrors: serverErrors }));
  throw cause;
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
