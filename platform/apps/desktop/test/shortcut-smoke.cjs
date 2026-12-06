// Real packaged Windows smoke: verifies first launch creates a desktop .lnk
// whose target is the actual portable executable.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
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
function psQuote(value) { return `'${value.replace(/'/g, "''")}'`; }
function readShortcut(shortcut) {
  const script = `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psQuote(shortcut)}); $u = [Text.Encoding]::Unicode; Write-Output ([Convert]::ToBase64String($u.GetBytes($s.TargetPath))); Write-Output ([Convert]::ToBase64String($u.GetBytes($s.WorkingDirectory)))`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || "PowerShell could not read shortcut");
  const [targetBase64, workingBase64] = result.stdout.trim().split(/\r?\n/);
  return {
    targetPath: Buffer.from(targetBase64, "base64").toString("utf16le"),
    workingDirectory: Buffer.from(workingBase64, "base64").toString("utf16le"),
  };
}

(async () => {
  const root = path.resolve(__dirname, "../..");
  const executable = path.join(__dirname, "..", "release", "win-unpacked", "Coding Hub", "Coding Hub.exe");
  assert.equal(fs.existsSync(executable), true, `missing packaged executable: ${executable}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "coding-hub-shortcut-smoke-"));
  const data = path.join(work, "data");
  const engines = path.join(work, "empty-engines");
  fs.mkdirSync(engines);
  const [port, magpie, magpieWeb, agent] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const env = { ...process.env, PLATFORM_DATA_DIR: data, PLATFORM_ENGINES_DIR: engines,
    PLATFORM_PORT: String(port), MAGPIE_GATEWAY_PORT: String(magpie),
    MAGPIE_WEB_PORT: String(magpieWeb), AGENT2API_PORT: String(agent) };
  for (const key of ["ELECTRON_RUN_AS_NODE", "PLATFORM_ROOT", "PLATFORM_UI_DIR", "PLATFORM_ADMIN_TOKEN",
    "PLATFORM_MASTER_KEY", "VIBE_API_KEY", "CODING_HUB_PUBLIC_ORIGIN"]) delete env[key];
  let app;
  try {
    app = await _electron.launch({ executablePath: executable, args: [`--user-data-dir=${path.join(work, "profile")}`], env, timeout: 30_000 });
    const page = await app.firstWindow();
    await page.waitForURL(`http://127.0.0.1:${port}/`, { timeout: 95_000 });
    const desktop = await app.evaluate(({ app: electronApp }) => electronApp.getPath("desktop"));
    const shortcut = path.join(desktop, "Coding Hub.lnk");
    assert.equal(fs.existsSync(shortcut), true, `shortcut was not created: ${shortcut}`);
    const link = readShortcut(shortcut);
    assert.equal(path.resolve(link.targetPath), path.resolve(executable));
    assert.equal(path.resolve(link.workingDirectory), path.dirname(path.resolve(executable)));
    await app.close(); app = null;
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/healthz`, { signal: AbortSignal.timeout(2000) }));
    console.log(JSON.stringify({ ok: true, executable, shortcut, targetPath: link.targetPath, workingDirectory: link.workingDirectory }, null, 2));
  } finally {
    if (app) await app.close().catch(() => {});
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
