/** Child process for the localhost-only smart-route E2E. Never points at live engines. */
import { PlatformService } from "../../src/service.js";
import { startServer } from "../../src/app.js";

// The real app/router/store run; background sync and engine supervision must not.
PlatformService.prototype.start = async function (): Promise<void> {};

async function main(): Promise<void> {
  const running = await startServer({
    PLATFORM_DATA_DIR: process.env.SMART_E2E_DATA,
    PLATFORM_ENGINES_DIR: `${process.env.SMART_E2E_DATA}/absent-engines`,
    PLATFORM_UI_DIR: `${process.env.SMART_E2E_DATA}/absent-ui`,
    PLATFORM_HOST: "127.0.0.1", PLATFORM_PORT: "0",
    MAGPIE_GATEWAY_PORT: process.env.SMART_E2E_MAGPIE_PORT,
    MAGPIE_WEB_PORT: process.env.SMART_E2E_MAGPIE_PORT,
    AGENT2API_PORT: process.env.SMART_E2E_AGENT_PORT,
    PLATFORM_ROUTING_POLICY: "off", PLATFORM_CASCADE_MODE: "failover",
    PLATFORM_SMART_ROUTE_HEADERS_TIMEOUT_MS: "500",
  });
  const { service } = running;
  // Test-only token in a disposable, empty SQLite. Retain its principal across restarts.
  let token = service.store.kvGet("fixture:client-token");
  if (!token) {
    token = service.store.createToken("localhost-process-e2e").token;
    service.store.kvSet("fixture:client-token", token);
  }
  process.send?.({ type: "ready", address: running.address, token });
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => stopping ??= running.close().then(() => {
    process.exitCode = 0;
    if (process.connected) process.disconnect();
  }, () => {
    process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
  process.on("message", (message: unknown) => {
    if ((message as { type?: string })?.type === "stop") void stop();
  });
  process.on("disconnect", () => { void stop(); });
}

void main().catch((error: Error) => {
  process.send?.({ type: "failed", message: error.message });
  process.exit(1);
});
