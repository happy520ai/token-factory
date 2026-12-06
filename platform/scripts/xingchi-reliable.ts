import { readFileSync, appendFileSync, existsSync, renameSync, statSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startReliableGateway } from "../apps/server/src/reliable-gateway.js";

const platform = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const data = process.env.PLATFORM_DATA_DIR ?? join(platform, "data");
const logs = join(data, "logs");
mkdirSync(logs, { recursive: true });
const logFile = join(logs, "xingchi-reliable.log");
const log = (event: Record<string, unknown>) => {
  if (existsSync(logFile) && statSync(logFile).size > 2 * 1024 * 1024) renameSync(logFile, `${logFile}.1`);
  appendFileSync(logFile, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
};
const token = readFileSync(join(data, "zcode-token.txt"), "utf8").trim();
const port = Number(process.env.RELIABLE_PORT ?? 8481);
const upstream = process.env.RELIABLE_UPSTREAM ?? "http://127.0.0.1:8480";
const gateway = await startReliableGateway({ port, upstreamBase: upstream, tokens: [token], log });
log({ event: "started", address: gateway.address, upstream, pid: process.pid, retryLimit: null, textContinuation: true });
console.log(`Reliable Xingchi gateway listening at ${gateway.address}`);
for (const name of ["SIGINT", "SIGTERM"] as const) {
  process.once(name, () => { void gateway.close().finally(() => process.exit(0)); });
}
