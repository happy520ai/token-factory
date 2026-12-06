#!/usr/bin/env node
/**
 * QuWork 多账号托管：把本机 QuWork 桌面客户端当前登录账号的 llmToken，接入
 * Coding Hub（Agent2API 自定义提供商 + 模型别名）。支持同一家 provider 下
 * 多个账号共存（每个 QuWork userId 一个账号），互不覆盖。
 *
 * 身份约定：
 *   - 身份 = QuWork session.user.id（正整数 / 数字字符串），对它做 SHA256 得到稳定 identityHash。
 *     绝不用 llmToken 末尾几位当身份（token 会轮换，末 4 位会撞）。
 *   - 账号名内嵌不可混淆 marker：`QuWork [quwork:<identityHash>]`（可再加 --name 友好名）。
 *     marker 是身份真源：同 marker → PATCH 该账号；无 marker 的旧账号绝不自动覆盖。
 *
 * 安全约束：
 *   - dry-run 只发 GET，绝不 POST/PATCH；无 provider 时也零写入。
 *   - 列表类接口非 2xx 或结构不合法 → fail closed（报错），绝不当成空表去建重复/整表覆盖。
 *   - 错误信息只带 HTTP 状态码 + 引擎错误码（allowlist），不回显上游 message（可能含凭证）。
 *
 * 设计约束（与项目其它 onboarding 脚本一致）：
 *   - 只读打开 QuWork 客户端 SQLite（readOnly），绝不改源客户端 DB。
 *   - 引擎密钥从 platform.db 的 secret:agent2api_api_key 解密，只在内存用，不打印。
 *   - 不打印任何 token 片段。
 *   - 模型/别名走 merge：读回该家已有 models+mappings，合并 deepseek-flash 后整表保存，
 *     不清掉未来新增的模型；数据源不可靠时 fail closed，不写表。
 *   - 不常驻、不自动续期、不接 OAuth：llmToken 依赖客户端保持登录；切换客户端登录后
 *     逐个重跑本脚本即可。
 *
 * 用法：
 *   node scripts/quwork-sync.mjs --dry-run          # 只读探测，不写引擎
 *   node scripts/quwork-sync.mjs                    # 建/复用 provider + 追加或同步当前账号
 *   node scripts/quwork-sync.mjs --list             # 只列池内 QuWork 账号，不读客户端
 *   node scripts/quwork-sync.mjs --db <path.sqlite> # 指定其它客户端会话库（默认当前 client）
 *   node scripts/quwork-sync.mjs --name "我的小号"  # 友好名，附在 marker 后
 *   node scripts/quwork-sync.mjs --adopt-account 12 # 把无 marker 的旧账号迁移绑到当前身份
 *   node scripts/quwork-sync.mjs --call             # 入库后再做 1 次网关流式+工具验证
 *   node scripts/quwork-sync.mjs --json             # 成功时只输出一个 JSON 对象（无秘密字段）
 *   node scripts/quwork-sync.mjs --help
 *
 * 退出码：0 成功；1 读取凭证失败或上游拒绝。
 */
