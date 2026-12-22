import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AcpLaunchSpec } from "./acp-host.js";

export interface PhanthyAcpLauncher {
  launch(owner: string, input: { workspace: string }): AcpLaunchSpec;
  cliPath: string;
  phanthyHome: string;
  launcherHome: string;
  isConfigured(): boolean;
}

function findPcl(env: NodeJS.ProcessEnv): string {
  const explicit = env.PHANTHY_CODE_LAUNCHER_CLI?.trim();
  if (explicit) return explicit;
  const candidates = [
    join(env.APPDATA ?? "", "npm", "node_modules", "phanthy-code-launcher", "dist", "cli.js"),
    "D:/DevTools/Installs/node_global/node_modules/phanthy-code-launcher/dist/cli.js",
  ];
  return candidates.find((path) => existsSync(path)) ?? candidates[0]!;
}

function findPhanthyHome(env: NodeJS.ProcessEnv): string {
  const explicit = env.PHANTHY_WORK_HOME?.trim();
  if (explicit) return explicit;
  const candidates = ["E:/PhanthyWork", join(env.USERPROFILE ?? "", ".bun", "bin")];
  return candidates.find((path) => existsSync(join(path, "phanthy-codeo.exe"))) ?? candidates[0]!;
}

export function createPhanthyAcpLauncher(env: NodeJS.ProcessEnv): PhanthyAcpLauncher {
  const cliPath = findPcl(env);
  const phanthyHome = findPhanthyHome(env);
  const launcherHome = env.PHANTHY_LAUNCHER_HOME?.trim() || join(env.USERPROFILE ?? "", ".phanthy-code-launcher");
  const credentialPath = join(launcherHome, "credentials.json");
  return {
    cliPath,
    phanthyHome,
    launcherHome,
    isConfigured() {
      return existsSync(cliPath) && existsSync(join(phanthyHome, "phanthy-codeo.exe")) && existsSync(credentialPath);
    },
    launch(_owner, input) {
      if (!existsSync(cliPath)) {
        throw new Error(`Phanthy Code Launcher 不存在：${cliPath}（设置 PHANTHY_CODE_LAUNCHER_CLI 指定 PCL dist/cli.js）`);
      }
      if (!existsSync(join(phanthyHome, "phanthy-codeo.exe"))) {
        throw new Error(`官方 Phanthy Code CLI 不存在：${join(phanthyHome, "phanthy-codeo.exe")}（设置 PHANTHY_WORK_HOME 指定安装目录）`);
      }
      if (!existsSync(credentialPath)) throw new Error(`官方 PCL 尚未登录：${credentialPath}（请先运行 pcl login 完成授权）`);
      const pathEntries = [phanthyHome, dirname(cliPath), env.PATH ?? ""].filter(Boolean);
      return {
        command: process.execPath,
        args: [cliPath, "phanthy-codeo", "acp", "--cwd", input.workspace],
        cwd: input.workspace,
        env: {
          PATH: pathEntries.join(process.platform === "win32" ? ";" : ":"),
          PHANTHY_LAUNCHER_HOME: launcherHome,
        },
      };
    },
  };
}
