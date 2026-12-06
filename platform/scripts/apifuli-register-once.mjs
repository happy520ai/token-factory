#!/usr/bin/env node
// apifuli 单账号注册流水线：注册 → 建 GPT 分组密钥 → 验证 → 落盘。
// 密钥追加到桌面 apifullkey（每行一把，不覆盖已有内容）；
// 账号密码另存桌面 apifullkey-test-<时间戳>.json。
//
// 用法：
//   node scripts/apifuli-register-once.mjs --email=you@example.com --password=YourPassword
//   APIFULI_EMAIL=you@example.com APIFULI_PASSWORD=YourPassword node scripts/apifuli-register-once.mjs
//
// 遇到 429 立即停止，不重试；建密钥结果不明时改为查表核对，不重复提交。

import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_BASE_URL = "https://apifuli.com";
export const DEFAULT_GROUP_ID = 3;
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const timeoutMs = 20_000;

export class ApiError extends Error {
  constructor(status, message) {
    super(message || `HTTP ${status}`);
    this.status = status;
  }
}

async function api(baseUrl, path, { method = "GET", token, body } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let payload = {};
    try { payload = text ? JSON.parse(text) : {}; } catch { /* 非 JSON 响应按空体处理 */ }
    if (!response.ok) {
      throw new ApiError(response.status, payload.message || payload.error?.message || `HTTP ${response.status}`);
    }
    if (payload.code && payload.code !== 0) throw new ApiError(response.status, payload.message || "API returned an error");
    return payload.data ?? payload;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new Error(error.name === "AbortError" ? "Request timed out; no automatic retry was made." : "Network request failed; no automatic retry was made.");
  } finally {
    clearTimeout(timer);
  }
}

// registerFirst=false 时只登录复用已有账号，不新建账号。
async function establishSession(baseUrl, { email, password, registerFirst = true }) {
  if (registerFirst) {
    try {
      const registered = await api(baseUrl, "/api/v1/auth/register", { method: "POST", body: { email, password } });
      if (!registered.access_token || !registered.user?.id) throw new Error("Registration response did not include an account token and id.");
      return { token: registered.access_token, user: registered.user, path: "register" };
    } catch (error) {
      if (error.status !== 409) throw error;
    }
  }
  const session = await api(baseUrl, "/api/v1/auth/login", { method: "POST", body: { email, password } });
  if (!session.access_token || !session.user?.id) throw new Error("Login response did not include an account token and id.");
  return { token: session.access_token, user: session.user, path: "login" };
}

/**
 * 跑一轮完整流水线。
 * registerFirst=false 时只登录复用已有账号，不新建账号。
 */
