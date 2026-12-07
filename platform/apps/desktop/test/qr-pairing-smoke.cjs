// 手机扫码登录的桌面端到端 smoke。
//
// 覆盖「接线」这一层：登录页是否真的出现扫码入口，以及服务端是否真的能签发
// 二维码。手机那一半（真机扫描）无法自动化，所以这里止步于「二维码已生成」，
// 不伪造批准——批准后的会话交换由 apps/server/test/pairing.test.ts 覆盖。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");

(async () => {
  const executable = path.join(__dirname, "..", "release", "win-unpacked", "Coding Hub", "Coding Hub.exe");
  assert.equal(fs.existsSync(executable), true, `missing packaged executable: ${executable}`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "coding-hub-qr-pairing-smoke-"));
  const data = path.join(work, "data");
  const engines = path.join(work, "empty-engines");
  fs.mkdirSync(engines, { recursive: true });
  const env = { ...process.env, PLATFORM_DATA_DIR: data, PLATFORM_ENGINES_DIR: engines, PLATFORM_PAIRING: "1" };
  for (const key of ["ELECTRON_RUN_AS_NODE", "PLATFORM_ROOT", "PLATFORM_UI_DIR", "PLATFORM_PORT",
    "MAGPIE_GATEWAY_PORT", "MAGPIE_WEB_PORT", "AGENT2API_PORT", "PLATFORM_ADMIN_TOKEN",
    "PLATFORM_MASTER_KEY", "VIBE_API_KEY", "CODING_HUB_PUBLIC_ORIGIN"]) delete env[key];

  let app;
  try {
    app = await _electron.launch({
      executablePath: executable,
      args: [`--user-data-dir=${path.join(work, "profile")}`],
      env,
      timeout: 30_000,
    });
    const page = await app.firstWindow();
    await page.waitForURL(/http:\/\/127\.0\.0\.1:\d+\//, { timeout: 95_000 });
    const origin = new URL(page.url()).origin;

    // 全新数据目录 → 没有会话 → 必须停在登录卡片。
    await page.getByLabel("管理员 Token").waitFor({ timeout: 60_000 });
    const scanButton = page.getByRole("button", { name: "用手机扫码登录", exact: true });
    await scanButton.waitFor();
    assert.equal(await scanButton.isVisible(), true);

    // 点开后由真实服务端签发二维码（同一会话，走 pre-auth 的 /api/pairing/start）。
    await scanButton.click();
    const qr = page.getByRole("img", { name: /配对二维码/ });
    await qr.waitFor({ timeout: 30_000 });
    const src = await qr.getAttribute("src");
    assert.ok(src && src.startsWith("data:image/png;base64,"), "二维码应为内联 PNG");
    assert.ok((await qr.getAttribute("alt")).includes("127.0.0.1"), "地址应带出本机局域网 IP");

    // 服务端视角复核一次，避免只看前端自说自话。
    const started = await page.evaluate(async () => {
      const response = await fetch("/api/pairing/start", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    });
    assert.equal(started.status, 200, JSON.stringify(started));
    assert.equal(started.body.first, true, "新实例首次必须走首次绑定");
    assert.ok(Array.isArray(started.body.options) && started.body.options.length >= 1);

    // 未登录也要能轮询（pre-auth），但不能读设备台账（需要管理员）。
    const gated = await page.evaluate(async (id) => {
      const poll = await fetch("/api/pairing/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
      const devices = await fetch("/api/pairing/devices");
      return { poll: poll.status, devices: devices.status };
    }, started.body.id);
    // 第二次 start 会顶掉上一次的 owner cookie，旧 challenge 因此失效（410）。
    assert.ok([200, 410].includes(gated.poll), `poll 应放行或 410，实际 ${gated.poll}`);
    assert.equal(gated.devices, 401, "设备台账必须要求管理员");

    console.log(JSON.stringify({
      ok: true,
      origin,
      checks: [
        "login-screen-visible",
        "qr-button-present",
        "qr-image-issued",
        "pairing-start-pre-auth",
        "devices-require-admin",
      ],
      realPhoneScans: 0,
    }, null, 2));
    await app.close();
    app = null;
  } finally {
    if (app) await app.close().catch(() => {});
    fs.rmSync(work, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
