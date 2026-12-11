// Nuwax 密码登录换票：用 登录名+密码 拿一张新 ticket，更新对应账号快照。
//
// 关键实测（2026-12-11）：
//   - POST /api/user/passwordLogin {phoneOrEmail, password} 成功时从 Set-Cookie 返回 ticket，
//     body 里没有 token。验证码 captchaVerifyParam 非必需（错密码时直接返回业务码 0001）。
//   - 密码登录换票**不顶掉其它会话**：用它登录第二号后，第一号桌面票仍有效。
//     所以可以让一个号靠桌面保活、另一个号靠密码登录自动换票，两者长期共存。
//   - 登录名必须是 user<id> 形式（第二号 user1796966971 成功）；手机号/纯数字 id 失败。
//
// 用法：
//   node scripts/nuwax-login.mjs --account 1796966971 --user user1796966971 --password 12345678
//   node scripts/nuwax-login.mjs --account 1796966971            # 从快照里的 login/password 读
// 快照：data/nuwax-sessions/<accountId>.json（会更新 token/exp/capturedAt，保留 login 字段）

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const DATA_DIR = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const SESSIONS_DIR = process.env.NUWAX_SESSIONS_DIR || join(DATA_DIR, "nuwax-sessions");
const site = (process.env.NUWAX_SITE || "https://agent.nuwax.com").replace(/\/+$/, "");

const argv = process.argv.slice(2);
function flag(name, fallback = "") {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  const inline = argv.find((a) => a.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
}
function mask(v) { return typeof v === "string" && v.length > 12 ? `${v.slice(0, 8)}***${v.slice(-6)}` : "***"; }

async function passwordLogin(login, password) {
  const res = await fetch(`${site}/api/user/passwordLogin`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "Nuwax/3.3.0" },
    body: JSON.stringify({ phoneOrEmail: login, password }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch { /* keep raw */ }
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
  const ticketCookie = cookies.find((c) => /^ticket=/.test(c));
  const token = ticketCookie ? decodeURIComponent(ticketCookie.slice(7).split(";")[0]) : null;
  return { body, token };
}

async function main() {
  const accountId = flag("account");
  if (!accountId) throw new Error("缺 --account <账号id>");
  const file = join(SESSIONS_DIR, `${accountId}.json`);
  let snap = {};
  if (existsSync(file)) snap = JSON.parse(readFileSync(file, "utf8"));
  const login = flag("user") || snap.login || `user${accountId}`;
  const password = flag("password") || snap.password || process.env.NUWAX_PASSWORD || "";
  if (!password) throw new Error("缺 --password（或快照里没有 password 字段）");

  const { body, token } = await passwordLogin(login, password);
  if (body.code && body.code !== "0000") {
    throw new Error(`登录失败 code=${body.code} ${body.message || ""}（登录名=${login}；注意登录名须是 user<id>，密码须正确）`);
  }
  if (!token) throw new Error("登录成功但响应没有 ticket Cookie");
  const p = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  if (String(p.jti) !== String(accountId)) {
    throw new Error(`登录拿到的票 jti=${p.jti}，与 --account=${accountId} 不符，拒绝写快照`);
  }

  // 验证新票可用
  const info = await (await fetch(`${site}/api/user/info`, {
    headers: { authorization: `Bearer ${token}`, cookie: `ticket=${token}` },
    signal: AbortSignal.timeout(20_000),
  })).json().catch(() => ({}));
  if (info.code && info.code !== "0000") throw new Error(`新票验证失败 code=${info.code}`);

  const next = {
    ...snap,
    label: info.data?.userName || snap.label || login,
    accountId: String(accountId),
    phone: p.sub || snap.phone,
    token,
    login,
    password,
    capturedAt: new Date().toISOString(),
    exp: typeof p.exp === "number" ? new Date(p.exp * 1000).toISOString() : snap.exp,
    source: "password-login",
  };
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  try { chmodSync(file, 0o600); } catch { /* Windows 忽略 */ }
  console.log(`✅ 登录换票成功 [${next.label}] jti=${p.jti} ticket=${mask(token)} exp=${next.exp}`);
  console.log(`   快照已更新：${file}`);
}

main().catch((error) => { console.error(`登录失败：${error.message}`); process.exitCode = 1; });
