import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

/**
 * Boot guard for the ModelBest OCR proxy on 8795.
 *
 * The proxy lives outside this repo (its keys are in D:\密钥\modelbest-pool) and
 * nothing else starts it, so after every reboot pool/modelbest-ocr-jev and
 * pool/MiniCPM5-2B answer 502 with "tcp connect 10061: connection refused"
 * until someone starts it by hand. It forces stream=false and rewrites SSE,
 * which the ModelBest endpoint needs; see the proxy source for details.
 *
 * Idempotent: if something already listens on the port we leave it alone.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.MODELBEST_POOL_PORT ?? 8795);
const poolDir = process.env.MODELBEST_POOL_DIR ?? "D:\\密钥\\modelbest-pool";

const listening = () =>
  new Promise((done) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (value) => {
      socket.destroy();
      done(value);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });

if (await listening()) {
  console.log(`ModelBest proxy already listening on ${port}`);
} else {
  const log = openSync(join(root, "data", "logs", "modelbest-8795-launch.log"), "a");
  const child = spawn(process.execPath, ["proxy.mjs"], {
    cwd: poolDir,
    env: process.env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", log, log],
  });
  child.unref();
  closeSync(log);
  let ready = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((done) => setTimeout(done, 500));
    if (await listening()) {
      ready = true;
      break;
    }
  }
  if (!ready) throw new Error(`ModelBest proxy did not listen on ${port}; see data/logs/modelbest-8795-launch.log`);
  console.log(`ModelBest proxy ready on ${port}, PID ${child.pid}`);
}
