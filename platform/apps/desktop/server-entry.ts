import { startServer } from "../server/src/app.js";

const parentPort = (process as unknown as {
  parentPort?: {
    on(event: "message", listener: (message: { data?: { type?: string } }) => void): void;
    postMessage(message: { type: string; url: string }): void;
  };
}).parentPort;

// Register before startup: closing the loading window must not lose a shutdown
// request while startServer is still bringing up the engine sidecars.
let shutdownReason: string | undefined;
let running: Awaited<ReturnType<typeof startServer>> | undefined;
let closing = false;
function shutdown(reason: string) {
  shutdownReason = reason;
  if (!running || closing) return;
  closing = true;
  running.service.logger.info("desktop", `shutting down (${reason})`);
  void running.close().then(() => process.exit(0)).catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => shutdown(signal));
parentPort?.on("message", (message) => {
  if (message.data?.type === "shutdown") shutdown("desktop");
});

startServer(process.env).then((server) => {
  running = server;
  running.service.logger.info("desktop", `server bundle started at ${running.address}`);
  if (shutdownReason) { shutdown(shutdownReason); return; }
  // A port health check can belong to an entirely different server. Only this
  // owned child's successful listen is allowed to unlock the desktop window.
  parentPort?.postMessage({ type: "ready", url: new URL("/", running.address).href });
}).catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
