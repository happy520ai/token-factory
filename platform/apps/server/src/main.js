import { startServer } from "./app.js";
startServer()
    .then((running) => {
    const shutdown = async (signal) => {
        running.service.logger.info("platform", `received ${signal}, shutting down`);
        await running.close();
        process.exit(0);
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
})
    .catch((error) => {
    console.error(error);
    process.exit(1);
});
//# sourceMappingURL=main.js.map