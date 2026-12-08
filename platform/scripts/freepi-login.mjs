// free-pi 登录取 JWT：浏览器授权（connect）优先，拿不到再退回 GitHub device code。
//
// 用法：
//   node scripts/freepi-login.mjs                       # 打印链接 + 确认码，轮询到 JWT
//   node scripts/freepi-login.mjs --out data/x.jwt      # 拿到后写文件
//   node scripts/freepi-login.mjs --onboard             # 拿到后自动跑 onboard-freepi.mjs 入池
//   node scripts/freepi-login.mjs --device              # 强制 GitHub device code
//
// 坑（2026-12-07 实测）：
//   - 轮询端点必须是 /auth/connect/poll；用 /auth/token 会 404 unknown session
//   - 轮询前必须先 POST /auth/consent {session_id, consent_version:"4"}，否则同样 unknown session
//   - 访客通道（POST /auth/guest）全站 disabled，只能真实登录
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.FREEPI_BASE_URL || "https://api.freepi.ai";
const CLI_VERSION = process.env.FREEPI_CLI_VERSION || "0.6.30";
const CONSENT_VERSION = process.env.FREEPI_CONSENT_VERSION || "4";
const here = dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const value = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : undefined;
};

const outFile = value("out");
const onboard = flag("onboard");
const forceDevice = flag("device");

async function post(path, body, token) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-client-version": CLI_VERSION,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    redirect: "error",
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json, text };
}

async function pollForToken(path, sessionId, secret, interval, expiresIn, token) {
  const deadline = Date.now() + Math.min(expiresIn, 1500) * 1000;
  let dots = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, (interval || 3) * 1000));
    const res = await post(path, {
      session_id: sessionId,
      ...(secret ? { poll_secret: secret } : {}),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
    }, token);
    if (res.status === 200 && (res.json?.status === "pending" || res.json?.status === undefined && !res.json?.token)) {
      if (++dots % 30 === 0) process.stdout.write(`\n[${new Date().toISOString()}] 仍在等待授权…\n`);
      else process.stdout.write(".");
      continue;
    }
    return res;
  }
  return null;
}

function decodeJwt(token) {
  try {
    const part = String(token).split(".")[1];
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch { return null; }
}

async function connectFlow() {
  const start = await post("/auth/connect/start", {
    consent_version: CONSENT_VERSION,
    client: { os: process.platform === "win32" ? "windows" : process.platform, cli_version: CLI_VERSION },
  });
  if (start.status !== 200) throw new Error(`connect/start 失败：HTTP ${start.status} ${start.text?.slice(0, 160)}`);
  const s = start.json;
  // 落盘一份会话信息：stdout 重定向时会块缓冲，外部工具读不到早段输出
  writeFileSync(join(here, "..", "data", "freepi-login-session.json"), `${JSON.stringify({
    stage: "started", ...s,
  }, null, 2)}\n`, "utf8");
  console.log(`\n打开：${s.connect_url}\n确认码：${s.confirm_code}\n有效期：${Math.round(s.expires_in / 60)} 分钟\n`);
  const consent = await post("/auth/consent", { session_id: s.session_id, consent_version: CONSENT_VERSION });
  if (consent.status !== 200) throw new Error(`consent 失败：HTTP ${consent.status}`);
  const polled = await pollForToken("/auth/connect/poll", s.session_id, s.poll_secret, s.interval, s.expires_in, s.token);
  if (!polled) throw new Error("授权超时，链接已失效");
  if (polled.status !== 200 || !polled.json?.token) {
    writeFileSync(join(here, "..", "data", "freepi-login-session.json"), `${JSON.stringify({
      stage: "failed", ...s, reply: polled?.json ?? polled?.text,
    }, null, 2)}\n`, "utf8");
    throw new Error(`授权未完成：HTTP ${polled.status} ${JSON.stringify(polled.json)?.slice(0, 160)}`);
  }
  writeFileSync(join(here, "..", "data", "freepi-login-session.json"), `${JSON.stringify({
    stage: "done", session_id: s.session_id, confirm_code: s.confirm_code, connect_url: s.connect_url,
    user_id: decodeJwt(polled.json.token)?.sub ?? null,
  }, null, 2)}\n`, "utf8");
  return polled.json.token;
}

async function deviceFlow() {
  const start = await post("/auth/github/device", {});
  if (start.status !== 200) throw new Error(`github/device 失败：HTTP ${start.status} ${start.text?.slice(0, 160)}`);
  const s = start.json;
  console.log(`\n打开：${s.verification_uri_complete || s.verification_uri}\n设备码：${s.user_code}\n有效期：${Math.round(s.expires_in / 60)} 分钟\n`);
  const consent = await post("/auth/consent", { session_id: s.session_id, consent_version: CONSENT_VERSION });
  if (consent.status !== 200) throw new Error(`consent 失败：HTTP ${consent.status}`);
  const polled = await pollForToken("/auth/token", s.session_id, undefined, s.interval, s.expires_in);
  if (!polled) throw new Error("授权超时");
  if (!polled.json?.token) throw new Error(`授权未完成：HTTP ${polled.status} ${JSON.stringify(polled.json)?.slice(0, 160)}`);
  return polled.json.token;
}

const token = forceDevice ? await deviceFlow() : await connectFlow();
const claims = decodeJwt(token);
console.log(`\nJWT 已取得（sub ${String(claims?.sub).slice(0, 8)}…，exp ${claims?.exp ? new Date(claims.exp * 1000).toISOString() : "?"}）`);
if (outFile) {
  writeFileSync(outFile, `${token}\n`, "utf8");
  console.log(`已写入 ${outFile}`);
}
console.log(token);

if (onboard) {
  const res = spawnSync(process.execPath, [join(here, "onboard-freepi.mjs"), "--token", token], {
    stdio: "inherit",
    cwd: dirname(here),
  });
  process.exitCode = res.status ?? 1;
}
