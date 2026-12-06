import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

// All HTTP APIs and WebSockets use synthetic fixtures. No CLI, keys or upstream calls.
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
const events = [], sockets = [], blocked = [], errors = [];
const sessions = [];
let ticketSequence = 0;
let configured = false;
let browser;
let page;
const until = async (predicate) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await sleep(50);
  }
  assert.fail("Timed out waiting for CCode browser event");
};
const count = (suffix) => events.filter((event) => event.path.endsWith(suffix)).length;
try {
  browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 } });
  page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.on("pageerror", (error) => errors.push(error.message));
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) { blocked.push(url.origin); await route.abort(); return; }
    if (!url.pathname.startsWith("/api/")) { await route.continue(); return; }
    const path = url.pathname;
    let body = {};
    try { body = request.postDataJSON() ?? {}; } catch { /* GET and DELETE have no body. */ }
    events.push({ path, method: request.method(), body });
    const json = (data, status = 200) => route.fulfill({ status, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify(data) });
    if (path === "/api/session") return json({ authenticated: true });
    if (path === "/api/status") return json({ engines: [], gateway: { requests: 0, errors: 0, avgMs: 0 }, summaries: { magpie: null, agent2api: null }, accounts: { magpie: 0, agent2api: 0 }, tokens: 0, routes: 0, defaultEngine: "agent2api", readiness: {}, config: { host: "127.0.0.1", port: 0, ports: {} } });
    if (path === "/api/ccode/status") return json({
      version: "1.12.2", model: "ccodepro/deepseek-v4.1-flash-free", installed: true, terminalInstalled: true,
      configured, managedAccount: configured ? { id: "synthetic-account", label: "本地合成账号" } : null,
      ready: configured, issues: configured ? [] : ["合成夹具：尚未连接"], home: "synthetic/home", workspace: "synthetic/work",
      sessions, limits: { maxSessions: 3, idleMinutes: 30 },
    });
    if (path === "/api/ccode/connect") {
      assert.equal(request.method(), "POST");
      assert.deepEqual(body, {});
      configured = true;
      return json({ ok: true });
    }
    if (path === "/api/ccode/sessions" && request.method() === "POST") {
      assert.deepEqual(body, { cols: 80, rows: 24, title: "本地终端夹具", mode: "connect" });
      const session = { id: "s".repeat(32), title: body.title, status: "running", createdAt: Date.now(), lastActivityAt: Date.now(), exitCode: null, cols: body.cols, rows: body.rows };
      sessions.push(session);
      return json(session, 201);
    }
    if (path === `/api/ccode/sessions/${sessions[0]?.id}/ticket`) {
      assert.equal(request.method(), "POST");
      assert.deepEqual(body, {});
      return json({ ticket: `synthetic-ticket-${++ticketSequence}`, expiresAt: Date.now() + 30_000 });
    }
    if (path === `/api/ccode/sessions/${sessions[0]?.id}` && request.method() === "DELETE") {
      sessions[0].status = "exited";
      sessions[0].exitCode = 0;
      return json({ ok: true });
    }
    return json({ error: `Unmocked local endpoint: ${path}` }, 404);
  });
  await context.routeWebSocket("**/*", (socket) => {
    const url = new URL(socket.url());
    if (url.origin !== origin.replace("http:", "ws:")) { blocked.push(url.origin); socket.close(); return; }
    assert.equal(url.pathname, `/api/ccode/sessions/${sessions[0]?.id}/terminal`);
    assert.equal(url.searchParams.get("ticket"), `synthetic-ticket-${ticketSequence}`);
    const connection = { socket, messages: [], closed: false };
    socket.onMessage((message) => connection.messages.push(JSON.parse(String(message))));
    socket.onClose(() => { connection.closed = true; });
    sockets.push(connection);
  });
  const ready = (connection) => {
    connection.socket.send(JSON.stringify({ type: "ready", session: sessions[0] }));
    connection.socket.send(JSON.stringify({ type: "output", data: "SYNTHETIC_REPLAY\r\n" }));
  };
  const terminalText = () => page.locator(".ccode-term-host .xterm-screen").innerText();
  const input = () => page.locator(".ccode-term-host .xterm-helper-textarea");

  await page.goto(`${origin}/#ccode`);
  await page.getByRole("heading", { name: "托管账号", exact: true }).waitFor();
  await until(() => count("/ccode/status") > 0);
  assert.equal(count("/ccode/connect"), 0, "mount must not connect an account");
  assert.equal(count("/ccode/sessions"), 0, "mount must not spawn the CLI");
  assert.equal(sockets.length, 0);
  const create = page.getByRole("button", { name: "创建会话", exact: true });
  assert.equal(await create.isEnabled(), false, "open mode needs a configured account");
  await page.getByLabel("启动模式").selectOption("connect");
  assert.equal(await create.isEnabled(), true, "initial trust must be possible before account setup");
  await page.getByRole("button", { name: "连接托管账号", exact: true }).click();
  await page.getByText("托管账号已连接，可以创建会话了。", { exact: true }).waitFor();
  assert.equal(count("/ccode/connect"), 1);
  await page.getByLabel("会话名称").fill("本地终端夹具");
  await create.click();
  await until(() => sockets.length === 1);
  await input().focus();
  await page.keyboard.type("before-ready");
  assert.equal(sockets[0].messages.some((message) => message.type === "input"), false);
  ready(sockets[0]);
  await until(async () => (await terminalText()).includes("SYNTHETIC_REPLAY"));
  await input().focus();
  await page.keyboard.type("hello");
  await until(() => sockets[0].messages.filter((message) => message.type === "input").map((message) => message.data).join("") === "hello");
  await until(() => sockets[0].messages.some((message) => message.type === "resize"));
  for (const message of sockets[0].messages.filter((message) => message.type === "resize")) {
    assert.ok(message.cols >= 20 && message.cols <= 300 && message.rows >= 5 && message.rows <= 120);
  }
  const screenshots = await mkdtemp(join(tmpdir(), "coding-hub-ccode-ui-"));
  await page.screenshot({ path: join(screenshots, "ccode-terminal-desktop.png"), fullPage: true });

  sockets[0].socket.close({ code: 1001, reason: "synthetic disconnect" });
  await page.getByRole("button", { name: "重连", exact: true }).waitFor();
  const beforeReconnect = sockets[0].messages.length;
  await input().focus();
  await page.keyboard.type("offline");
  assert.equal(sockets[0].messages.length, beforeReconnect);
  await page.getByRole("button", { name: "重连", exact: true }).click();
  await until(() => sockets.length === 2);
  assert.equal(ticketSequence, 2, "reconnect must acquire a fresh one-time ticket");
  await input().focus();
  await page.keyboard.type("before-second-ready");
  assert.equal(sockets[1].messages.some((message) => message.type === "input"), false);
  ready(sockets[1]);
  await until(async () => (await terminalText()).includes("SYNTHETIC_REPLAY"));
  assert.equal((await terminalText()).split("SYNTHETIC_REPLAY").length - 1, 1, "replay must replace, not duplicate, the previous terminal contents");
  await page.getByRole("button", { name: "关闭视图", exact: true }).click();
  await until(() => sockets[1].closed);
  assert.equal(events.filter((event) => event.method === "DELETE").length, 0, "closing the view must not kill its server session");

  await page.getByRole("button", { name: "打开终端", exact: true }).click();
  await until(() => sockets.length === 3);
  sessions[0].status = "exited";
  ready(sockets[2]);
  sockets[2].socket.send(JSON.stringify({ type: "exit", exitCode: null }));
  await page.locator(".ccode-terminal").getByText(/已结束/).waitFor();
  assert.equal(await page.getByRole("button", { name: "重连", exact: true }).count(), 0, "null exit code is still a real exit");
  assert.equal(await page.getByRole("button", { name: "结束会话", exact: true }).count(), 0);
  const beforeReadonly = sockets[2].messages.length;
  await input().focus();
  await page.keyboard.type("readonly");
  assert.equal(sockets[2].messages.length, beforeReadonly);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(screenshots, "ccode-terminal-mobile.png"), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "terminal must not overflow the mobile viewport");
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(staticErrors, []);
  console.log(JSON.stringify({ ok: true, syntheticOnly: true, checks: ["explicit-side-effects", "initial-connect-mode", "ready-input-gating", "input-resize", "fresh-ticket-reconnect", "replay-no-duplication", "close-view-keeps-session", "null-exit-readonly", "mobile-layout"], tickets: ticketSequence, screenshots }, null, 2));
} catch (error) {
  if (page) console.error("CCode UI failure:", (await page.locator("body").innerText().catch(() => "")).slice(-3000));
  throw error;
} finally {
  if (browser) await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
