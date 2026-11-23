// Local dev: run the control plane server and the Vite dev UI together.
// UI dev server proxies /api and /gw to the control plane on :8480.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const processes = [];
let stopping = false;

function run(name, command, args, env) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    shell: process.platform === "win32",
    stdio: "inherit",
  });
  child.on("exit", (code) => {
    console.log(`[${name}] exited with code ${code}`);
    if (!stopping) stopAll(code);
  });
  processes.push(child);
  return child;
}

function stopAll(code = 0) {
  stopping = true;
  for (const child of processes) {
    if (child.killed) continue;
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { shell: true });
    } else {
      child.kill("SIGTERM");
    }
  }
  process.exit(code);
}

process.on("SIGINT", () => stopAll());
process.on("SIGTERM", () => stopAll());

console.log(`[dev] control plane  http://127.0.0.1:${process.env.PLATFORM_PORT ?? 8480}`);
console.log("[dev] web UI dev    http://127.0.0.1:5173");
run("server", "npm", ["--workspace", "@coding-hub/server", "run", "start"], {});
run("ui", "npm", ["--workspace", "@coding-hub/ui", "run", "dev", "--", "--host", "127.0.0.1"], {});
