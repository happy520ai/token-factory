// kimi 池恢复探针（单次探测版）：每次运行探测 4 把 key，记录状态变化。
// 由计划任务 Kimi-Recovery-Watch 每 10 分钟触发一次；状态与日志跨次持久化。
//
// 起因：api.kimi.com 不暴露任何额度/窗口端点（/coding/v1/usage 等 10+ 路径全 404，
// 429 的 retry-after 恒为 30s 占位值），恢复时间只能轮询得知。
//
// 日志：F:/token管理工厂/platform/data/logs/kimi-recovery.log（只记状态变化）
// 状态：F:/token管理工厂/platform/data/kimi-recovery-state.json
// 停止：创建 F:/token管理工厂/platform/data/kimi-recovery.stop
//
// 探测成本：max_tokens=16 + reasoning_effort=low，单轮 4 次 ≈ 几十 token。

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const DATA_DIR = "F:/token管理工厂/platform/data";
const LOG = `${DATA_DIR}/logs/kimi-recovery.log`;
const STOP_FILE = `${DATA_DIR}/kimi-recovery.stop`;
const KEYS_FILE = `${DATA_DIR}/kimi-watch-keys.txt`;
const STATE_FILE = `${DATA_DIR}/kimi-recovery-state.json`;

// 顺序与 keys 文件一致：k1..k4
const KEYS = [
  { tag: "k1", label: "登月者5067" },
  { tag: "k2", label: "登月者5063" },
  { tag: "k3", label: "登月者1527" },
  { tag: "k4", label: "登月者1526" },
];

const UPSTREAM = "https://api.kimi.com/coding/v1";

function ts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function log(line) {
  mkdirSync(`${DATA_DIR}/logs`, { recursive: true });
  appendFileSync(LOG, `${ts()} ${line}\n`, "utf8");
  console.log(`${ts()} ${line}`);
}

function loadKeys() {
  if (!existsSync(KEYS_FILE)) return [];
  return readFileSync(KEYS_FILE, "utf8")
    .split(/[\r\n,]+/)
    .map((v) => v.trim())
    .filter((v) => v && !v.startsWith("#"));
}

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

/** 轻探测：返回状态码 + 限额种类（5h / monthly 区分得靠错误正文）。 */
async function probe(key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const res = await fetch(`${UPSTREAM}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "kimi-for-coding",
        messages: [{ role: "user", content: "只回复：好" }],
        max_tokens: 16,
        reasoning_effort: "low",
        stream: false,
      }),
      signal: controller.signal,
    });
    const text = res.ok ? "" : await res.text().catch(() => "");
    return { status: res.status, monthly: /monthly usage limit/i.test(text) };
  } catch (error) {
    return { status: error.name === "AbortError" ? 0 : -1, monthly: false };
  } finally {
    clearTimeout(timer);
  }
}

function classify(result) {
  const { status, monthly } = result;
  if (status === 200) return "OK";
  if (status === 429) return monthly ? "QUOTA_MONTH" : "QUOTA_5H";
  if (status === 403) return "CONCURRENCY"; // 并发占用（自愈型）
  if (status === 401) return "DEAD";
  if (status === 0) return "TIMEOUT";
  return `HTTP${status}`;
}

async function main() {
  if (existsSync(STOP_FILE)) return;
  const keys = loadKeys();
  if (keys.length === 0) {
    log(`探针未找到密钥文件 ${KEYS_FILE}，退出`);
    process.exitCode = 1;
    return;
  }

  const prevState = readState();
  const nextState = {};
  let okCount = 0;

  for (let i = 0; i < keys.length; i += 1) {
    const meta = KEYS[i] ?? { tag: `k${i + 1}`, label: "" };
    const result = await probe(keys[i]);
    const cls = classify(result);
    okCount += cls === "OK" ? 1 : 0;
    nextState[meta.tag] = { cls, status: result.status, at: ts() };

    const prev = prevState[meta.tag];
    if (!prev || prev.cls !== cls) {
      log(`${meta.tag}${meta.label ? " " + meta.label : ""}: ${prev ? `${prev.cls}(${prev.status}) -> ` : "首次 "}${cls}(${result.status})`);
      if (prev && prev.cls !== "OK" && cls === "OK") {
        log(`⭐ ${meta.tag} ${meta.label} 已恢复可用（探测间隔 10 分钟，恢复时刻误差 ≤10 分钟）`);
      }
    }
    await new Promise((r) => setTimeout(r, 1200)); // 串行探测，避免互相挤占并发槽
  }

  writeFileSync(STATE_FILE, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
  if (okCount === keys.length) {
    log(`全部 ${keys.length} 把 key 恢复可用`);
  }
  console.log(`本轮：OK ${okCount}/${keys.length}（${Object.entries(nextState).map(([k, v]) => `${k}=${v.cls}`).join(", ")}）`);
}

main().catch((error) => {
  log(`探针异常：${error.message}`);
  process.exitCode = 1;
});
