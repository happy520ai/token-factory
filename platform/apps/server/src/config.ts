import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Arena upstream knobs. No credentials live here — cookie / cx / recaptcha
 * tokens are supplied per request by the caller and never persisted. Only a
 * base URL and a timeout are read from the environment; byte and line limits
 * fall back to ArenaClient's safe defaults unless explicitly configured.
 */
export interface ArenaConfig {
  baseUrl?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxLineLength?: number;
}

function optionalPositiveInteger(raw: string | undefined): number | undefined {
  if (raw == null || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export interface RuntimeConfig {
  platformRoot: string;
  dataDir: string;
  enginesDir: string;
  logsDir: string;
  uiDist: string;
  host: string;
  port: number;
  /**
   * Largest request body the HTTP layer accepts, in MiB. Long agent sessions
   * reach tens of MiB (measured 2026-12-07: a 星驰 turn at 21,025,540 bytes,
   * 54 KB over the old fixed 20 MiB), and a body rejected here never enters
   * the gateway, so the client sees a bare 413 with no ledger row at all.
   */
  requestBodyLimitMiB?: number;
  /** Smart-route and fallback attempts: wait for upstream headers before trying another candidate. */
  smartRouteHeadersTimeoutMs?: number;
  /** Optional first-header deadline for explicitly requested models; disabled unless configured. */
  explicitModelHeadersTimeoutMs?: number;
  /**
   * Explicit `pool/` and `magpie/` model names keep working through outages:
   * same release on another relay/engine first, then an evidence-backed other
   * model. `PLATFORM_EXPLICIT_MODEL_CONTINUITY=0` pins them strictly again.
   */
  explicitModelContinuity?: boolean;
  magpie: { gatewayPort: number; webPort: number };
  agent2api: { port: number };
  /**
   * Cadence of the control plane's own catalog sync round (engine refresh plus
   * cold-account revival); see `catalog-sync.ts`. The engine already refreshes
   * upstream catalogs hourly, but only through each provider's *enabled*
   * accounts, so a provider whose accounts are all disabled freezes its list.
   */
  modelRefreshMs?: number;
  /** `PLATFORM_MODEL_REFRESH=off` stops the scheduled round; the manual button still works. */
  modelRefreshEnabled?: boolean;
  arena: ArenaConfig;
  /** Optional legacy plaintext Snow credential file; migration is admin-triggered and retains its source by default. */
  snowCheckinLegacyPath?: string;
  /**
   * KeyRuo only admits the official interactive Codex client, so its gateway
   *入口 needs a real `codex app-server` binary. `PLATFORM_KEYRUO_CODEX_BIN`
   * points at one; unset keeps the entry disabled and every other route as-is.
   */
  keyruoCodex?: { binary: string };
  /** Gush Studio app-server and local login/model catalog paths. */
  gush?: {
    binary: string;
    authPath: string;
    modelsPath: string;
    model: string;
    upstreamBaseUrl: string;
    workspace: string;
  };
}

/**
 * esbuild bundles this module to CJS, where import.meta is empty. Never infer
 * the platform root from the process cwd with relative ascents: a bundle run
 * from the platform directory would resolve to the volume root. Prefer the
 * module location instead. ESM keeps import.meta.url; the CJS bundle keeps
 * __dirname (apps/server/dist/server.cjs is three levels below the root).
 */
function moduleDirectory(): string | undefined {
  if (import.meta.url) return dirname(fileURLToPath(import.meta.url));
  if (typeof __dirname === "string" && __dirname.trim() !== "") return __dirname;
  return undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const moduleDir = moduleDirectory();
  const platformRoot = env.PLATFORM_ROOT?.trim()
    ? resolve(env.PLATFORM_ROOT)
    : moduleDir
      ? resolve(moduleDir, "../../..")
      : resolve(process.cwd());
  const dataDir = env.PLATFORM_DATA_DIR?.trim() ? resolve(env.PLATFORM_DATA_DIR) : join(platformRoot, "data");
  const enginesDir = env.PLATFORM_ENGINES_DIR?.trim() ? resolve(env.PLATFORM_ENGINES_DIR) : join(platformRoot, "engines");
  const gushBinary = env.PLATFORM_GUSH_CODEX_BIN?.trim() || (env.GUSH_DESKTOP_CODEX_BIN?.trim() || "E:/Gush Studio/runtime/gush/bin/gush-app-server.exe");
  const gushAuth = env.PLATFORM_GUSH_AUTH?.trim() || "C:/Users/Administrator/AppData/Roaming/cc.gush.desktop/auth.json";
  const gushModels = env.PLATFORM_GUSH_MODELS?.trim() || "C:/Users/Administrator/AppData/Roaming/cc.gush.desktop/models.json";
  const gushModel = env.PLATFORM_GUSH_MODEL?.trim() || "gemini-4-neon";
  const gushUpstream = env.PLATFORM_GUSH_UPSTREAM?.trim() || "https://api.gush.cc/v1";
  const gushWorkspace = env.PLATFORM_GUSH_WORKSPACE?.trim() || join(dataDir, "gush-workspace");
  const explicitModelHeadersTimeoutMs = optionalPositiveInteger(env.PLATFORM_EXPLICIT_MODEL_HEADERS_TIMEOUT_MS);
  return {
    platformRoot,
    dataDir,
    enginesDir,
    logsDir: join(dataDir, "logs"),
    uiDist: env.PLATFORM_UI_DIR?.trim() ? resolve(env.PLATFORM_UI_DIR) : join(platformRoot, "packages", "ui", "dist"),
    host: env.PLATFORM_HOST?.trim() || "127.0.0.1",
    port: Number(env.PLATFORM_PORT ?? 8480),
    smartRouteHeadersTimeoutMs: Math.min(300_000, Math.max(100, optionalPositiveInteger(env.PLATFORM_SMART_ROUTE_HEADERS_TIMEOUT_MS) ?? 45_000)),
    explicitModelHeadersTimeoutMs: explicitModelHeadersTimeoutMs == null
      ? undefined
      : Math.min(300_000, Math.max(100, explicitModelHeadersTimeoutMs)),
    explicitModelContinuity: env.PLATFORM_EXPLICIT_MODEL_CONTINUITY?.trim() !== "0",
    // 64 MiB clears today's longest agent sessions with room to grow while still
    // bounding a flood; `PLATFORM_REQUEST_BODY_LIMIT_MIB` overrides it.
    requestBodyLimitMiB: Math.min(256, Math.max(1, optionalPositiveInteger(env.PLATFORM_REQUEST_BODY_LIMIT_MIB) ?? 64)),
    magpie: {
      gatewayPort: Number(env.MAGPIE_GATEWAY_PORT ?? 3425),
      webPort: Number(env.MAGPIE_WEB_PORT ?? 3430),
    },
    agent2api: {
      port: Number(env.AGENT2API_PORT ?? 3065),
    },
    // Floor at one hour so a typo cannot turn the round into a busy loop; the
    // engine's own hourly catalog refresh already sets the practical minimum.
    modelRefreshMs: Math.min(7 * 24 * 60 * 60_000, Math.max(60 * 60_000, optionalPositiveInteger(env.PLATFORM_MODEL_REFRESH_MS) ?? 24 * 60 * 60_000)),
    modelRefreshEnabled: (env.PLATFORM_MODEL_REFRESH ?? "on").trim().toLowerCase() !== "off",
    arena: {
      baseUrl: env.ARENA_BASE_URL?.trim() || undefined,
      timeoutMs: optionalPositiveInteger(env.ARENA_TIMEOUT_MS),
    },
    snowCheckinLegacyPath: env.SNOW_CHECKIN_CONFIG?.trim() || "D:\\密钥\\snow-checkin\\accounts.json",
    keyruoCodex: env.PLATFORM_KEYRUO_CODEX_BIN?.trim() ? { binary: env.PLATFORM_KEYRUO_CODEX_BIN.trim() } : undefined,
    gush: { binary: gushBinary, authPath: gushAuth, modelsPath: gushModels, model: gushModel, upstreamBaseUrl: gushUpstream, workspace: gushWorkspace },

  };
}
