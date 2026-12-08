// apifuli 每日自动签到
//
// 用法：node scripts/apifuli-checkin.mjs [--accounts <凭据文件>]
//
// 凭据文件格式（每行）：邮箱<TAB>密码
//   779751800@qq.com	12345678
// 凭据文件默认 F:/apifuli-accounts/checkin-accounts.txt（不进仓库，gitignore 覆盖 F:/apifuli-accounts）
//
// 流程：
//   1. POST /api/v1/auth/login 换 access_token + refresh_token
//   2. GET  /api/v1/redeem/checkin?month=YYYY-MM 查当天是否已签
//   3. 未签则 POST /api/v1/redeem/checkin 领取
//   4. 结果写 data/logs/apifuli-checkin.log 与 data/apifuli-checkin-state.json
//
// 幂等：当天已签返回 409 CHECKIN_ALREADY_DONE，视为成功不报错。
// token 缓存：access_token 存在 state 文件里，剩余寿命 <10 分钟才重新登录（减少登录次数）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const BASE = process.env.APIFULI_BASE || "https://apifuli.com";
const DATA_DIR = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const LOG_FILE = join(DATA_DIR, "logs", "apifuli-checkin.log");
const STATE_FILE = join(DATA_DIR, "apifuli-checkin-state.json");
const DEFAULT_ACCOUNTS = "F:/apifuli-accounts/checkin-accounts.txt";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const ACCOUNTS_FILE = flag("accounts", DEFAULT_ACCOUNTS);

function log(line) {
  const text = `${new Date().toISOString()} ${line}`;
  console.log(text);
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${text}\n`, "utf8");
  } catch {
    /* 日志失败不阻断签到 */
  }
}

function readState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(state) {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  } catch {
    /* 状态写失败不阻断签到 */
  }
}

async function api(path, { method = "GET", token, body } = {}) {
  const headers = { "content-type": "application/json", "user-agent": UA };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body: json };
}

function currentMonth() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit" }).format(
    new Date(),
  );
}

// 登录拿 token。access_token 缓存且剩余寿命 >10 分钟时直接复用。
async function ensureToken(entry, state) {
  const cached = state.tokens?.[entry.email];
  if (cached?.accessToken && (cached.expiresAt ?? 0) - Date.now() > 10 * 60 * 1000) {
    return { token: cached.accessToken, cached: true };
  }
  const res = await api("/auth/login", { method: "POST", body: { email: entry.email, password: entry.password } });
  if (res.status !== 200 || !res.body?.data?.access_token) {
    return { error: `登录失败 HTTP ${res.status} ${res.body?.message || res.body?.raw || ""}`.trim() };
  }
  const data = res.body.data;
  state.tokens = state.tokens || {};
  state.tokens[entry.email] = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt: Date.now() + Number(data.expires_in || 86400) * 1000,
  };
  return { token: data.access_token, cached: false, user: data.user };
}

async function checkinAccount(entry, state) {
  const auth = await ensureToken(entry, state);
  if (auth.error) return { email: entry.email, ok: false, stage: "login", error: auth.error };

  const month = currentMonth();
  const status = await api(`/redeem/checkin?month=${month}&page=1&page_size=1`, { token: auth.token });
  if (status.status !== 200) {
    return { email: entry.email, ok: false, stage: "status", error: `HTTP ${status.status} ${status.body?.message || ""}`.trim() };
  }
  const info = status.body?.data || {};
  const balanceBefore = Number(info.balance ?? 0);

  if (info.checked_in) {
    return {
      email: entry.email,
      ok: true,
      already: true,
      reward: info.reward ?? null,
      streak: info.streak_day ?? null,
      date: info.date,
    };
  }

  const claim = await api("/redeem/checkin", { method: "POST", token: auth.token });
  if (claim.status === 409) {
    // 当天已签（可能是并发跑的另一个实例），算成功
    return { email: entry.email, ok: true, already: true, reward: claim.body?.data?.reward ?? null };
  }
  if (claim.status !== 200) {
    return {
      email: entry.email,
      ok: false,
      stage: "claim",
      error: `HTTP ${claim.status} ${claim.body?.message || claim.body?.raw || ""}`.trim(),
    };
  }
  const data = claim.body?.data || {};
  return {
    email: entry.email,
    ok: true,
    already: false,
    reward: data.reward ?? null,
    streak: data.streak_day ?? data.consecutive_days ?? null,
    balanceBefore,
  };
}

async function main() {
  if (!existsSync(ACCOUNTS_FILE)) {
    log(`skip：凭据文件不存在 ${ACCOUNTS_FILE}`);
    return 0;
  }
  const accounts = readFileSync(ACCOUNTS_FILE, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [email, password] = line.split(/\t|\s{1,}/);
      return { email: (email || "").trim(), password: (password || "").trim() };
    })
    .filter((entry) => entry.email && entry.password);

  if (!accounts.length) {
    log(`skip：凭据文件为空 ${ACCOUNTS_FILE}`);
    return 0;
  }

  const state = readState();
  let ok = 0;
  let fail = 0;
  const results = [];
  for (const entry of accounts) {
    try {
      const result = await checkinAccount(entry, state);
      results.push(result);
      if (result.ok) {
        ok += 1;
        log(
          `签到成功 ${result.email} | ${result.already ? "今日已签（跳过领取）" : "已领取"} | 奖励 ¥${result.reward ?? "-"} | 连签 ${result.streak ?? "-"} 天`,
        );
      } else {
        fail += 1;
        log(`签到失败 ${result.email} | 阶段=${result.stage} | ${result.error}`);
      }
    } catch (error) {
      fail += 1;
      log(`签到异常 ${result_email(entry)} | ${error.message}`);
    }
  }

  state.lastRunAt = new Date().toISOString();
  state.results = results.map((r) => ({
    email: r.email,
    ok: r.ok,
    already: r.already ?? null,
    reward: r.reward ?? null,
    streak: r.streak ?? null,
    error: r.error ?? null,
  }));
  writeState(state);

  log(`汇总：成功 ${ok}，失败 ${fail}，共 ${accounts.length}`);
  return fail > 0 ? 1 : 0;
}

function result_email(entry) {
  return entry?.email || "?";
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    log(`错误：${error.message}`);
    process.exitCode = 1;
  });
