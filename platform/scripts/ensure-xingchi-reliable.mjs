import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.RELIABLE_PORT ?? 8481);
const health = async () => {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) });
    const data = await response.json();
    if (!response.ok || data.service !== "xingchi-reliable-gateway") throw new Error(`Port ${port} belongs to another service`);
    return true;
  } catch (error) {
    if (error.message?.includes("belongs to another")) throw error;
    return false;
  }
};
if (await health()) {
  console.log(`Reliable Xingchi gateway already listening on ${port}`);
} else {
  const log = openSync(join(root, "data", "logs", "xingchi-reliable-launch.log"), "a");
  const child = spawn(process.execPath, ["--import", "tsx", "scripts/xingchi-reliable.ts"], {
    cwd: root, env: process.env, detached: true, windowsHide: true, stdio: ["ignore", log, log],
  });
  child.unref();
  closeSync(log);
  let ready = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (await health()) { ready = true; break; }
  }
  if (!ready) throw new Error("Reliable gateway did not become healthy; see data/logs/xingchi-reliable-launch.log");
  console.log(`Reliable Xingchi gateway ready on ${port}, PID ${child.pid}`);
}
