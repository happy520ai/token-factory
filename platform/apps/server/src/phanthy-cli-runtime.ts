import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { CCodeProcess, CCodeRuntime, CCodeRuntimeStatus } from "./ccode-runtime.js";
import { CCodeError } from "./ccode.js";

interface PtyModule {
  spawn(file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }): CCodeProcess;
}

export function phanthyCliEnvironment(home: string, launcherHome: string, path: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && /^(systemroot|windir|comspec|pathext|temp|tmp|programfiles|programfiles\(x86\)|programdata|number_of_processors|processor_architecture|https?_proxy|all_proxy|no_proxy)$/i.test(key)) env[key] = value;
  }
  return {
    ...env,
    PATH: path,
    HOME: source.USERPROFILE ?? home,
    USERPROFILE: source.USERPROFILE ?? home,
    APPDATA: source.APPDATA ?? join(home, "AppData", "Roaming"),
    LOCALAPPDATA: source.LOCALAPPDATA ?? join(home, "AppData", "Local"),
    PHANTHY_LAUNCHER_HOME: launcherHome,
    TERM: "xterm-256color",
    NO_COLOR: "1",
  };
}

export function createPhanthyCliRuntime(config: {
  platformRoot: string;
  dataDir: string;
  env?: NodeJS.ProcessEnv;
}): CCodeRuntime {
  const env = config.env ?? process.env;
  const dataHome = join(config.dataDir, "phanthy-cli", "home");
  const workspaceRoot = join(config.dataDir, "phanthy-cli", "work");
  const terminal = join(config.dataDir, "tools", "ccode-terminal");
  const require = createRequire(join(config.platformRoot, "package.json"));
  const pclPath = env.PHANTHY_CODE_LAUNCHER_CLI?.trim()
    || "D:/DevTools/Installs/node_global/node_modules/phanthy-code-launcher/dist/cli.js";
  const defaultPackageRoots = [
    join(config.dataDir, "tools", "phanthy-codeo-cli", "node_modules"),
    join(env.APPDATA ?? "", "npm", "node_modules"),
    "D:/DevTools/Installs/node_global/node_modules",
  ];
  const codeoPackageRoot = env.PHANTHY_CODEO_PACKAGE_ROOT?.trim()
    || defaultPackageRoots.find((candidate) => existsSync(join(candidate, "@phanthy", "phanthy-codeo", "package.json")))
    || defaultPackageRoots[0]!;
  const codeoBin = join(codeoPackageRoot, ".bin");
  const bunBin = join(codeoPackageRoot, "bun", "bin");
  const launcherHome = env.PHANTHY_LAUNCHER_HOME?.trim() || join(env.USERPROFILE ?? "", ".phanthy-code-launcher");
  const credentialsFile = join(launcherHome, "credentials.json");
  const bunExecutable = join(bunBin, process.platform === "win32" ? "bun.exe" : "bun");
  const codeoPackage = join(codeoPackageRoot, "@phanthy", "phanthy-codeo", "package.json");
  const codeoShim = join(codeoBin, process.platform === "win32" ? "phanthy-codeo.cmd" : "phanthy-codeo");
  const login = () => existsSync(credentialsFile);
  let closed = false;
  const processes = new Set<CCodeProcess>();

  const pty = (): PtyModule => {
    const local = createRequire(join(terminal, "package.json"));
    return require(local.resolve("@lydell/node-pty")) as PtyModule;
  };
  const readyState = () => {
    const issues: string[] = [];
    if (!existsSync(pclPath)) issues.push(`未找到官方 PCL：${pclPath}`);
    if (!existsSync(codeoPackage)) issues.push(`未找到官方 Codeo npm 包：${codeoPackage}`);
    if (!existsSync(bunExecutable)) issues.push(`未找到官方 Bun 运行时：${bunExecutable}`);
    if (!existsSync(codeoShim)) issues.push(`PCL 找不到 Codeo 命令：${codeoShim}`);
    if (!login()) issues.push(`PCL 未登录：请在运行 Coding Hub 的同一 Windows 用户下执行 pcl login（凭据路径：${credentialsFile}）`);
    try { pty(); } catch { issues.push("PTY 终端组件未安装"); }
    return { issues };
  };
  const start = (cols: number, rows: number, args: string[], owner?: string): CCodeProcess => {
    if (closed) throw new CCodeError("Phanthy CLI 终端已关闭", 503);
    const { issues } = readyState();
    if (issues.length) throw new CCodeError(issues.join("；"), 503);
    const workspace = owner ? join(workspaceRoot, owner) : workspaceRoot;
    mkdirSync(dataHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const path = [codeoBin, bunBin, dirname(pclPath), env.PATH ?? ""].filter(Boolean).join(process.platform === "win32" ? ";" : ":");
    const childEnv = phanthyCliEnvironment(dataHome, launcherHome, path, env);
    const child = pty().spawn(process.execPath, [pclPath, "phanthy-codeo", ...args], {
      name: "xterm-256color", cols, rows, cwd: resolve(workspace), env: childEnv,
    });
    processes.add(child);
    child.onExit(() => processes.delete(child));
    return child;
  };

  return {
    ownerWorkspace: true,
    async status(): Promise<CCodeRuntimeStatus> {
      const { issues } = readyState();
      return {
        version: "PCL 0.4.4 / Codeo 0.2.21 / Bun 1.3.14",
        model: "Phanthy 原生模型菜单",
        installed: existsSync(pclPath) && existsSync(codeoPackage) && existsSync(bunExecutable) && existsSync(codeoShim),
        terminalInstalled: (() => { try { pty(); return true; } catch { return false; } })(),
        configured: login(),
        managedAccount: login() ? { id: "pcl-local", label: "官方 PCL 本机授权" } : null,
        ready: !closed && issues.length === 0,
        issues,
        home: dataHome,
        workspace: workspaceRoot,
      };
    },
    async connect(): Promise<void> {
      if (!login()) throw new CCodeError("PCL 未登录；请在运行 Coding Hub 的同一 Windows 用户下执行 pcl login", 409);
    },
    async spawn(options) {
      const child = start(options.cols, options.rows, [], options.owner);
      return { process: child, secrets: [] };
    },
    close() {
      closed = true;
      for (const child of processes) { try { child.kill(); } catch { /* already exited */ } }
      processes.clear();
    },
  };
}
