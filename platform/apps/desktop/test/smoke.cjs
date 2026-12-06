// Real Electron smoke: isolated data/engine directories and ephemeral ports.
// Requires build:server + build:ui. Never reads existing account credentials.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { _electron } = require("playwright-core");

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "coding-hub-desktop-smoke-"));
  const desktop = path.resolve(__dirname, "..");
  const data = path.join(work, "data");
  const engines = path.join(work, "empty-engines");
  fs.mkdirSync(engines);
  const [port, magpie, magpieWeb, agent] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  assert.equal(new Set([port, magpie, magpieWeb, agent]).size, 4);
  const env = { ...process.env, PLATFORM_DATA_DIR: data, PLATFORM_ENGINES_DIR: engines,
    PLATFORM_PORT: String(port), MAGPIE_GATEWAY_PORT: String(magpie),
    MAGPIE_WEB_PORT: String(magpieWeb), AGENT2API_PORT: String(agent) };
  // Do not inherit a developer's production auth, path or optional CLI settings.
  for (const key of ["ELECTRON_RUN_AS_NODE", "PLATFORM_ROOT", "PLATFORM_UI_DIR", "PLATFORM_ADMIN_TOKEN",
    "PLATFORM_MASTER_KEY", "VIBE_API_KEY", "CODING_HUB_PUBLIC_ORIGIN"]) delete env[key];
  let app;
  try {
    app = await _electron.launch({ args: [`--user-data-dir=${path.join(work, "profile")}`, desktop], env, timeout: 30_000 });
    const page = await app.firstWindow();
    await page.waitForURL(`http://127.0.0.1:${port}/`, { timeout: 95_000 });
    await page.getByPlaceholder("cp_admin_…").waitFor();
    await page.screenshot({ path: path.join(work, "login.png") });
    await page.getByPlaceholder("cp_admin_…").fill(fs.readFileSync(path.join(data, "admin-token.txt"), "utf8").trim());
    await page.getByRole("button", { name: "进入控制台" }).click();
    await page.getByPlaceholder("cp_admin_…").waitFor({ state: "detached" });
    await page.getByRole("heading", { name: "每一次调用，尽在掌握。", exact: true }).waitFor({ timeout: 30_000 });
    await page.screenshot({ path: path.join(work, "overview.png"), fullPage: true });
    await page.getByRole("button", { name: "打开快速跳转" }).click();
    await page.getByRole("dialog", { name: "快速跳转" }).waitFor();
    await page.screenshot({ path: path.join(work, "command-palette.png") });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "收起侧栏" }).click();
    assert.equal(await page.locator(".shell").evaluate((element) => element.classList.contains("sidebar-collapsed")), true);
    await page.screenshot({ path: path.join(work, "sidebar-collapsed.png"), fullPage: true });
    await page.getByRole("button", { name: "展开侧栏" }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("heading", { name: "运行路径", exact: true }).waitFor({ timeout: 30_000 });
    await page.screenshot({ path: path.join(work, "settings.png"), fullPage: true });
    const menu = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.map((item) => item.label));
    assert.deepEqual(menu, ["应用", "编辑", "视图"]);
    const health = await fetch(`http://127.0.0.1:${port}/api/healthz`);
    assert.equal(health.ok, true);
    await app.close(); app = null;
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/healthz`, { signal: AbortSignal.timeout(2000) }));
    console.log(JSON.stringify({ ok: true, artifacts: work, checks: ["real window", "owned-child readiness", "login", "overview visual", "command palette", "collapsible sidebar", "settings navigation", "desktop menu", "server stops on close"] }, null, 2));
  } finally {
    if (app) await app.close().catch(() => {});
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
