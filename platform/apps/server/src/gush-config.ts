import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EngineModel } from "@coding-hub/engines";
import { GUSH_DEFAULT_AUTH, GUSH_DEFAULT_BINARY, GUSH_DEFAULT_MODEL, GUSH_DEFAULT_MODELS, GUSH_DEFAULT_UPSTREAM, gushEngineModels } from "./gush-codex.js";
import type { RuntimeConfig } from "./config.js";

export interface GushConfig {
  binary: string;
  authPath: string;
  modelsPath: string;
  model: string;
  upstreamBaseUrl: string;
  workspace: string;
}

export function createGushConfig(config: RuntimeConfig, env: NodeJS.ProcessEnv = process.env): GushConfig {
  const binary = env.PLATFORM_GUSH_CODEX_BIN?.trim() || (existsSync(GUSH_DEFAULT_BINARY) ? GUSH_DEFAULT_BINARY : "");
  const authPath = env.PLATFORM_GUSH_AUTH?.trim() || (existsSync(GUSH_DEFAULT_AUTH) ? GUSH_DEFAULT_AUTH : "");
  const modelsPath = env.PLATFORM_GUSH_MODELS?.trim() || (existsSync(GUSH_DEFAULT_MODELS) ? GUSH_DEFAULT_MODELS : "");
  return {
    binary,
    authPath,
    modelsPath,
    model: env.PLATFORM_GUSH_MODEL?.trim() || GUSH_DEFAULT_MODEL,
    upstreamBaseUrl: env.PLATFORM_GUSH_UPSTREAM?.trim() || GUSH_DEFAULT_UPSTREAM,
    workspace: env.PLATFORM_GUSH_WORKSPACE?.trim() || join(config.dataDir, "gush-workspace"),
  };
}

export function gushModels(config: GushConfig): EngineModel[] {
  return config.modelsPath ? gushEngineModels(config.modelsPath) : [];
}