import { createDecipheriv, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = import.meta.url ? dirname(fileURLToPath(import.meta.url)) : process.cwd();
const dataDir = join(here, "..", "data");

const ENGINE_BASE = process.env.ENGINE_BASE || "http://127.0.0.1:3065";
const PLATFORM_BASE = process.env.PLATFORM_BASE || "http://127.0.0.1:8480";

// QuWork 上游与已验证模型（仅导入这一个，不扫全模型、不改 ZCode 列表）
const QURWORK_BASE_URL = "https://llm.quwork.cn/v1";
const PROVIDER_NAME = "QuWork";
const QURWORK_MODEL = "deepseek-flash";
// 引擎/网关给自定义提供商的模型别名自动加 `pool/` 命名空间：本地别名填
// `quwork-deepseek-flash`，对外暴露的网关模型 id 即 `pool/quwork-deepseek-flash`。
// （若这里也写成 pool/… 会变成 pool/pool/…，网关报 model_not_found。）
const QURWORK_LOCAL_ALIAS = "quwork-deepseek-flash";
const QURWORK_PUBLIC_ALIAS = `pool/${QURWORK_LOCAL_ALIAS}`;

// marker：账号名里携带身份，严格格式 QuWork [quwork:<64位hex>]
const MARKER_PREFIX = "QuWork [quwork:";
const MARKER_SUFFIX = "]";
const MARKER_RE = /^QuWork \[quwork:([a-f0-9]{64})\]/;

// 客户端会话库（只读）：表 auth_session.session_json 含 accessToken/llmToken/expiresAt/user
const QURWORK_DB =
  process.env.QURWORK_DB ||
  join(process.env.APPDATA || "", "qurwork-desktop", "qurwork-desktop.sqlite");

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes("--dry-run");
const DO_CALL = argv.includes("--call");
const DO_LIST = argv.includes("--list");
const DO_HELP = argv.includes("--help") || argv.includes("-h");
const AS_JSON = argv.includes("--json");

function flagValue(name) {
  const idx = argv.indexOf(name);
  if (idx === -1) return undefined;
  return argv[idx + 1];
}
const DB_PATH = flagValue("--db") || QURWORK_DB;
const FRIENDLY_NAME = (flagValue("--name") || "").trim();
const ADOPT_ACCOUNT = flagValue("--adopt-account");

const ENGINE_TIMEOUT_MS = 30_000;

function printHelp() {
  console.log(`QuWork 多账号托管（逐账号接入，不覆盖旧号）
用法：
  node scripts/quwork-sync.mjs [选项]
选项：
  --dry-run              只读探测（只发 GET，零写入），不调用网关
  --list                 只列池内 QuWork 账号（不读客户端、不要求已登录）
  --db <path.sqlite>     指定其它客户端会话库（默认当前 client）
  --name <友好名>        账号显示名，附在身份 marker 之后
  --adopt-account <id>   把无 marker 的旧账号迁移绑到当前身份（同 provider 且未绑定他人）
  --call                 入库后再做 1 次网关流式+工具验证
  --json                 成功时只输出一个 JSON 对象（无秘密字段），抑制其它日志
  --help                 本说明
多账号用法：
  切换 QuWork 客户端登录到不同账号，逐个运行本脚本；每个 userId 生成稳定身份，
  同身份更新凭证（定向 PATCH），新身份追加新账号，旧账号一律保留。
限制：
  自动续期 / OAuth 登录未实现；llmToken 过期需在客户端重新登录后重跑本脚本。
  本脚本不接引擎原生登录面板，原生登录请到引擎页操作。`);
}

// ── 凭证读取 ─────────────────────────────────────────────────────────────

/** 读 QuWork 客户端会话（只读，不改源库）。保留旧字段，新增 userId。 */
export function readQuWorkToken(dbPath = QURWORK_DB) {
  if (!dbPath || !existsSync(dbPath)) {
    throw new Error(`找不到 QuWork 会话库：${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let row;
  try {
    row = db.prepare("select session_json from auth_session limit 1").get();
  } finally {
    db.close();
  }
  if (!row?.session_json) throw new Error("auth_session 里没有 session_json（客户端未登录）");
  let session;
  try {
    session = JSON.parse(row.session_json);
  } catch {
    throw new Error("session_json 不是合法 JSON");
  }
  const llmToken = String(session.llmToken ?? "");
  const accessToken = String(session.accessToken ?? "");
  if (!llmToken) throw new Error("session_json 缺 llmToken（客户端未登录或结构已变）");
  const userId = session.user?.id ?? null;
  return { llmToken, accessToken, expiresAt: session.expiresAt ?? null, userId };
}

/**
 * 对 userId 生成稳定身份 hash（只用正整数 id / 数字字符串，不含任何凭证）。
 * 拒绝对象、负数、非数字字符串，避免 [object Object] 之类冲突。
 */
export function identityHashFor(userId) {
  const isNum = typeof userId === "number";
  const isNumStr = typeof userId === "string" && /^-?\d+$/.test(userId);
  if (!isNum && !isNumStr) {
    throw new Error(`session.user.id 必须是数字或数字字符串（got ${typeof userId}）， refusing unsafe identity fallback`);
  }
  const n = Number(userId);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`session.user.id 必须是正整数（got ${String(userId)}）， refusing unsafe identity fallback`);
  }
  return createHash("sha256").update(String(n)).digest("hex");
}

/** 带 marker 的账号名。 */
export function markerName(identityHash, friendlyName = "") {
  const base = `${MARKER_PREFIX}${identityHash}${MARKER_SUFFIX}`;
  return friendlyName ? `${base} ${friendlyName}` : base;
}

/** 严格解析 marker：只认 ^QuWork \[quwork:[a-f0-9]{64}\]，其余返回 null。 */
export function parseMarker(name) {
  const m = MARKER_RE.exec(String(name ?? ""));
  return m ? m[1] : null;
}

// ── 引擎访问 ─────────────────────────────────────────────────────────────

/** 解密引擎密钥（复用仓库既有安全解密，不输出 key）。 */
function engineKey() {
  const masterKey = readFileSync(join(dataDir, "master.key"), "utf8").trim();
  const db = new DatabaseSync(join(dataDir, "platform.db"), { readOnly: true });
  const row = db.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
  db.close();
  if (!row) throw new Error("platform.db 里没有 secret:agent2api_api_key");
  const [prefix, iv, tag, ct] = row.value.split(":");
  if (prefix !== "v1") throw new Error("未知的密钥信封格式");
  const dc = createDecipheriv("aes-256-gcm", Buffer.from(masterKey, "hex"), Buffer.from(iv, "base64url"));
  dc.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
}

/** 读控制面 admin token（网关 Bearer），只在内存用，不打印。 */
function adminToken() {
  const p = join(dataDir, "admin-token.txt");
  if (!existsSync(p)) throw new Error(`找不到控制面 admin token：${p}`);
  return readFileSync(p, "utf8").trim();
}

function makeEngine(key) {
  const headers = {
    authorization: `Bearer ${key}`,
    "x-api-key": key,
    "content-type": "application/json",
  };
  return async function engine(path, init = {}) {
    const res = await fetch(`${ENGINE_BASE}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 200) };
    }
    return { status: res.status, body };
  };
}

