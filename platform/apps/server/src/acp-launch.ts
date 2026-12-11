// ACP 启动参数解析：命令、工作目录、模型网关环境变量。
//
// 模型 Key 不写死在代码或仓库里：由 scripts/nuwax-oauth-onboard.mjs 通过
// OAuth 授权码换来的模型 Key 落在平台数据目录（0600），这里只读。
// 环境变量可整体覆盖，方便换 Agent（claude-code-acp、自研 wrapper 等）。

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AcpLaunchSpec } from "./acp-host.js";

export interface NuwaxModelCredential {
  /** 模型代理基址，形如 https://agent.nuwax.com/api/proxy/model/<modelId>/v1 */
  baseUrl: string;
  /** 上游模型 ID（数字或字符串），用于路径与请求体 */
  modelId: string;
  /** 模型显示名，形如 DeepSeek-V4.1-Flash-ali */
  model: string;
  /** 上游协议；Nuwax 代理目前只有 anthropic。 */
  protocol?: string;
  /** OAuth 授权码流程换来的 AgentModel 型 Key */
  apiKey: string;
  at?: string;
}

export interface AcpLauncher {
  launch(owner: string, input: { workspace: string }): AcpLaunchSpec;
  /** 凭证文件路径，状态页展示用。 */
  credentialPath: string;
  /** Agent 入口，状态页展示用。 */
  agentPath: string;
  /** 解析到的 harness 二进制；null 表示没找到（harness 会自己报 startup error）。 */
  harnessPath: string | null;
}

/** 默认 Agent：Nuwax 桌面版自带的 ACP Agent（stdio JSON-RPC）。 */
const AGENT_CANDIDATES = [
  "F:/Apps/Nuwax/resources/nuwax-harness-acp-ts/dist/index.js",
];
const DEFAULT_AGENT = AGENT_CANDIDATES[0] as string;

function firstExisting(paths: string[]): string | null {
  for (const path of paths) if (path && existsSync(path)) return path;
  return null;
}

function parseJsonEnv<T>(env: NodeJS.ProcessEnv, name: string): T | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch (error) {
    throw new Error(`${name} 不是有效 JSON：${(error as Error).message}`);
  }
}

/**
 * Nuwax 桌面版把 harness 二进制放在 Agent 包旁边的 vendor/nuwax-harness/<版本>/。
 * harness 自己不认这个目录，只认 CODEX_PATH 或 ~/.nuwax-harness-cache，
 * 所以这里找出来显式注入，免去「Startup error: binary is not installed」。
 */
function findVendoredHarness(agentPath: string): string | null {
  const agentDir = dirname(agentPath);
  // dist/index.js 的 vendor 在包根（上一级），也兼容直接放在 dist 旁边的情况。
  for (const vendor of [join(agentDir, "vendor", "nuwax-harness"), join(dirname(agentDir), "vendor", "nuwax-harness")]) {
    if (!existsSync(vendor)) continue;
    let versions: string[];
    try { versions = readdirSync(vendor); } catch { continue; }
    for (const version of versions.sort().reverse()) {
      for (const name of ["nuwax-harness.exe", "nuwax-harness"]) {
        const candidate = join(vendor, version, name);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

export function readNuwaxCredential(path: string): NuwaxModelCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`读不到 Nuwax 模型凭证 ${path}：${(error as Error).message}`);
  }
  const value = parsed as Partial<NuwaxModelCredential> | null;
  for (const field of ["baseUrl", "modelId", "model", "apiKey"] as const) {
    if (typeof value?.[field] !== "string" || !value[field]?.trim()) {
      throw new Error(`Nuwax 模型凭证缺字段 ${field}`);
    }
  }
  return value as NuwaxModelCredential;
}

export function createAcpLauncher(env: NodeJS.ProcessEnv, dataDir: string): AcpLauncher {
  const credentialPath = env.PLATFORM_ACP_CREDENTIAL?.trim() || join(dataDir, "nuwax-model.json");
  const agentPath = env.PLATFORM_ACP_AGENT?.trim()
    || firstExisting(AGENT_CANDIDATES)
    || DEFAULT_AGENT;
  const extraEnv = parseJsonEnv<Record<string, string>>(env, "PLATFORM_ACP_EXTRA_ENV") ?? {};
  const command = env.PLATFORM_ACP_COMMAND?.trim() || process.execPath;
  const args = parseJsonEnv<string[]>(env, "PLATFORM_ACP_ARGS") ?? [agentPath];
  const cwd = env.PLATFORM_ACP_CWD?.trim() || dataDir;
  const harnessPath = env.CODEX_PATH?.trim() || findVendoredHarness(agentPath);

  return {
    credentialPath,
    agentPath,
    harnessPath,
    launch(_owner, input) {
      if (!existsSync(agentPath)) {
        throw new Error(`ACP Agent 不存在：${agentPath}（设 PLATFORM_ACP_AGENT 或 PLATFORM_ACP_ARGS）`);
      }
      const credential = readNuwaxCredential(credentialPath);
      // 代理只提供 Anthropic Messages；凭证里记了 protocol 就以它为准。
      const protocol = (env.NUWAX_API_PROTOCOL?.trim() || credential.protocol || "anthropic").toLowerCase();
      if (protocol !== "openai" && protocol !== "anthropic") {
        throw new Error(`NUWAX_API_PROTOCOL 只能是 openai 或 anthropic（当前 ${protocol}）`);
      }
      return {
        command,
        args,
        cwd: existsSync(cwd) ? cwd : dataDir,
        env: {
          // Nuwax harness 的模型网关环境变量（dist/index.js 的 parseEnv* 读取）。
          NUWAX_BASE_URL: credential.baseUrl,
          NUWAX_API_PROTOCOL: protocol,
          NUWAX_API_KEY: credential.apiKey,
          NUWAX_MODEL: credential.model,
          ...(harnessPath ? { CODEX_PATH: harnessPath } : {}),
          // 会话工作区与运行目录
          NUWAX_WORKSPACE: input.workspace,
          HOME: input.workspace,
          ...extraEnv,
        },
      };
    },
  };
}
