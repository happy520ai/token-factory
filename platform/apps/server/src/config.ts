import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface RuntimeConfig {
  platformRoot: string;
  dataDir: string;
  enginesDir: string;
  logsDir: string;
  uiDist: string;
  host: string;
  port: number;
  magpie: { gatewayPort: number; webPort: number };
  agent2api: { port: number };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const platformRoot = env.PLATFORM_ROOT?.trim()
    ? resolve(env.PLATFORM_ROOT)
    : resolve(import.meta.url ? dirname(fileURLToPath(import.meta.url)) : process.cwd(), "../../..");
  const dataDir = env.PLATFORM_DATA_DIR?.trim() ? resolve(env.PLATFORM_DATA_DIR) : join(platformRoot, "data");
  const enginesDir = env.PLATFORM_ENGINES_DIR?.trim() ? resolve(env.PLATFORM_ENGINES_DIR) : join(platformRoot, "engines");
  return {
    platformRoot,
    dataDir,
    enginesDir,
    logsDir: join(dataDir, "logs"),
    uiDist: env.PLATFORM_UI_DIR?.trim() ? resolve(env.PLATFORM_UI_DIR) : join(platformRoot, "packages", "ui", "dist"),
    host: env.PLATFORM_HOST?.trim() || "127.0.0.1",
    port: Number(env.PLATFORM_PORT ?? 8480),
    magpie: {
      gatewayPort: Number(env.MAGPIE_GATEWAY_PORT ?? 3425),
      webPort: Number(env.MAGPIE_WEB_PORT ?? 3430),
    },
    agent2api: {
      port: Number(env.AGENT2API_PORT ?? 3065),
    },
  };
}