function unwrap(result, ...keys) {
  let node = result.body;
  if (node && typeof node === "object" && node.data && typeof node.data === "object") {
    if (keys.some((k) => k in node.data)) node = node.data;
  }
  for (const k of keys) {
    if (node && typeof node === "object" && k in node) return node[k];
  }
  return undefined;
}

/**
 * HTTP 错误信息：只带状态码 + 引擎错误码（allowlist）。绝不回显上游 message/body，
 * 避免把凭证类内容打进日志。
 */
const ERROR_CODE_ALLOWLIST = new Set([
  "not_found", "no_route", "unauthorized", "forbidden", "conflict",
  "invalid_request", "validation_error", "rate_limited", "quota_exceeded",
]);

function httpError(action, res) {
  const rawCode = res.body?.error?.code ?? res.body?.code;
  const code = typeof rawCode === "string" && ERROR_CODE_ALLOWLIST.has(rawCode) ? rawCode : "";
  return new Error(`${action}失败：HTTP ${res.status}${code ? ` [${code}]` : ""}`);
}

/** 校验列表响应：必须 2xx 且目标字段是数组，否则 fail closed。 */
function requireArray(res, path, field) {
  if (res.status < 200 || res.status >= 300) throw httpError(`GET ${path}`, res);
  const arr = unwrap(res, field);
  if (!Array.isArray(arr)) throw new Error(`GET ${path} 返回结构不合法（${field} 不是数组），fail closed`);
  return arr;
}

/**
 * 列出自定义提供商，只按 baseUrl 精确匹配。
 * 同 name 但 baseUrl 不同 → 拒绝（可能是另一家/另一环境），不复用、不新建。
 */
async function findProvider(engine, { baseUrl, name }) {
  const providers = requireArray(await engine("/api/custom-providers"), "/api/custom-providers", "providers");
  const byUrl = providers.filter((p) => p?.baseUrl === baseUrl);
  if (byUrl.length > 1) throw new Error(`baseUrl=${baseUrl} 命中 ${byUrl.length} 个提供商，需人工确认，拒绝复用`);
  if (byUrl.length === 1) return byUrl[0];
  const sameNameDifferentUrl = providers.find((p) => p?.name === name);
  if (sameNameDifferentUrl) {
    throw new Error(
      `已有同名提供商 name=${name} 但 baseUrl=${sameNameDifferentUrl.baseUrl}（期望 ${baseUrl}），拒绝复用也拒绝新建`,
    );
  }
  return null;
}

