import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPhanthyCliRuntime, phanthyCliEnvironment } from "../src/phanthy-cli-runtime.js";

const PTY_STUB = `
class StubProcess {
  data = new Set(); exit = new Set(); killed = false; writes = []; resizes = [];
  write(value) { this.writes.push(value); }
  resize(cols, rows) { this.resizes.push({ cols, rows }); }
  kill() { this.killed = true; }
  onData(callback) { this.data.add(callback); return { dispose: () => this.data.delete(callback) }; }
  onExit(callback) { this.exit.add(callback); return { dispose: () => this.exit.delete(callback) }; }
}
module.exports = { spawn(file, args, options) {
  const child = new StubProcess(); child.file=file; child.args=args; child.cwd=options.cwd; child.env=options.env;
  global.__phanthyPtyChild=child; return child;
} };
`;

test("Phanthy runtime pins PCL auth home and strips ambient credentials", () => {
  const env = phanthyCliEnvironment("D:/host/home", "C:/Users/test/.phanthy-code-launcher", "E:/PhanthyWork;D:/PCL", {
    PATH: "C:/Windows", SystemRoot: "C:/Windows", TEMP: "C:/Temp", TMP: "C:/Temp",
    PHANTHY_LAUNCHER_HOME: "C:/Users/test/.phanthy-code-launcher",
    PLATFORM_ADMIN_TOKEN: "platform-secret", AWS_SECRET_ACCESS_KEY: "cloud-secret",
    NODE_OPTIONS: "--inspect", PHANTHY_API_KEY: "upstream-secret",
  });
  assert.equal(env.HOME, "D:/host/home");
  assert.equal(env.USERPROFILE, "D:/host/home");
  assert.equal(env.PHANTHY_LAUNCHER_HOME, "C:/Users/test/.phanthy-code-launcher");
  assert.equal(env.PATH, "E:/PhanthyWork;D:/PCL");
  for (const key of ["PLATFORM_ADMIN_TOKEN", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS", "PHANTHY_API_KEY"]) {
    assert.equal(env[key], undefined, `${key} must not reach PCL`);
  }
});

test("Phanthy runtime reports missing login without reading credentials", async () => {
  const root = mkdtempSync(join(tmpdir(), "phanthy-cli-runtime-"));
  const pcl = join(root, "pcl.js");
  const packageRoot = join(root, "codeo-packages");
  const terminal = join(root, "data", "tools", "ccode-terminal", "node_modules", "@lydell", "node-pty");
  mkdirSync(join(packageRoot, ".bin"), { recursive: true });
  mkdirSync(join(packageRoot, "bun", "bin"), { recursive: true });
  mkdirSync(join(packageRoot, "@phanthy", "phanthy-codeo"), { recursive: true });
  mkdirSync(terminal, { recursive: true });
  writeFileSync(pcl, "// PCL stub");
  writeFileSync(join(packageRoot, ".bin", process.platform === "win32" ? "phanthy-codeo.cmd" : "phanthy-codeo"), "stub");
  writeFileSync(join(packageRoot, "bun", "bin", process.platform === "win32" ? "bun.exe" : "bun"), "stub");
  writeFileSync(join(packageRoot, "@phanthy", "phanthy-codeo", "package.json"), "{}");
  writeFileSync(join(terminal, "package.json"), JSON.stringify({ name: "@lydell/node-pty", main: "index.js" }));
  writeFileSync(join(terminal, "index.js"), PTY_STUB);
  try {
    const runtime = createPhanthyCliRuntime({
      platformRoot: root,
      dataDir: join(root, "data"),
      env: { USERPROFILE: root, PHANTHY_CODE_LAUNCHER_CLI: pcl, PHANTHY_CODEO_PACKAGE_ROOT: packageRoot, PHANTHY_LAUNCHER_HOME: join(root, "pcl-home") },
    });
    const status = await runtime.status();
    assert.equal(status.installed, true);
    assert.equal(status.terminalInstalled, true);
    assert.equal(status.configured, false);
    assert.equal(status.ready, false);
    assert.ok(status.issues.some((issue) => issue.includes("PCL 未登录")));
    await runtime.close?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Phanthy runtime starts PCL in the isolated work directory with bounded environment", async () => {
  const root = mkdtempSync(join(tmpdir(), "phanthy-cli-runtime-"));
  const pcl = join(root, "pcl.js");
  const launcherHome = join(root, "pcl-home");
  const packageRoot = join(root, "codeo-packages");
  const terminal = join(root, "data", "tools", "ccode-terminal", "node_modules", "@lydell", "node-pty");
  mkdirSync(join(packageRoot, ".bin"), { recursive: true }); mkdirSync(join(packageRoot, "bun", "bin"), { recursive: true }); mkdirSync(join(packageRoot, "@phanthy", "phanthy-codeo"), { recursive: true }); mkdirSync(launcherHome, { recursive: true }); mkdirSync(terminal, { recursive: true });
  writeFileSync(pcl, "// PCL stub");
  writeFileSync(join(packageRoot, ".bin", process.platform === "win32" ? "phanthy-codeo.cmd" : "phanthy-codeo"), "stub");
  writeFileSync(join(packageRoot, "bun", "bin", process.platform === "win32" ? "bun.exe" : "bun"), "stub");
  writeFileSync(join(packageRoot, "@phanthy", "phanthy-codeo", "package.json"), "{}");
  writeFileSync(join(launcherHome, "credentials.json"), "{}");
  writeFileSync(join(terminal, "package.json"), JSON.stringify({ name: "@lydell/node-pty", main: "index.js" }));
  writeFileSync(join(terminal, "index.js"), PTY_STUB);
  const globals = globalThis as typeof globalThis & { __phanthyPtyChild?: Record<string, unknown> };
  try {
    const runtime = createPhanthyCliRuntime({
      platformRoot: root,
      dataDir: join(root, "data"),
      env: { USERPROFILE: root, PATH: "C:/Windows", PHANTHY_CODE_LAUNCHER_CLI: pcl, PHANTHY_CODEO_PACKAGE_ROOT: packageRoot, PHANTHY_LAUNCHER_HOME: launcherHome, PLATFORM_ADMIN_TOKEN: "must-not-leak" },
    });
    const status = await runtime.status();
    assert.equal(status.configured, true);
    assert.equal(status.ready, true);
    const session = await runtime.spawn({ cols: 80, rows: 24, mode: "open", owner: "owner-a" });
    const child = globals.__phanthyPtyChild!;
    assert.equal(child.file, process.execPath);
    assert.deepEqual(child.args, [pcl, "phanthy-codeo"]);
    assert.equal(child.cwd, join(status.workspace, "owner-a"));
    assert.equal((child.env as Record<string, string>).PHANTHY_LAUNCHER_HOME, launcherHome);
    assert.equal((child.env as Record<string, string>).PHANTHY_CODE_OAUTH_TOKEN, undefined);
    assert.equal((child.env as Record<string, string>).PHANTHY_CODEO_CONFIG_CONTENT, undefined);
    assert.equal((child.env as Record<string, string>).PLATFORM_ADMIN_TOKEN, undefined);
    assert.deepEqual(session.secrets, []);
    await runtime.spawn({ cols: 80, rows: 24, mode: "open", owner: "owner-b" });
    assert.equal(globals.__phanthyPtyChild!.cwd, join(status.workspace, "owner-b"));
    runtime.close?.();
    assert.equal((child as { killed: boolean }).killed, true);
  } finally {
    globals.__phanthyPtyChild = undefined;
    rmSync(root, { recursive: true, force: true });
  }
});