export async function provisionOnce({
  baseUrl = DEFAULT_BASE_URL,
  groupId = DEFAULT_GROUP_ID,
  email,
  password,
  keyName,
  keysPath,
  credentialsPath,
  registerFirst = true,
  writeCredentials = true,
  timestamp = new Date().toISOString(),
} = {}) {
  if (!email || !password) throw new Error("email and password are required");
  if (!keyName) throw new Error("keyName is required");

  const session = await establishSession(baseUrl, { email, password, registerFirst });
  const { token, user } = session;

  let apiKey;
  let keyId;
  try {
    const created = await api(baseUrl, "/api/v1/keys", { method: "POST", token, body: { name: keyName, group_id: groupId } });
    apiKey = created.key;
    keyId = created.id;
    if (!apiKey || !keyId) throw new Error("Key creation response did not include a key and id.");
  } catch (error) {
    // 结果不明时按唯一名称查表核对，绝不重复提交 POST。
    const listing = await api(baseUrl, "/api/v1/keys", { token });
    const recovered = listing.items?.find((item) => item.name === keyName && item.group_id === groupId);
    if (!recovered?.key || !recovered.id) throw error;
    apiKey = recovered.key;
    keyId = recovered.id;
  }

  let models;
  let verification = "failed";
  try {
    const result = await api(baseUrl, "/v1/models", { token: apiKey });
    const list = Array.isArray(result) ? result : (Array.isArray(result?.data) ? result.data : []);
    models = list.map((item) => item.id).filter(Boolean);
    if (!models.length) throw new Error("The key returned no models.");
    verification = "passed";
  } catch (error) {
    verification = error.status === 429 ? "rate_limited" : `failed: ${error.message}`;
  }

  const record = {
    site: baseUrl,
    createdAt: timestamp,
    email,
    password,
    accountId: user.id,
    sessionPath: session.path,
    startingBalance: user.balance ?? null,
    apiKey,
    keyId,
    keyName,
    groupId,
    verification,
    models: models ?? [],
  };

  if (keysPath) {
    // 每行一把，追加写入，绝不截断已有内容。
    await appendFile(keysPath, `${apiKey}\n`, { encoding: "utf8", mode: 0o600 });
  }
  if (writeCredentials && credentialsPath) {
    await writeFile(credentialsPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  }
  return record;
}

const args = process.argv.slice(2);
const argValue = (name) => {
  const inline = args.find((entry) => entry.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("用法:");
    console.log("  node scripts/apifuli-register-once.mjs --email=you@example.com --password=YourPassword");
    console.log("  APIFULI_EMAIL=you@example.com APIFULI_PASSWORD=YourPassword node scripts/apifuli-register-once.mjs");
    console.log("  可选参数：--keys-file=<路径> --credentials-dir=<目录>");
    console.log("每次运行注册 1 个账号并创建 1 把 GPT 分组密钥，密钥追加到 apifullkey，凭据存入 F:\\apifuli-accounts\\credentials。");
    process.exit(0);
  }

  const EMAIL = argValue("email") || process.env.APIFULI_EMAIL;
  const PASSWORD = argValue("password") || process.env.APIFULI_PASSWORD;

  if (!EMAIL || !PASSWORD) {
    console.error("缺少邮箱或密码。任选一种方式提供：");
    console.error("  node scripts/apifuli-register-once.mjs --email=you@example.com --password=YourPassword");
    console.error("  APIFULI_EMAIL=you@example.com APIFULI_PASSWORD=YourPassword node scripts/apifuli-register-once.mjs");
    process.exit(2);
  }

const stamp = new Date().toISOString().replace(/[-:.]/g, "").replace("Z", "Z");
const keysPath = argValue("keys-file") || process.env.APIFULI_KEYS_FILE || join(homedir(), "Desktop", "apifullkey");
const credentialsDir = argValue("credentials-dir") || process.env.APIFULI_CREDENTIALS_DIR || "F:/apifuli-accounts/credentials";
const credentialsPath = join(credentialsDir, `apifullkey-test-${stamp}.json`);

try {
  await mkdir(credentialsDir, { recursive: true });
} catch (error) {
  console.error(`无法创建凭据目录 ${credentialsDir}：${error.message}`);
  process.exit(1);
}

try {
  const record = await provisionOnce({
    email: EMAIL,
    password: PASSWORD,
    keyName: `zcode-once-${stamp}`,
    keysPath,
    credentialsPath,
  });
  console.log(JSON.stringify({
    registration: record.sessionPath === "register" ? "created" : "reused",
    key: "created",
    verification: record.verification,
    modelCount: record.models.length,
    keyAppendedTo: keysPath,
    credentialsSavedTo: credentialsPath,
  }, null, 2));
} catch (error) {
    if (error.status === 429) {
      console.error(`站点限流（HTTP 429），已停止且未重试：${error.message}`);
    } else {
      console.error(`失败：${error.message}`);
      if (error.status) console.error(`HTTP 状态：${error.status}`);
      console.error("账号或密钥可能已创建，请勿重复运行注册；可回到站点账号内查看。");
    }
    process.exit(1);
  }
}
