// Portable Windows server bundle: control-plane server, UI and engine binaries.
// No Electron, no Docker, no external packaging tool.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

function copyTree(from, to) {
  const stat = statSync(from);
  if (stat.isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) copyTree(join(from, name), join(to, name));
    return;
  }
  copyFileSync(from, to);
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const release = join(root, "apps", "desktop", "release");
const stage = join(release, "server-win-x64");
const zipPath = join(release, "Coding-Hub-server-win-x64.zip");

for (const required of [
  join(root, "apps", "server", "dist", "server.cjs"),
  join(root, "packages", "ui", "dist", "index.html"),
  join(root, "engines", "manifest.json"),
]) {
  if (!existsSync(required)) throw new Error(`missing build input: ${required}`);
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

copyTree(join(root, "apps", "server", "dist", "server.cjs"), join(stage, "server.cjs"));
copyTree(join(root, "packages", "ui", "dist"), join(stage, "ui"));
copyTree(join(root, "engines"), join(stage, "engines"));

writeFileSync(
  join(stage, "start.cmd"),
  [
    "@echo off",
    "setlocal",
    'cd /d "%~dp0"',
    'set "PLATFORM_ROOT=%~dp0"',
    'set "PLATFORM_UI_DIR=%~dp0ui"',
    'set "PLATFORM_ENGINES_DIR=%~dp0engines"',
    'set "PLATFORM_DATA_DIR=%~dp0data"',
    "rem 对外服务时监听 0.0.0.0；只本机使用可改为 127.0.0.1",
    'set "PLATFORM_HOST=0.0.0.0"',
    'set "PLATFORM_PORT=8480"',
    "node server.cjs",
    "",
  ].join("\r\n"),
);

writeFileSync(
  join(stage, "README.txt"),
  [
    "Coding Hub 服务器版（Windows x64）",
    "",
    "需要 Node.js 22.5 或更高版本。双击 start.cmd 启动。",
    "控制台：http://127.0.0.1:8480",
    "管理员 Token：data\\admin-token.txt（首次启动生成）",
    "",
    "数据保存在本目录 data\\ 下；备份时停止服务后整个复制 data\\ 即可。",
    "两个引擎只监听 127.0.0.1，对外只暴露 8480。",
    "首次使用请先在“引擎”页打开原生面板，配置账号/Provider。",
    "",
  ].join("\r\n"),
);

const zip = spawnSync(
  "powershell.exe",
  [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Compress-Archive -LiteralPath '${stage.replace(/'/g, "''")}' -DestinationPath '${zipPath
      .replace(/'/g, "''")}' -CompressionLevel Optimal -Force`,
  ],
  { stdio: "inherit" },
);
if (zip.status !== 0) throw new Error("Compress-Archive failed to create the server ZIP");

console.log(`[server] package  ${(statSync(zipPath).size / 1024 / 1024).toFixed(1)} MB — ${relative(root, zipPath)}`);