/** 列出账号（只按 provider 定位，绝不用 tokenTail 判身份）；非 2xx/结构不合法 fail closed。 */
async function listAccounts(engine) {
  return requireArray(await engine("/api/accounts"), "/api/accounts", "accounts");
}

/**
 * 幂等确保 QuWork 自定义提供商存在，返回 provider 对象（含 models/mappings）。
 * 新建时若引擎原子返回了首账号，立刻 PATCH 绑 marker（不留孤儿）。
 */
async function ensureProvider(engine, { llmToken, identityHash, friendlyName }) {
  const existing = await findProvider(engine, { baseUrl: QURWORK_BASE_URL, name: PROVIDER_NAME });
  if (existing?.id) return { provider: existing, created: false };

  const createdRes = await engine("/api/custom-providers", {
    method: "POST",
    body: JSON.stringify({
      name: PROVIDER_NAME,
      protocol: "chat_completions",
      baseUrl: QURWORK_BASE_URL,
      apiKey: llmToken,
    }),
  });
  if (createdRes.status !== 200 && createdRes.status !== 201) throw httpError("创建自定义提供商", createdRes);
  const provider = unwrap(createdRes, "provider") ?? {};
  if (!provider.id) throw new Error("创建提供商未返回 provider.id");
  const providerId = String(provider.id);
  const providerObj = { ...provider, baseUrl: provider.baseUrl ?? QURWORK_BASE_URL, name: provider.name ?? PROVIDER_NAME };

  const firstAccount = unwrap(createdRes, "account");
  if (firstAccount?.id) {
    const patch = await engine(`/api/accounts/${encodeURIComponent(firstAccount.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ name: markerName(identityHash, friendlyName) }),
    });
    if (patch.status !== 200 && patch.status !== 201) throw httpError("绑定首账号 marker", patch);
    return { provider: providerObj, created: true, firstAccountId: String(firstAccount.id) };
  }

  // POST 未带 account：可靠定位刚创建 provider 名下唯一账号立即绑 marker，不留孤儿
  const accounts = await listAccounts(engine);
  const mine = accounts.filter((a) => String(a.provider) === providerId);
  if (mine.length === 1) {
    const patch = await engine(`/api/accounts/${encodeURIComponent(mine[0].id)}`, {
      method: "PATCH",
      body: JSON.stringify({ name: markerName(identityHash, friendlyName) }),
    });
    if (patch.status !== 200 && patch.status !== 201) throw httpError("绑定首账号 marker", patch);
    return { provider: providerObj, created: true, firstAccountId: String(mine[0].id) };
  }
  if (mine.length > 1) throw new Error(`新建 provider 名下出现 ${mine.length} 个账号，需人工确认，拒绝盲绑`);
  return { provider: providerObj, created: true };
}

/**
 * 合并写入模型/别名：数据源必须是 GET /api/custom-providers 返回的 provider.models/mappings。
 * 非 2xx / 结构不合法 → fail closed（抛错、不写表），绝不返回空导致整表覆盖删旧映射。
 */
export async function syncModels(engine, provider) {
  const obj = provider && typeof provider === "object" ? provider : null;
  if (!obj?.id) throw new Error("syncModels 需要 provider 对象（含 id）");
  const models = Array.isArray(obj.models) ? obj.models : null;
  const mappings = Array.isArray(obj.mappings) ? obj.mappings : null;
  if (!models || !mappings) {
    throw new Error("GET /api/custom-providers 未返回该 provider 的 models/mappings，fail closed 不写表");
  }
  const nextModels = [...models];
  if (!nextModels.some((m) => String(m?.id) === QURWORK_MODEL)) {
    nextModels.push({ id: QURWORK_MODEL, enabled: true });
  }
  const nextMappings = [...mappings];
  if (!nextMappings.some((m) => String(m?.alias) === QURWORK_LOCAL_ALIAS)) {
    nextMappings.push({ alias: QURWORK_LOCAL_ALIAS, target: QURWORK_MODEL, enabled: true });
  }
  const modelsRes = await engine("/api/custom-providers/models", {
    method: "POST",
    body: JSON.stringify({ providerId: String(obj.id), models: nextModels, mappings: nextMappings }),
  });
  if (modelsRes.status !== 200 && modelsRes.status !== 201) throw httpError("写入模型/别名", modelsRes);
  return { models: nextModels, mappings: nextMappings };
}

/**
 * 按身份同步当前账号：
 *   - 池内已有同 marker 账号 → 定向 PATCH 该 id（凭证保持最新）。
 *   - 同 marker 多个账号 → 拒绝（不 find first）。
 *   - 无 marker 旧账号 → 绝不自动覆盖；必须 --adopt-account <id>（同 provider 且未绑定他人）。
 *   - 完全没有当前身份账号 → POST 追加（不动旧号）。
 * dry-run 只发 GET（无 provider 也不 POST），零写入。
 * 绝不 find 首号、绝不跨 provider 用 tokenTail 兜底。
 */
export async function syncQuWorkAccount(engine, { llmToken, identityHash, friendlyName = "", adoptAccountId = null, dryRun = false }) {
  // dry-run 无 provider：直接返回计划，绝不触发创建 POST
  if (dryRun) {
    const existing = await findProvider(engine, { baseUrl: QURWORK_BASE_URL, name: PROVIDER_NAME });
    if (!existing?.id) {
      return {
        providerId: null, provider: null, created: true, accountId: null,
        tokenSynced: false, accountCreated: true, action: "create(dry-run)",
      };
    }
  }

  const { provider, created, firstAccountId } = await ensureProvider(engine, { llmToken, identityHash, friendlyName });
  const providerId = String(provider.id);

  const accounts = await listAccounts(engine);
  const mine = accounts.filter((a) => String(a.provider) === providerId);
  const wantName = markerName(identityHash, friendlyName);
  const mineMarked = mine.map((a) => ({ account: a, hash: parseMarker(a.name) }));
  const existingList = mineMarked.filter((x) => x.hash === identityHash).map((x) => x.account);
  if (existingList.length > 1) {
    throw new Error(
      `该 provider 名下有 ${existingList.length} 个同身份 marker 账号（id=${existingList.map((a) => a.id).join(",")}），拒绝盲选，需人工合并`,
    );
  }
  const existing = existingList[0] ?? null;

  // adopt：把无 marker 的旧账号绑到当前身份（显式迁移，优先级高于同身份 PATCH）
  if (adoptAccountId != null) {
    const target = mine.find((a) => String(a.id) === String(adoptAccountId));
    if (!target) throw new Error(`--adopt-account ${adoptAccountId} 不在该 provider 名下，拒绝迁移`);
    const boundHash = parseMarker(target.name);
    if (boundHash && boundHash !== identityHash) {
      throw new Error(`--adopt-account ${adoptAccountId} 已绑定其他身份，拒绝迁移`);
    }
    if (existing && String(existing.id) !== String(target.id)) {
      throw new Error(`当前身份已有账号 ${existing.id}，无法再 adopt ${adoptAccountId}`);
    }
    if (dryRun) {
      return { providerId, provider, created, accountId: String(target.id), tokenSynced: true, accountCreated: false, action: "adopt(dry-run)" };
    }
    const patch = await engine(`/api/accounts/${encodeURIComponent(target.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ apiKey: llmToken, name: wantName }),
    });
    if (patch.status !== 200 && patch.status !== 201) throw httpError("迁移旧账号", patch);
    return { providerId, provider, created, accountId: String(target.id), tokenSynced: true, accountCreated: false, action: "adopt" };
  }

  if (dryRun) {
    // dry-run 只读：无 marker 旧号不报错，只报告会被阻断，便于预判
    const unmarked = mine.filter((a) => !parseMarker(a.name));
    const action = existing
      ? "patch(dry-run)"
      : unmarked.length
        ? "blocked-legacy(dry-run)"
        : "create(dry-run)";
    return {
      providerId,
      provider,
      created,
      accountId: existing ? String(existing.id) : (firstAccountId ?? null),
      tokenSynced: !!existing || !!firstAccountId,
      accountCreated: !existing && !!firstAccountId,
      action,
    };
  }

  if (existing) {
    // 刚原子创建并绑定 marker 的首账号：归当前身份新建
    if (created && firstAccountId && String(existing.id) === String(firstAccountId)) {
      return { providerId, provider, created, accountId: String(existing.id), tokenSynced: true, accountCreated: true, action: "atomic" };
    }
    // 同身份：定向 PATCH 仅该 id（不再比对 tokenTail，直接保证凭证最新）
    const patch = await engine(`/api/accounts/${encodeURIComponent(existing.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ apiKey: llmToken, ...(friendlyName ? { name: wantName } : {}) }),
    });
    if (patch.status !== 200 && patch.status !== 201) throw httpError("同步 llmToken", patch);
    return { providerId, provider, created, accountId: String(existing.id), tokenSynced: true, accountCreated: false, action: "patch" };
  }

  // 原子首账号：刚创建且已绑 marker，归当前身份
  if (firstAccountId) {
    return { providerId, provider, created, accountId: String(firstAccountId), tokenSynced: true, accountCreated: true, action: "atomic" };
  }

  const unmarked = mine.filter((a) => !parseMarker(a.name));
  if (unmarked.length) {
    throw new Error(
      `该 provider 名下有 ${unmarked.length} 个无 marker 旧账号（id=${unmarked.map((a) => a.id).join(",")}），` +
        `不自动覆盖；请用 --adopt-account <id> 显式迁移，或确认它们属于其他身份。`,
    );
  }

  // 新身份：POST 追加
  const post = await engine("/api/accounts", {
    method: "POST",
    body: JSON.stringify({ provider: providerId, apiKey: llmToken, name: wantName }),
  });
  if (post.status !== 200 && post.status !== 201) throw httpError("追加账号", post);
  const newAcc = unwrap(post, "account");
  return { providerId, provider, created, accountId: String(newAcc?.id ?? ""), tokenSynced: true, accountCreated: true, action: "create" };
}

/**
 * 一次网关流式 + 工具选择验证（自建无副作用工具 get_time）。
 * 返回 { ok, content, toolCalls, model, usage }；401/402/403 不重试直接抛。
 */
export async function gatewaySmokeTest(alias = QURWORK_PUBLIC_ALIAS) {
  const token = adminToken();
  const res = await fetch(`${PLATFORM_BASE}/gw/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: alias,
      stream: true,
      messages: [{ role: "user", content: "调用 get_time 工具查询当前时间。" }],
      tools: [
        {
          type: "function",
          function: {
            name: "get_time",
            description: "返回当前本地时间，无参数",
            parameters: { type: "object", properties: {}, required: [] },
          },
        },
      ],
      tool_choice: "auto",
      max_tokens: 256,
    }),
    signal: AbortSignal.timeout(60_000),
  });

  if ([401, 402, 403].includes(res.status)) {
    throw new Error(`网关拒绝（HTTP ${res.status}），不重试`);
  }
  if (!res.ok) {
    await res.text().catch(() => "");
    throw new Error(`网关调用失败：HTTP ${res.status}`);
  }

  let content = "";
  const toolCalls = [];
  let model = null;
  let usage = null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") continue;
      let chunk;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }
      if (chunk.model) model = chunk.model;
      if (chunk.usage) usage = chunk.usage;
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (typeof delta.content === "string") content += delta.content;
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? toolCalls.length;
          toolCalls[idx] = toolCalls[idx] ?? { id: "", name: "", arguments: "" };
          if (tc.id) toolCalls[idx].id = tc.id;
          const fn = tc.function ?? {};
          if (fn.name) toolCalls[idx].name = fn.name;
          if (fn.arguments) toolCalls[idx].arguments += fn.arguments;
        }
      }
    }
  }
  return { ok: true, content, toolCalls: toolCalls.filter(Boolean), model, usage };
}

