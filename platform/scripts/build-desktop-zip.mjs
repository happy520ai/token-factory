// Minimal, dependency-free desktop packaging.
// Electron's standard directory layout is sufficient here and avoids downloading
// the separate app-builder/rcedit toolchain. The result is a portable ZIP.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// fs.cpSync on this Node/Windows combination aborts the process while copying
// Electron's 249 MB executable. A plain recursive copy is predictable here.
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
const desktop = join(root, "apps", "desktop");
const release = process.env.DESKTOP_RELEASE_DIR
  ? resolve(process.env.DESKTOP_RELEASE_DIR)
  : join(desktop, "release");
const stage = join(release, "win-unpacked", "Coding Hub");
const electronDir = join(root, "node_modules", "electron", "dist");
const electronVersion = JSON.parse(readFileSync(join(root, "node_modules", "electron", "package.json"), "utf8")).version;

for (const required of [
  join(electronDir, "electron.exe"),
  join(desktop, "dist", "server.cjs"),
  join(root, "packages", "ui", "dist", "index.html"),
  join(root, "engines", "manifest.json"),
]) {
  if (!existsSync(required)) throw new Error(`missing build input: ${required}`);
}

rmSync(join(release, "win-unpacked"), { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

copyTree(electronDir, stage, { recursive: true });
rmSync(join(stage, "default_app.asar"), { force: true });

const appDir = join(stage, "resources", "app");
mkdirSync(appDir, { recursive: true });
for (const name of ["main.js", "loading.html", "package.json"]) {
  copyTree(join(desktop, name), join(appDir, name));
}
copyTree(join(desktop, "dist"), join(appDir, "dist"), { recursive: true });

const platformDir = join(stage, "resources", "platform");
mkdirSync(platformDir, { recursive: true });
copyTree(join(desktop, "dist", "server.cjs"), join(platformDir, "server.cjs"));
copyTree(join(root, "packages", "ui", "dist"), join(platformDir, "ui"), { recursive: true });
copyTree(join(root, "engines"), join(platformDir, "engines"), { recursive: true });

const electronExe = join(stage, "electron.exe");
const appExe = join(stage, "Coding Hub.exe");
copyTree(electronExe, appExe);
rmSync(electronExe);

const zipPath = join(release, `Coding-Hub-win-x64-${electronVersion}.zip`);
rmSync(zipPath, { force: true });
const psQuote = (value) => `'${value.replace(/'/g, "''")}'`;
const zip = spawnSync(
  "powershell.exe",
  [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Compress-Archive -LiteralPath ${psQuote(stage)} -DestinationPath ${psQuote(zipPath)} -CompressionLevel Optimal -Force`,
  ],
  { stdio: "inherit" },
);
if (zip.status !== 0) throw new Error("Compress-Archive failed to create the desktop ZIP");

function size(path) {
  let total = 0;
  const stack = [path];
  while (stack.length) {
    const current = stack.pop();
    const stat = statSync(current);
    if (stat.isDirectory()) stack.push(...readdirSync(current).map((name) => join(current, name)));
    else total += stat.size;
  }
  return total;
}
console.log(`[desktop] Electron ${electronVersion}`);
console.log(`[desktop] package  ${human(size(stage))}`);
console.log(`[desktop] archive  ${human(statSync(zipPath).size)} — ${relative(root, zipPath)}`);

function human(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
