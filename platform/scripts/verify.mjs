// Pre-flight verification: engine binaries, platform bundles and control-plane health.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const failures = [];

function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(label);
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

const engines = join(root, "engines");
const manifestPath = join(engines, "manifest.json");
check("engines/manifest.json exists", existsSync(manifestPath));
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const magpieExe = join(engines, "magpie", "magpie-cli-windows-amd64.exe");
  check("magpie CLI binary", existsSync(magpieExe), manifest.magpie?.version);
  if (existsSync(magpieExe)) {
    check("magpie binary size matches manifest", statSync(magpieExe).size === manifest.magpie?.bytes);
    check("magpie binary sha256 matches manifest", sha256(magpieExe) === manifest.magpie?.sha256);
  }
  const a2aZip = join(engines, "agent2api", "win32", "agent2api-server-windows-amd64.zip");
  const a2aExe = join(engines, "agent2api", "win32", "server", "agent2api-server.exe");
  check("agent2api server package", existsSync(a2aZip), manifest.agent2api?.version);
  check("agent2api binary extracted", existsSync(a2aExe));
  check("agent2api native UI extracted", existsSync(join(engines, "agent2api", "win32", "server", "ui", "index.html")));
  if (existsSync(a2aZip)) {
    check("agent2api package size matches manifest", statSync(a2aZip).size === manifest.agent2api?.bytes);
    check("agent2api package sha256 matches manifest", sha256(a2aZip) === manifest.agent2api?.sha256);
  }
}

check("UI bundle exists", existsSync(join(root, "packages/ui/dist/index.html")), "npm run build:ui");
check("server bundle exists (desktop)", existsSync(join(root, "apps/desktop/dist/server.cjs")), "npm run build:server");

async function probe(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
    return response.ok;
  } catch {
    return false;
  }
}

const port = process.env.PLATFORM_PORT ?? 8480;
if (await probe(`http://127.0.0.1:${port}/api/healthz`)) {
  console.log("PASS  control plane health", `http://127.0.0.1:${port}/api/healthz`);
  const enginesOk = await Promise.all([
    probe(`http://127.0.0.1:3425/api/hello`),
    probe(`http://127.0.0.1:3065/health`),
  ]);
  check("magpie health", enginesOk[0] === true);
  check("agent2api health", enginesOk[1] === true);
} else {
  console.log("SKIP  control plane not running (start it with npm run dev or npm start)");
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nAll checks passed.");