async function listAndPrint(engine) {
  let provider = null;
  try {
    provider = await findProvider(engine, { baseUrl: QURWORK_BASE_URL, name: PROVIDER_NAME });
  } catch (error) {
    if (AS_JSON) console.log(JSON.stringify({ providerId: null, accounts: [], error: String(error.message) }));
    else console.log(`列出提供商失败：${error.message}`);
    return;
  }
  if (!provider?.id) {
    if (AS_JSON) console.log(JSON.stringify({ providerId: null, accounts: [] }));
    else console.log("池内暂无 QuWork 提供商。");
    return;
  }
  const accounts = await listAccounts(engine);
  const mine = accounts.filter((a) => String(a.provider) === String(provider.id));
  if (AS_JSON) {
    console.log(JSON.stringify({
      providerId: String(provider.id),
      accounts: mine.map((a) => ({ id: String(a.id), name: String(a.name ?? ""), identityHash: parseMarker(a.name) })),
    }));
    return;
  }
  if (!mine.length) {
    console.log(`提供商 id=${provider.id} 名下暂无账号。`);
    return;
  }
  console.log(`提供商 id=${provider.id}（${provider.name}）名下账号：`);
  for (const a of mine) {
    const hash = parseMarker(a.name);
    console.log(`  id=${a.id} name=${a.name}${hash ? ` 身份=${hash.slice(0, 12)}…` : "（无 marker 旧号）"}`);
  }
}

