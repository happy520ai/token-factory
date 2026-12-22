import type { Store } from "@coding-hub/core";
import type { Agent2ApiAdapter } from "@coding-hub/engines";
import { WEB_LOGIN_PROVIDERS } from "./web-login.js";

/**
 * 账号接入的统一入口：把「想接的 provider」变成「池子里可调用的账号」。
 *
 * 两种方式，按 provider 能力自动选择：
 *   oauth —— 引擎实现了登录的（qoder / trae / workbuddy / 小浣熊 …）：发起设备授权，
 *           用户在浏览器点确认，回调回来账号自动落库；
 *   token —— 只认 API Key 的（modelscope / 硅基流动 / 智谱 …）：粘贴令牌直接入池。
 *
 * 引擎没有实现登录的 provider 会明确告诉用户「这家只能粘贴令牌」，
 * 不做静默失败。
 */

type Log = (level: "info" | "warn", message: string) => void;

export type OnboardMode = "oauth" | "token" | "sms" | "browser";

export interface OnboardCapability {
  providerId: string;
  label: string;
  mode: OnboardMode;
  /** 已经有多少账号 */
  count: number;
}

export interface OnboardStart {
  mode: OnboardMode;
  providerId: string;
  label: string;
  /** oauth 模式：授权链接 */
  authUrl?: string;
  /** oauth 模式：任务 id，用于轮询 */
  state?: string;
  instructions?: string;
  manualCallback?: boolean;
}

export interface OnboardStatus {
  pending: boolean;
  /** 落库后的账号 id */
  accountId?: string;
  error?: string;
}

/**
 * 引擎只认令牌 / 凭证的 provider。
 *
 * 名单以引擎 `/api/session/login/start` 的实测结论为准（2026-11-17）：
 * - modelscope(-intl)：明确返回「该提供商没有实现登录」；
 * - autoclaw(-intl)：返回「没有网页授权登录，请改用手机验证码或填写凭证」，
 *   控制面未封装其短信流程，只能按凭证接入；
 * - astudio：返回「这条登录方式已不再提供」；
 * - qwenwork-intl：返回「未知的提供商」，引擎登录模块不认识，保守按令牌处理。
 */
const TOKEN_ONLY = new Set([
  "modelscope",
  "modelscope-intl",
  "autoclaw",
  "autoclaw-intl",
  "astudio",
  "qwenwork-intl",
]);

/**
 * 引擎实现了网页/设备授权登录的 provider。
 *
 * 2026-11-17 逐个实测：以下 provider 调 `/api/session/login/start` 均返回了
 * 真实授权 URL（qwenwork 另经完整 OAuth 落库验证）。新增 provider 前请先实测，
 * 不要凭插件清单推断——清单只说明「装了插件」，不代表实现了登录。
 */
const OAUTH_CAPABLE = new Set([
  "workbuddy",
  "workbuddy-intl",
  "qoder",
  "qoder-intl",
  "trae",
  "raccoon",
  "kuku",
  "catpaw",
  "zcode",
  "zcode-intl",
  "officeace",
  "qwenwork",
  "codearts",
  "atomcode",
  "lobsterai",
  "doubaowork",
]);

/** 手机号 + 短信验证码登录的 provider（需要用户提供手机号并收码）。 */
const SMS_CAPABLE = new Set(["loomy"]);

export function onboardModeFor(providerId: string): OnboardMode {
  if (WEB_LOGIN_PROVIDERS.some((provider) => provider.id === providerId)) return "browser";
  if (SMS_CAPABLE.has(providerId)) return "sms";
  if (OAUTH_CAPABLE.has(providerId)) return "oauth";
  return "token";
}

/** 列出引擎支持的 provider 以及各自的接入方式。 */
export async function listOnboardCapabilities(agent2api: Agent2ApiAdapter): Promise<OnboardCapability[]> {
  const options = await agent2api.providerOptions();
  return options.map((option) => ({
    providerId: option.id,
    label: option.label,
    mode: onboardModeFor(option.id),
    count: option.count,
  }));
}

/** 发起接入。oauth 模式返回授权链接；token 模式返回缺失的字段提示。 */
export async function startOnboard(
  agent2api: Agent2ApiAdapter,
  providerId: string,
): Promise<OnboardStart> {
  const options = await agent2api.providerOptions();
  const option = options.find((item) => item.id === providerId);
  if (!option) throw new Error(`引擎不支持该提供商：${providerId}`);

  const mode = onboardModeFor(providerId);
  if (mode === "token") {
    return { mode, providerId, label: option.label };
  }
  if (mode === "sms") {
    return { mode, providerId, label: option.label, instructions: "输入手机号获取验证码，再填验证码完成登录" };
  }
  if (mode === "browser") {
    return { mode, providerId, label: option.label, instructions: "请在网页内的隔离授权窗口完成登录，再点击完成授权；无需安装桌面版" };
  }

  try {
    const started = await agent2api.startLogin(providerId);
    const data = (started?.data ?? started) as {
      state?: string;
      authUrl?: string;
      url?: string;
      instructions?: string;
      manualCallback?: boolean;
    };
    if (!data.authUrl && !data.url) {
      throw new Error(
        `${option.label} 没有返回授权链接（引擎未实现该家的网页登录），请改用「粘贴令牌」方式`,
      );
    }
    return {
      mode,
      providerId,
      label: option.label,
      authUrl: data.authUrl ?? data.url,
      state: data.state,
      instructions: data.instructions,
      manualCallback: data.manualCallback,
    };
  } catch (error) {
    const message = (error as Error).message;
    if (/没有实现登录|未实现/.test(message)) {
      throw new Error(`${option.label} 只能粘贴令牌接入：${message}`);
    }
    throw error;
  }
}

/** 轮询授权任务；完成时账号已由引擎落库。 */
export async function pollOnboard(agent2api: Agent2ApiAdapter, state: string): Promise<OnboardStatus> {
  const result = await agent2api.loginStatus(state);
  const data = (result?.data ?? result) as {
    pending?: boolean;
    session?: { accountUid?: string };
    error?: string;
  };
  if (data.pending) return { pending: true };
  if (data.session?.accountUid) {
    return { pending: false, accountId: data.session.accountUid };
  }
  return { pending: false, error: data.error ?? "授权未完成" };
}

/** 用令牌把账号接入（或更新已有账号的密钥）。 */
export async function onboardWithToken(
  store: Store,
  agent2api: Agent2ApiAdapter,
  input: { providerId: string; token: string; name?: string },
): Promise<{ accountId: string; updated: boolean }> {
  const accounts = store.listAccounts().filter((item) => item.engine === "agent2api");
  const existing = accounts.find((item) => item.provider === input.providerId && item.enabled);
  if (existing) {
    await agent2api.updateAccount(existing.engineId, { token: input.token });
    return { accountId: existing.engineId, updated: true };
  }
  const created = await agent2api.createAccount({
    provider: input.providerId,
    token: input.token,
    name: input.name,
  });
  const payload = (created ?? {}) as {
    account?: { id?: string };
    data?: { account?: { id?: string } };
  };
  const account = payload.account ?? payload.data?.account ?? {};
  return { accountId: String(account.id ?? ""), updated: false };
}
