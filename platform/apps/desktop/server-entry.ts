import { startServer } from "../server/src/app.js";

startServer(process.env)
  .then((running) => {
    running.service.logger.info("desktop", `server bundle started at ${running.address}`);
    let closing = false;
    const shutdown = (reason: string) => {
      if (closing) return;
      closing = true;
      running.service.logger.info("desktop", `shutting down (${reason})`);
      void running
        .close()
        .then(() => process.exit(0))
        .catch((error: unknown) => {
          console.error(error);
          process.exit(1);
        });
    };
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => shutdown(signal));
    }
    // Electron utility process channel: the shell asks for a graceful stop
    // so the supervisor can terminate the engine sidecars before we exit.
    const parentPort = (process as unknown as {
      parentPort?: { on(event: "message", listener: (message: { data?: { type?: string } }) => void): void };
    }).parentPort;
    parentPort?.on("message", (message) => {
      if (message.data?.type === "shutdown") shutdown("desktop");
    });
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
