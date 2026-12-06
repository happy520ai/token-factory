import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

// Every API is mocked and off-origin requests are blocked. Fixtures are synthetic.
const dist = fileURLToPath(new URL("../packages/ui/dist/", import.meta.url));
assert.ok(existsSync(join(dist, "index.html")), "Build the UI before running this test");
const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
const executablePath = [
  process.env.CODING_HUB_BROWSER_EXECUTABLE, chromium.executablePath(),
  ...roots.flatMap((root) => [join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe")]),
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => path && existsSync(path));
assert.ok(executablePath, "Install Chromium/Chrome/Edge or set CODING_HUB_BROWSER_EXECUTABLE");
const staticErrors = [];
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const path = resolve(dist, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!path.startsWith(resolve(dist) + sep)) { response.writeHead(403).end(); return; }
    const body = await readFile(path);
    const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };
    response.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch (error) {
    staticErrors.push({ url: request.url, code: error.code });
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const EMAIL = "synthetic-user@example.com";
const PASSWORD = "synthetic-password-fixture-not-a-real-secret";
const hash = createHash("sha1").update(PASSWORD).digest("hex").toUpperCase();
const events = [];
const blocked = [];
const browserErrors = [];
const browserConsole = [];
let localReady = true;
let xonEnabled = true;
let emailMode = "partial";
let passwordMode = "matched";
let browser;
let page;
try {
  browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 }, serviceWorkers: "block" });
  page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("console", (message) => browserConsole.push(message.text()));
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) { blocked.push(url.origin); await route.abort(); return; }
    if (!url.pathname.startsWith("/api/")) { await route.continue(); return; }
    const path = url.pathname;
    let body = {};
    try { body = request.postDataJSON() ?? {}; } catch { /* GETs have no body. */ }
    events.push({ path, method: request.method(), url: request.url(), body });
    const json = (data, status = 200) => route.fulfill({ status, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify(data) });
    if (path === "/api/session") return json({ authenticated: true });
    if (path === "/api/status") return json({ engines: [], gateway: { requests: 0, errors: 0, avgMs: 0 }, summaries: { magpie: null, agent2api: null }, accounts: { magpie: 0, agent2api: 0 }, tokens: 0, routes: 0, defaultEngine: "agent2api", readiness: {}, config: { host: "127.0.0.1", port: 0, ports: {} } });
    if (path === "/api/recommendations") return json({ items: [], note: "synthetic fixture", generatedAt: Date.now() });
    if (path === "/api/leak-check/status") return json({
      state: localReady ? "ready" : "unconfigured", configured: localReady, ready: localReady,
      message: localReady ? "合成本地夹具" : "本地库未配置", version: "test", upstream: "synthetic", supportedTypes: ["phone", "email", "id", "qq"],
      gatewayEnabled: false, limits: { maxDepth: 2, maxRecords: 64, queriesPerMinute: 30 }, privacy: { localOnly: true, maskedOnly: true, queryHistory: false },
    });
    if (path === "/api/leak-check/query") {
      assert.equal(request.method(), "POST");
      assert.deepEqual(body, { q: EMAIL, authorized: true });
      return json({ type: "email", queryMasked: "sy***@example.com", matched: false, recordCount: 0, truncated: false, depthReached: 0, fields: {} });
    }
    if (path === "/api/leak-check/online/status") return json({
      providers: [
        { id: "xposedornot", name: "XposedOrNot", enabled: xonEnabled, free: true, requiresKey: false, disclosure: "默认启用；个人低频使用。勾选并授权查询后完整邮箱发送第三方。", documentation: "https://xposedornot.com/api" },
        { id: "leakcheck", name: "LeakCheck Public", enabled: true, free: true, requiresKey: false, disclosure: "发送邮箱 SHA-256 前24位；仍可关联，不是匿名化。", documentation: "https://docs.leakcheck.io/public-api/lookup" },
      ],
      password: { id: "hibp-passwords", name: "HIBP Pwned Passwords", enabled: true, free: true, requiresKey: false, disclosure: "只发送5位哈希前缀，密码本地比对。", documentation: "https://haveibeenpwned.com/API/v3#PwnedPasswords" },
      queriesPerMinute: 10, message: "本地模拟；不是实时数据更新承诺",
    });
    if (path === "/api/leak-check/online/query") {
      assert.equal(request.method(), "POST");
      assert.deepEqual(body, { q: EMAIL, providers: ["leakcheck"], authorized: true, externalConsent: true });
      return json({
        queryMasked: "sy***@example.com", checkedAt: new Date().toISOString(), complete: emailMode !== "partial", matched: emailMode === "partial" ? null : emailMode === "matched",
        sources: [{ provider: "leakcheck", name: "LeakCheck Public", state: emailMode === "partial" ? "error" : emailMode === "matched" ? "matched" : "not-found", breaches: emailMode === "matched" ? [{ name: "SyntheticFixture", date: "2020-01" }] : [], message: emailMode === "partial" ? "免费源限流；未完成查询，不能视为未命中" : "合成夹具结果；未命中不代表安全" }],
        disclaimer: "仅覆盖所选源；未命中不代表没有泄漏，查询时间不是数据更新时间",
      });
    }
    if (path === "/api/leak-check/online/password") {
      assert.equal(request.method(), "POST");
      assert.deepEqual(body, { prefix: hash.slice(0, 5), authorized: true, externalConsent: true });
      const range = passwordMode === "malformed" ? "not-a-valid-range" : passwordMode === "not-found" ? `${"F".repeat(35)}:0` : `${hash.slice(5)}:42\n${"F".repeat(35)}:0`;
      return json({ provider: "hibp-passwords", checkedAt: new Date().toISOString(), range });
    }
    return json({ error: "unmocked local endpoint" }, 404);
  });
  const count = (path) => events.filter((event) => event.path === path).length;
  const openPanel = async () => {
    await page.locator("nav").getByRole("button", { name: /^泄漏自查/ }).click();
    await page.getByRole("heading", { name: "泄漏查询", exact: true }).waitFor();
  };
  const authorized = () => page.getByRole("checkbox", { name: /^我确认本次/ });
  const externalConsent = () => page.getByRole("checkbox", { name: /^我明确同意/ });
  const assertConsentReset = async () => {
    assert.equal(await authorized().isChecked(), false, "authorization was not reset");
    assert.equal(await externalConsent().isChecked(), false, "external consent was not reset");
  };
  const grantConsent = async () => {
    await authorized().check();
    await externalConsent().check();
  };
  const assertNoSensitiveStorage = async () => {
    const stored = await page.evaluate(async () => ({
      local: { ...localStorage }, session: { ...sessionStorage }, state: history.state,
      databases: typeof indexedDB.databases === "function" ? await indexedDB.databases() : [],
      caches: await caches.keys(),
    }));
    const serialized = JSON.stringify(stored);
    for (const value of [EMAIL, PASSWORD, hash, hash.slice(5)]) assert.equal(serialized.includes(value), false, "sensitive content was stored");
    assert.deepEqual(stored.databases, [], "lookup unexpectedly created an IndexedDB database");
    assert.deepEqual(stored.caches, [], "lookup unexpectedly created a cache");
  };
  await page.goto(origin);
  await openPanel();
  assert.equal(count("/api/leak-check/query"), 0);
  assert.equal(count("/api/leak-check/online/status"), 0, "online status loaded before explicit mode selection");
  assert.equal(count("/api/leak-check/online/query"), 0);
  assert.equal(count("/api/leak-check/online/password"), 0);

  // The default local mode still requires its own authorization and works independently.
  const localInput = page.getByRole("textbox", { name: "查询内容", exact: true });
  const localSubmit = page.getByRole("button", { name: "查询", exact: true });
  await localInput.fill(EMAIL);
  assert.equal(await localSubmit.isDisabled(), true);
  await authorized().check();
  await localSubmit.click();
  await page.getByText("未命中记录。注意：查不到不代表安全", { exact: false }).waitFor();
  assert.equal(count("/api/leak-check/query"), 1);

  const online = page.getByRole("button", { name: "免费在线查询", exact: true });
  const local = page.getByRole("button", { name: "本地库查询", exact: true });
  await online.click();
  const source = page.getByRole("checkbox", { name: /^LeakCheck Public/ });
  const xonSource = page.getByRole("checkbox", { name: /^XposedOrNot/ });
  await source.waitFor();
  const emailInput = page.getByRole("textbox", { name: "邮箱", exact: true });
  const emailSubmit = page.getByRole("button", { name: "查询在线服务", exact: true });
  await assertConsentReset();
  assert.equal(await source.isChecked(), false);
  assert.equal(await xonSource.isChecked(), false);
  assert.equal(await xonSource.isEnabled(), true);
  await page.getByText("XposedOrNot（xposedornot · 免费 · 无需密钥 · 已启用）", { exact: true }).waitFor();
  await xonSource.check();
  await assertConsentReset();
  assert.equal(await emailSubmit.isDisabled(), true, "XON selection bypassed per-query consent");
  await xonSource.uncheck();
  assert.equal(count("/api/leak-check/online/query"), 0, "XON enablement triggered an automatic query");
  assert.equal(await emailInput.inputValue(), "");
  assert.equal(await page.getByText("未命中记录。注意：查不到不代表安全", { exact: false }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "Powered by LeakCheck", exact: true }).getAttribute("href"), "https://leakcheck.io");

  // Both consents and an explicitly selected, enabled source are mandatory.
  await emailInput.fill(EMAIL);
  await grantConsent();
  assert.equal(await emailSubmit.isDisabled(), true, "query enabled without a selected source");
  await source.check();
  await assertConsentReset();
  await authorized().check();
  assert.equal(await emailSubmit.isDisabled(), true, "query enabled without external consent");
  await authorized().uncheck();
  await externalConsent().check();
  assert.equal(await emailSubmit.isDisabled(), true, "query enabled without authorization");
  await authorized().check();
  assert.equal(await emailSubmit.isEnabled(), true);
  await emailInput.fill("synthetic-changed@example.com");
  await assertConsentReset();
  await emailInput.fill(EMAIL);
  await grantConsent();
  await source.uncheck();
  await assertConsentReset();
  await source.check();
  assert.equal(count("/api/leak-check/online/query"), 0, "editing or consent triggered an automatic query");
  await grantConsent();
  await emailSubmit.click();
  await page.getByText("结果不完整：", { exact: false }).waitFor();
  await page.getByText("无法给出整体命中结论", { exact: false }).waitFor();
  await page.getByRole("cell", { name: "异常", exact: true }).waitFor();
  assert.equal(await page.getByText("所选在线服务均未命中", { exact: false }).count(), 0, "an incomplete result was shown as not found");
  assert.equal(count("/api/leak-check/online/query"), 1);
  await assertNoSensitiveStorage();

  const screenshots = await mkdtemp(join(tmpdir(), "coding-hub-free-leak-ui-"));
  await page.screenshot({ path: join(screenshots, "free-leak-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(screenshots, "free-leak-mobile.png"), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "mobile document overflows horizontally");

  emailMode = "matched";
  await emailSubmit.click();
  await page.getByText("SyntheticFixture（2020-01）", { exact: true }).waitFor();
  await page.getByText("所选在线服务命中泄漏记录", { exact: false }).waitFor();
  assert.equal(await page.getByText("结果不完整：", { exact: false }).count(), 0);
  emailMode = "not-found";
  await emailSubmit.click();
  await page.getByText("所选在线服务均未命中。注意：查不到不代表安全", { exact: false }).waitFor();
  assert.equal(count("/api/leak-check/online/query"), 3);

  // Switching inner modes resets consent; passwords are hashed and compared in-browser.
  await page.getByRole("button", { name: "密码检查", exact: true }).click();
  await assertConsentReset();
  const passwordInput = page.locator('input[type="password"]');
  const passwordSubmit = page.getByRole("button", { name: "检查密码", exact: true });
  await passwordInput.fill(PASSWORD);
  assert.equal(await passwordSubmit.isDisabled(), true);
  await authorized().check();
  assert.equal(await passwordSubmit.isDisabled(), true, "password check enabled without external consent");
  await authorized().uncheck();
  await externalConsent().check();
  assert.equal(await passwordSubmit.isDisabled(), true, "password check enabled without authorization");
  await authorized().check();
  await passwordInput.fill(`${PASSWORD}-changed`);
  await assertConsentReset();
  await passwordInput.fill(PASSWORD);
  assert.equal(count("/api/leak-check/online/password"), 0, "typing a password triggered a query");
  await grantConsent();
  await passwordSubmit.click();
  await page.getByText("约出现 42 次", { exact: false }).waitFor();
  assert.equal(await passwordInput.inputValue(), "", "password input retained its value after submit");
  assert.equal(count("/api/leak-check/online/password"), 1);
  await assertNoSensitiveStorage();

  passwordMode = "malformed";
  await passwordInput.fill(PASSWORD);
  await assertConsentReset();
  await grantConsent();
  await passwordSubmit.click();
  await page.getByText("密码数据源响应格式异常，不能据此判断密码安全", { exact: true }).waitFor();
  assert.equal(await page.getByText("该密码未出现在返回的泄漏区间中", { exact: false }).count(), 0, "malformed password data was shown as not found");
  passwordMode = "not-found";
  await passwordInput.fill(PASSWORD);
  await grantConsent();
  await passwordSubmit.click();
  await page.getByText("该密码未出现在返回的泄漏区间中。注意：查不到不代表安全", { exact: false }).waitFor();
  assert.equal(count("/api/leak-check/online/password"), 3);
  await passwordInput.fill(PASSWORD);
  await grantConsent();
  await page.getByRole("button", { name: "邮箱查询", exact: true }).click();
  await assertConsentReset();
  await page.getByRole("button", { name: "密码检查", exact: true }).click();
  assert.equal(await passwordInput.inputValue(), "", "password survived a mode switch");
  await passwordInput.fill(PASSWORD);
  await grantConsent();
  await page.getByRole("button", { name: "清空", exact: true }).click();
  await assertConsentReset();
  assert.equal(await passwordInput.inputValue(), "");
  await page.getByRole("button", { name: "邮箱查询", exact: true }).click();
  assert.equal(await emailInput.inputValue(), "");
  assert.equal(await source.isChecked(), false);

  // Outer mode switches unmount the panel and must not carry input or authorization across.
  await emailInput.fill(EMAIL);
  await source.check();
  await grantConsent();
  await local.click();
  await localInput.waitFor();
  assert.equal(await localInput.inputValue(), "");
  assert.equal(await authorized().isChecked(), false);
  assert.equal(await localSubmit.isDisabled(), true);
  localReady = false;
  await page.locator(".panel").filter({ has: page.getByRole("heading", { name: "泄漏查询", exact: true }) }).getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.getByText("本地库未配置", { exact: true }).waitFor();
  await online.click();
  await source.waitFor();
  await assertConsentReset();
  assert.equal(await emailInput.inputValue(), "");
  assert.equal(await source.isChecked(), false);
  assert.equal(await emailSubmit.isDisabled(), true);
  assert.equal(count("/api/leak-check/query"), 1);
  assert.equal(count("/api/leak-check/online/query"), 3);
  assert.equal(count("/api/leak-check/online/password"), 3);

  // An explicit server-side opt-out still renders the source disabled.
  xonEnabled = false;
  await page.locator(".panel").filter({ has: page.getByRole("heading", { name: "在线免费泄漏查询（独立授权）", exact: true }) }).getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.getByText("XposedOrNot（xposedornot · 免费 · 无需密钥 · 未启用）", { exact: true }).waitFor();
  assert.equal(await xonSource.isDisabled(), true);
  assert.equal(await xonSource.isChecked(), false);
  assert.equal(count("/api/leak-check/online/query"), 3);
  await assertNoSensitiveStorage();
  assert.deepEqual(browserErrors, []);
  const outgoing = JSON.stringify(events);
  for (const value of [PASSWORD, hash, hash.slice(5)]) assert.equal(outgoing.includes(value), false, "password, full hash or suffix left the browser");
  for (const value of [EMAIL, PASSWORD, hash, hash.slice(5)]) assert.equal(browserConsole.some((message) => message.includes(value)), false, "sensitive content appeared in the browser console");
  assert.equal(events.some((event) => event.path.startsWith("/api/leak-check/") && new URL(event.url).search), false, "leak-check endpoint used URL parameters");
  for (const value of [EMAIL, PASSWORD, hash, hash.slice(5)]) assert.equal(events.some((event) => decodeURIComponent(event.url).includes(value)), false, "sensitive lookup appeared in a URL");
  assert.deepEqual(blocked, [], "the page attempted an unexpected external request");
  console.log(JSON.stringify({
    ok: true,
    checks: ["no-automatic-query", "independent-local-query", "explicit-online-mode", "dual-consent", "disabled-provider-excluded", "consent-reset-on-edit", "incomplete-not-a-miss", "email-match-and-miss", "password-prefix-only", "password-local-match-and-miss", "malformed-password-response", "password-cleared", "mode-switch-reset", "unconfigured-local-independent", "no-sensitive-storage-console-or-url", "mobile-fit", "no-browser-errors"],
    requests: { local: count("/api/leak-check/query"), email: count("/api/leak-check/online/query"), password: count("/api/leak-check/online/password") },
    screenshots, realProviderRequests: 0, blockedExternalRequests: blocked.length,
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ page: page?.url(), staticErrors, browserErrors }));
  throw error;
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
