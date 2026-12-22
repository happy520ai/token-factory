import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPhanthyAcpLauncher } from "../src/phanthy-acp-launch.js";

test("Phanthy ACP launcher runs official Codeo ACP through PCL", () => {
  const root = mkdtempSync(join(tmpdir(), "phanthy-acp-launch-"));
  const pclDir = join(root, "pcl");
  const pcl = join(pclDir, "cli.js");
  const home = join(root, "phanthy");
  const codeo = join(home, process.platform === "win32" ? "phanthy-codeo.exe" : "phanthy-codeo");
  mkdirSync(pclDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(pcl, "stub");
  writeFileSync(codeo, "stub");
  const launcherHome = join(root, "pcl-home");
  mkdirSync(launcherHome, { recursive: true });
  writeFileSync(join(launcherHome, "credentials.json"), "{}");
  try {
    const launcher = createPhanthyAcpLauncher({
      PHANTHY_CODE_LAUNCHER_CLI: pcl,
      PHANTHY_WORK_HOME: home,
      PHANTHY_LAUNCHER_HOME: launcherHome,
      PHANTHY_API_KEY: "must-not-be-injected",
    });
    assert.equal(launcher.isConfigured(), true);
    const workspace = join(root, "workspace");
    const spec = launcher.launch("owner", { workspace });
    assert.equal(launcher.cliPath, pcl);
    assert.equal(launcher.phanthyHome, home);
    assert.equal(spec.command, process.execPath);
    assert.deepEqual(spec.args, [pcl, "phanthy-codeo", "acp", "--cwd", workspace]);
    assert.equal(spec.cwd, workspace);
    assert.equal(spec.env.PHANTHY_LAUNCHER_HOME, launcherHome);
    assert.ok(spec.env.PATH?.startsWith(`${home}${process.platform === "win32" ? ";" : ":"}`));
    assert.equal(spec.env.PHANTHY_API_KEY, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Phanthy ACP launcher requires a PCL login marker without reading its contents", () => {
  const root = mkdtempSync(join(tmpdir(), "phanthy-acp-auth-"));
  const pcl = join(root, "cli.js");
  const codeo = join(root, process.platform === "win32" ? "phanthy-codeo.exe" : "phanthy-codeo");
  writeFileSync(pcl, "stub");
  writeFileSync(codeo, "stub");
  try {
    const launcher = createPhanthyAcpLauncher({
      PHANTHY_CODE_LAUNCHER_CLI: pcl,
      PHANTHY_WORK_HOME: root,
      PHANTHY_LAUNCHER_HOME: join(root, "no-login"),
    });
    assert.equal(launcher.isConfigured(), false);
    assert.throws(() => launcher.launch("owner", { workspace: root }), /官方 PCL 尚未登录/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Phanthy ACP launcher reports missing PCL or official Codeo", () => {
  const missingPcl = createPhanthyAcpLauncher({ PHANTHY_CODE_LAUNCHER_CLI: join(tmpdir(), "missing-pcl.js") });
  assert.throws(() => missingPcl.launch("owner", { workspace: tmpdir() }), /Phanthy Code Launcher 不存在/);

  const root = mkdtempSync(join(tmpdir(), "phanthy-acp-missing-codeo-"));
  const pcl = join(root, "cli.js");
  writeFileSync(pcl, "stub");
  try {
    const missingCodeo = createPhanthyAcpLauncher({ PHANTHY_CODE_LAUNCHER_CLI: pcl, PHANTHY_WORK_HOME: root });
    assert.equal(missingCodeo.isConfigured(), false);
    assert.throws(() => missingCodeo.launch("owner", { workspace: root }), /官方 Phanthy Code CLI 不存在/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
