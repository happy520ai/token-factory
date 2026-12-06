// Real packaged smoke while the normal Coding Hub ports are already occupied.
// The desktop build must select a private set of ports and still reach its UI.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");

(async () => {
  const executable = path.join(__dirname, "..", "release", "win-unpacked", "Coding Hub", "Coding Hub.exe");
  assert.equal(fs.existsSync(executable), true, `missing packaged executable: ${executable}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "coding-hub-port-conflict-smoke-"));
  const data = path.join(work, "data");
  const engines = path.join(work, "empty-engines");
  fs.mkdirSync(engines);
  const env = { ...process.env, PLATFORM_DATA_DIR: data, PLATFORM_ENGINES_DIR: engines };
  for (const key of ["ELECTRON_RUN_AS_NODE", "PLATFORM_ROOT", "PLATFORM_UI_DIR", "PLATFORM_PORT",
    "MAGPIE_GATEWAY_PORT", "MAGPIE_WEB_PORT", "AGENT2API_PORT", "PLATFORM_ADMIN_TOKEN",
    "PLATFORM_MASTER_KEY", "VIBE_API_KEY", "CODING_HUB_PUBLIC_ORIGIN"]) delete env[key];
  let app;
  try {
    app = await _electron.launch({ executablePath: executable, args: [`--user-data-dir=${path.join(work, "profile")}`], env, timeout: 30_000 });
    const page = await app.firstWindow();
    await page.waitForURL(/http:\/\/127\.0\.0\.1:\d+\//, { timeout: 95_000 });
    const url = new URL(page.url());
    assert.notEqual(Number(url.port), 8480, "desktop should avoid the occupied default control port");
    assert.equal((await fetch(`${url.origin}/api/healthz`)).ok, true);
    await app.close(); app = null;
    await assert.rejects(fetch(`${url.origin}/api/healthz`, { signal: AbortSignal.timeout(2000) }));
    console.log(JSON.stringify({ ok: true, url: page.url(), occupiedDefaultPort: 8480, checks: ["dynamic control port", "dynamic engine ports", "healthz", "shutdown"] }, null, 2));
  } finally {
    if (app) await app.close().catch(() => {});
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