async function main() {
  if (DO_HELP) {
    printHelp();
    return;
  }

  const key = engineKey();
  const engine = makeEngine(key);

  if (DO_LIST) {
    await listAndPrint(engine);
    return;
  }

  const { llmToken, accessToken, expiresAt, userId } = readQuWorkToken(DB_PATH);
  // 不打印任何 token 片段；身份只展示 userId 与其稳定 hash 前缀
  const identityHash = identityHashFor(userId);
  if (!AS_JSON) {
    console.log(
      `QuWork 客户端会话：userId=${userId}，身份=${identityHash.slice(0, 12)}…，` +
        `accessToken ${accessToken ? "有" : "无"}，expiresAt ${expiresAt ?? "-"}`,
    );
  }

  if (DRY_RUN) {
    const r = await syncQuWorkAccount(engine, {
      llmToken, identityHash, friendlyName: FRIENDLY_NAME, adoptAccountId: ADOPT_ACCOUNT, dryRun: true,
    });
    if (AS_JSON) {
      console.log(JSON.stringify({
        dryRun: true,
        providerId: r.providerId,
        accountId: r.accountId,
        identityHash,
        action: r.action,
      }));
      return;
    }
    console.log(
      r.providerId
        ? `[dry-run] 已有提供商：id=${r.providerId}（将复用，不重建）`
        : `[dry-run] 未找到提供商（将创建 ${PROVIDER_NAME} @ ${QURWORK_BASE_URL}，原子首账号带 marker）`,
    );
    console.log(`[dry-run] 计划动作=${r.action}（dry-run 只发 GET，零写入，不调用网关）。`);
    return;
  }

  const r = await syncQuWorkAccount(engine, {
    llmToken, identityHash, friendlyName: FRIENDLY_NAME, adoptAccountId: ADOPT_ACCOUNT, dryRun: false,
  });
  await syncModels(engine, r.provider);
  const payload = {
    providerId: r.providerId,
    accountId: r.accountId,
    created: r.created,
    accountCreated: r.accountCreated,
    tokenSynced: r.tokenSynced,
    alias: QURWORK_PUBLIC_ALIAS,
  };
  if (AS_JSON) {
    console.log(JSON.stringify(payload));
    return;
  }
  console.log(
    `提供商 ${r.created ? "已创建" : "已复用"}：id=${r.providerId}；账号 ${r.accountId}（${r.action}）；` +
      `别名 ${QURWORK_PUBLIC_ALIAS} → ${QURWORK_MODEL}（merge，不覆盖整表）`,
  );

  if (DO_CALL) {
    const result = await gatewaySmokeTest();
    console.log(
      `网关流式+工具验证：model=${result.model ?? "-"}，content="${result.content.trim().slice(0, 80)}"，` +
        `toolCalls=${result.toolCalls.length ? "有" : "无"}`,
    );
  }
}

const isMain = import.meta.url && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((error) => {
    console.error(`✗ ${(error && error.message) || error}`);
    process.exit(1);
  });
}
