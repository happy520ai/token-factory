#!/usr/bin/env node
// 星驰出口健康巡检 + 自动修复。
//
// 为什么需要（2026-12-03 事故复盘）：
//   星驰 238 把 key 全部有效，直连上游 200/4s，但 Magpie 被系统代理带走，
//   Clash 把 xingchiapi.com 匹配到已死的「三毛机场2.0」节点（上游
//   42.200.177.148:8443 全程 i/o timeout），表现为每个请求挂 303 秒、
//   tries=60、499 客户端取消。从节点死亡到用户察觉，间隔了 1.5 小时。
//
// 这里的职责：把「故障发现」从用户感知（小时级）缩短到主动探测（分钟级），
// 并在确认是出口问题后自动切走死节点。
//
// 判定分层（关键：出口故障 ≠ 余额耗尽 ≠ key 失效）：
//   出口坏   直连 200，但经代理挂死/超时  → 切节点 + 强制直连
//   余额空   直连返回 402/余额字段为 0    → 报账务问题，不动代理
//   key 坏   直连 401/403                 → 报 key 问题，不动代理
//   全好    直连与经代理都 200             → 什么都不做
//
// 用法：
//   node scripts/xingchi-egress-guard.mjs              # 巡检 + 必要时自动修复
//   node scripts/xingchi-egress-guard.mjs --dry-run    # 只报告，不改任何东西
//   node scripts/xingchi-egress-guard.mjs --json       # 机器可读输出
//
// 退出码：0 用户链路可用（含仅直连/代理探针降级）；1 用户链路故障；2 脚本错误
//
// 安全边界：
//   - 只读 key（从 Magpie 配置读），不新增/删除 key、不改 balances。
//   - 自动修复只动 Clash 的节点选择与规则，永远不删 provider、不删 key。
//   - 探活用的是池内真实 key 但请求极小（"ping"），不会烧额度。

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = process.env.PLATFORM_DATA_DIR || join(ROOT, "data");
const LOG_FILE = join(DATA, "logs", "xingchi-egress-guard.log");
const SNAPSHOT_FILE = join(DATA, "xingchi-egress-guard.json");
const RESTART_FILE = join(DATA, "xingchi-egress-restart.json");
const RESTART_COOLDOWN_MS = 30 * 60_000;
const MAGPIE_CFG = join(DATA, "engines", "magpie", "config", "magpie", "providers.json");

const ARGV = process.argv.slice(2);
const DRY_RUN = ARGV.includes("--dry-run");
const JSON_OUT = ARGV.includes("--json");

// 探测预算。挂死的请求要等到自己超时才有结论，所以探针必须给一个比
// 「正常响应」宽得多、但比「用户等 303 秒」短得多的上限。
const DIRECT_TIMEOUT_MS = 30_000;
const PROXIED_TIMEOUT_MS = 25_000;
// Magpie 路径的预算要够跑完一次正常生成，但必须远小于事故时的 303s，
// 否则巡检本身会变成第二个慢点。2026-12-06 实测：上游冷却后的首个
// 3425 请求 52s，随后两次 5.9s / 3.4s —— 45s 会把冷启动误判成路径坏。
const MAGPIE_TIMEOUT_MS = 90_000;
const PROXY_URL = process.env.XINGCHI_EGRESS_PROXY || "http://127.0.0.1:7897";
const CLASH_API = process.env.CLASH_API || "http://127.0.0.1:9097";
const CLASH_SECRET = process.env.CLASH_SECRET || "set-your-secret";
// 首选节点组：订阅里「三毛机场2.0」是 select 组，订阅更新后会重置回
// 死节点，所以巡检要能把它切回自动选择组。
const CLASH_PRIMARY_GROUP = process.env.CLASH_PRIMARY_GROUP || "三毛机场2.0";
const CLASH_FALLBACK_GROUP = process.env.CLASH_FALLBACK_GROUP || "♻️ 自动选择";

const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.join(" ")}`;
  if (!JSON_OUT) console.log(line);
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, line + "\n");
  } catch {
    /* logging must never break the guard */
  }
};

/**
 * All active pool keys, primary first and deduplicated.
 *
 * A single key is not a valid probe for the pool: one `USER_INACTIVE` key at
 * index 0 made this guard classify the whole egress as `key_rejected` and skip
 * `restartMagpie` even while the Magpie path was timing out at 45 s (measured
 * 2026-12-05). Try a few keys before blaming the egress, and never print them.
 */
function readPoolKeys() {
  if (!existsSync(MAGPIE_CFG)) return [];
  const cfg = JSON.parse(readFileSync(MAGPIE_CFG, "utf8"));
  const list = Array.isArray(cfg) ? cfg : (cfg.providers || Object.values(cfg));
  const p = list.find((x) => x.id === "xingchi");
  if (!p) return [];
  const keys = (p.keys || []).map((k) => (typeof k === "string" ? k : k?.key)).filter(Boolean);
  if (typeof p.key === "string" && p.key) keys.unshift(p.key);
  return [...new Set(keys)];
}

/** One reachable key is enough to judge the path; any per-key status only describes that key. */
async function probeWithSomeKey(keys, probe) {
  let last = { ok: false, status: 0, ms: 0, error: "no key" };
  // Three attempts keep the worst case (3×30 s direct + 3×25 s proxied + 90 s
  // Magpie) inside the scheduled task's 5-minute execution limit.
  //
  // Every non-200 is retried with the next key: a per-key 400/5xx says nothing
  // about the egress. 2026-12-06 实测：首把 key USER_INACTIVE，第二把对
  // 非流式 /v1/responses 回 400，旧逻辑把 400 当成「直连不可达」直接返回，
  // 导致巡检整天误报并且永远走不到 magpie_path_broken 分支。
  for (const key of keys.slice(0, 3)) {
    last = await probe(key);
    if (last.ok) return last;
  }
  return last;
}

/**
 * 一次最小真实请求。走 Node 内置 fetch（不经环境代理），所以结果反映
 * 「直连是否可用」。magpie 的 provider 要求 codex_cli_rs UA 过客户端白名单。
 *
 * 必须带 `stream: true`：2026-12-06 实测 xingchiapi 已停用 /v1/chat/completions，
 * 且 /v1/responses 的非流式请求回 400 `Upstream request failed`；同一请求
 * 加 stream 后 200/约 4s。旧探针用非流式，于是每次巡检都误报直连不可达。
 */
async function probeDirect(key) {
  const started = Date.now();
  try {
    const res = await fetch("https://xingchiapi.com/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "User-Agent": "codex_cli_rs/0.20.0",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "ping", max_output_tokens: 16, stream: true }),
      signal: AbortSignal.timeout(DIRECT_TIMEOUT_MS),
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - started, body: body.slice(0, 200) };
  } catch (err) {
    return { ok: false, status: 0, ms: Date.now() - started, error: String(err?.message || err).slice(0, 160) };
  }
}

/**
 * 经代理的一次最小真实请求。用 curl 而不是 fetch：Node 的 fetch 不读
 * HTTP_PROXY，测不出「经代理」这条路径。系统 curl 支持 -x。
 */
function probeProxied(key) {
  const started = Date.now();
  const curl = join(process.env.SystemRoot || "C:\\Windows", "System32", "curl.exe");
  const args = [
    "-s", "--max-time", String(Math.ceil(PROXIED_TIMEOUT_MS / 1000)),
    "-x", PROXY_URL,
    "-o", "NUL", "-w", "%{http_code}",
    "-X", "POST", "https://xingchiapi.com/v1/responses",
    "-H", "Content-Type: application/json",
    "-H", "Accept: text/event-stream",
    "-H", "User-Agent: codex_cli_rs/0.20.0",
    "-H", `Authorization: Bearer ${key}`,
    "-d", JSON.stringify({ model: "gpt-6.1-sol", input: "ping", max_output_tokens: 16, stream: true }),
  ];
  try {
    const out = execFileSync(curl, args, { encoding: "utf8", timeout: PROXIED_TIMEOUT_MS + 5_000, windowsHide: true });
    const status = Number(out.trim());
    return { ok: status === 200, status, ms: Date.now() - started };
  } catch (err) {
    // curl 非 0 退出 = 超时/TLS 失败，正是「出口挂死」的形态。
    const stdout = err?.stdout ? String(err.stdout).trim() : "";
    const status = Number(stdout) || 0;
    return {
      ok: false,
      status,
      ms: Date.now() - started,
      error: String(err?.message || err).slice(0, 160),
    };
  }
}

async function clashGet(path) {
  const res = await fetch(`${CLASH_API}${path}`, {
    headers: { Authorization: `Bearer ${CLASH_SECRET}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`clash GET ${path} -> ${res.status}`);
  return res.json();
}

async function clashSwitchGroup(group, target) {
  const res = await fetch(`${CLASH_API}/proxies/${encodeURIComponent(group)}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${CLASH_SECRET}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: target }),
    signal: AbortSignal.timeout(8_000),
  });
  return res.status === 204;
}

/**
 * 把 xingchiapi.com 钉成直连。这是本脚本能「自动修复」的核心动作：
 * 出口层一旦 DIRECT，任何节点死亡都影响不到星驰。
 *
 * 判定用 Clash 运行时的 /rules（权威：真实生效的规则表 + 命中计数），
 * 增强档文件只作为「下次订阅重渲染后会不会还在」的持久性检查。
 */
async function ensureDirectRule() {
  let runtime = { present: false, reason: "runtime rules unavailable" };
  try {
    const rules = await clashGet("/rules");
    const list = Array.isArray(rules) ? rules : (rules.rules || []);
    const hit = list.find(
      (r) =>
        /xingchiapi\.com/i.test(String(r.payload ?? "")) &&
        String(r.proxy ?? "").toUpperCase() === "DIRECT",
    );
    runtime = {
      present: Boolean(hit),
      hitCount: hit?.extra?.hitCount ?? 0,
      lastHit: hit?.extra?.hitAt ?? null,
      reason: hit ? "live DIRECT rule" : "no DIRECT rule in runtime rules",
    };
  } catch (err) {
    runtime.reason = `runtime rules error: ${String(err?.message || err).slice(0, 100)}`;
  }

  // Clash 的规则增强档会被订阅更新重渲染，所以规则本身必须落在增强档里，
  // 不能只改合并产物。这里读回增强档确认它在位。
  const rulesFile =
    process.env.CLASH_RULES_PROFILE ||
    join(
      process.env.APPDATA || "",
      "io.github.clash-verge-rev.clash-verge-rev",
      "profiles",
      "rI5YLFYGlTUj.yaml",
    );
  let persistent = { present: false, file: rulesFile };
  if (existsSync(rulesFile)) {
    const text = readFileSync(rulesFile, "utf8");
    persistent.present = /DOMAIN-SUFFIX,\s*xingchiapi\.com,\s*DIRECT/i.test(text);
  }

  return {
    applied: runtime.present && persistent.present,
    runtime,
    persistent,
    file: rulesFile,
  };
}

/**
 * OS 代理绕过列表（Windows ProxyOverride）。
 *
 * 这一层容易被第三方抹掉：Clash Verge 在启动或切换系统代理时会按自己的
 * `system_proxy_bypass` 设置重写这个注册表值（实测 2026-12-03：改完
 * verge.yaml 它不热重载，要重启 Verge 才生效）。Magpie 的插件正是按这个
 * 列表重建 NO_PROXY，所以它在，就等于 Magpie 直连。
 *
 * 注意：Clash 的 DIRECT 规则已经独立足够（实测把 OS 列表清掉后，经代理
 * 请求仍是 200/4s），所以这一层是冗余保险，不是单点依赖。
 */
function checkOsBypass() {
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "(Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings').ProxyOverride",
      ],
      { encoding: "utf8", timeout: 10_000, windowsHide: true },
    );
    const value = String(out || "").trim();
    return { present: /xingchiapi\.com/i.test(value), value };
  } catch (err) {
    return { present: false, value: "", error: String(err?.message || err).slice(0, 100) };
  }
}

function repairOsBypass() {
  const ps = [
    "$p='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';",
    "$cur=(Get-ItemProperty -Path $p).ProxyOverride;",
    "if($cur -notmatch 'xingchiapi'){",
    "  Set-ItemProperty -Path $p -Name ProxyOverride -Value ($cur.TrimEnd(';')+';xingchiapi.com;.xingchiapi.com');",
    "  Write-Output 'UPDATED';",
    "} else { Write-Output 'ALREADY_PRESENT' }",
  ].join(" ");
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    return String(out || "").trim();
  } catch (err) {
    return `FAILED: ${String(err?.message || err).slice(0, 120)}`;
  }
}

/**
 * 规则缺失时自动补写。两处都要写：
 *   - 增强档（profiles/rI5YLFYGlTUj.yaml）：订阅更新重渲染时靠它保住规则，
 *     这是持久性来源；
 *   - 合并产物（clash-verge.yaml）：mihomo 实际加载的文件，改完要 reload。
 */
async function repairDirectRule(rule, actions) {
  const ruleLine = "- DOMAIN-SUFFIX,xingchiapi.com,DIRECT";
  try {
    if (rule.persistent && !rule.persistent.present && existsSync(rule.file)) {
      const text = readFileSync(rule.file, "utf8");
      if (!/xingchiapi\.com/i.test(text)) {
        const updated = text.replace(/^prepend:\s*\[\s*\]$/m, `prepend:\n  - DOMAIN-SUFFIX,xingchiapi.com,DIRECT`);
        writeFileSync(rule.file, updated);
        log("REPAIR wrote rules profile:", rule.file);
        actions.push(`rules profile updated: ${rule.file}`);
      }
    }
  } catch (err) {
    log("REPAIR rules profile failed:", String(err?.message || err).slice(0, 160));
  }
  try {
    const liveFile = process.env.CLASH_LIVE_CONFIG ||
      join(
        process.env.APPDATA || "",
        "io.github.clash-verge-rev.clash-verge-rev",
        "clash-verge.yaml",
      );
    if (existsSync(liveFile)) {
      const text = readFileSync(liveFile, "utf8");
      if (!/DOMAIN-SUFFIX,xingchiapi\.com,DIRECT/i.test(text)) {
        const updated = text.replace(/^rules:\s*$/m, `rules:\n${ruleLine}`);
        writeFileSync(liveFile, updated);
        log("REPAIR wrote live config:", liveFile);
        actions.push(`live config updated: ${liveFile}`);
        await fetch(`${CLASH_API}/configs?force=true`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${CLASH_SECRET}`, "Content-Type": "application/json" },
          body: JSON.stringify({ path: liveFile.replace(/\\/g, "/") }),
          signal: AbortSignal.timeout(10_000),
        });
        log("REPAIR reloaded clash config");
      }
    }
  } catch (err) {
    log("REPAIR live config failed:", String(err?.message || err).slice(0, 160));
  }
}

/**
 * 经 Magpie 真实路径的一次最小请求。
 *
 * 这是用户实际走的那条路（ZCode → 8480 → 3425 → 上游），也是唯一能发现
 * 「Magpie 自己的出口配置坏了」的探针：直连好、经系统代理好，但 Magpie
 * 仍然挂——2026-12-03 的事故正是这种形态（直连 200/4s，经代理 200/4s，
 * 但 Magpie 每个请求挂 303 秒）。只看前两个探针会漏判。
 *
 * 走 3425 而不是 8480：8480 需要 token，而且它自己还有 pre-trim 等逻辑，
 * 失败原因会混在一起。3425 是 Magpie 的原生网关，结论最干净。
 */
async function probeMagpie(key) {
  const started = Date.now();
  const base = process.env.MAGPIE_GATEWAY || "http://127.0.0.1:3425";
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "xingchi/gpt-6.1-sol",
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 16,
      }),
      signal: AbortSignal.timeout(MAGPIE_TIMEOUT_MS),
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - started, body: body.slice(0, 160) };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      ms: Date.now() - started,
      error: String(err?.message || err).slice(0, 160),
    };
  }
}

/**
 * 重启 Magpie，让它按当前 OS 代理设置重建 NO_PROXY。
 *
 * 走平台自己的 Supervisor（POST /api/engines/magpie/restart），而不是
 * 直接杀进程：Supervisor 会同步状态、等健康端点、记日志。代价是会掐断
 * 正在挂着的会话，所以只在「直连好、经代理好、唯独 Magpie 路径挂」时
 * 才做——那说明引擎的出口配置确实坏了。
 */
async function restartMagpie() {
  const tokenFile = join(DATA, "admin-token.txt");
  if (!existsSync(tokenFile)) return "no admin token";
  const token = readFileSync(tokenFile, "utf8").trim();
  try {
    const res = await fetch("http://127.0.0.1:8480/api/engines/magpie/restart", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 202) return `restart rejected: HTTP ${res.status}`;
    // 给引擎一点时间起来，再确认它答了。
    await new Promise((r) => setTimeout(r, 8_000));
    const after = await probeMagpie("");
    return after.ok ? "restarted and healthy" : `restarted but still failing (${after.status || after.ms}ms)`;
  } catch (err) {
    return `restart failed: ${String(err?.message || err).slice(0, 120)}`;
  }
}

/** A slow upstream must not turn the 5-minute probe into a 5-minute restart loop. */
function magpieRestartAllowed(now = Date.now()) {
  try {
    const saved = JSON.parse(readFileSync(RESTART_FILE, "utf8"));
    const ts = Number(saved?.ts);
    return !Number.isFinite(ts) || now - ts >= RESTART_COOLDOWN_MS;
  } catch {
    return true;
  }
}

function markMagpieRestart(now = Date.now()) {
  try {
    writeFileSync(RESTART_FILE, JSON.stringify({ ts: now, cooldownMs: RESTART_COOLDOWN_MS }));
  } catch {
    /* the cooldown is best-effort; never break the guard */
  }
}

async function main() {
  const keys = readPoolKeys();
  if (!keys.length) {
    log("FATAL: no xingchi key found in", MAGPIE_CFG);
    process.exit(2);
  }

  // One bad account must not mask the path. The first healthy key judges
  // direct/proxied; Magpie still chooses its own account from the whole pool.
  const direct = await probeWithSomeKey(keys, probeDirect);
  const proxied = await probeWithSomeKey(keys, probeProxied);
  const magpie = await probeMagpie("");
  const rule = await ensureDirectRule();
  const osBypass = checkOsBypass();

  const verdict = {
    ts: new Date().toISOString(),
    direct,
    proxied,
    magpie,
    rule,
    osBypass,
    classification: "healthy",
    fatal: false,
    actions: [],
  };

  // OS 绕过列表缺失：Clash 的 DIRECT 规则还在时不影响可用性（实测经代理
  // 仍 200/4s），但 Magpie 插件会据此重建 NO_PROXY，所以补回去更稳。
  if (!osBypass.present && !DRY_RUN) {
    const result = repairOsBypass();
    verdict.actions.push(`OS ProxyOverride bypass: ${result}`);
    log("ACTION OS bypass:", result);
    // 回读确认，避免报告一个修复前的旧值。
    verdict.osBypass = checkOsBypass();
  }

  if (!magpie.ok) {
    // 用户真实链路挂了（8480 → 3425 → 上游）。这才是需要修的状态。
    verdict.fatal = true;
    if (!direct.ok) {
      // 直连也不可用：分不清是出口坏还是上游整体不可用，动代理没有依据。
      if (direct.status === 402) verdict.classification = "balance_exhausted";
      else if (direct.status === 401 || direct.status === 403) verdict.classification = "key_rejected";
      else verdict.classification = "upstream_unreachable";
      log(
        "VERDICT",
        verdict.classification,
        "direct:",
        JSON.stringify(direct).slice(0, 200),
        `magpie: ${magpie.status || "timeout"}`,
      );
    } else {
      // 直连好、经代理坏 = 出口层坏了，正是 2026-12-03 的事故形态；
      // 直连好、经代理好、唯独 Magpie 路径挂 = Magpie 自己的出口配置坏了，
      // 重启引擎让它按 OS 列表重建 NO_PROXY 即可。
      const egressBroken = !proxied.ok;
      verdict.classification = egressBroken ? "egress_broken" : "magpie_path_broken";
      if (!DRY_RUN) {
        if (egressBroken) {
          // 修复 1：把主组切回自动选择组（订阅里它指向了死节点）。
          try {
            const ok = await clashSwitchGroup(CLASH_PRIMARY_GROUP, CLASH_FALLBACK_GROUP);
            verdict.actions.push(`switch ${CLASH_PRIMARY_GROUP} -> ${CLASH_FALLBACK_GROUP}: ${ok ? "ok" : "failed"}`);
            log("ACTION switch group:", ok ? "ok" : "failed");
          } catch (err) {
            verdict.actions.push(`switch group failed: ${String(err?.message || err).slice(0, 120)}`);
            log("ACTION switch group failed:", String(err?.message || err).slice(0, 160));
          }
          // 修复 2：确认直连规则在位（缺了就补写增强档 + 合并产物）。
          if (!rule.applied) {
            verdict.actions.push(`DIRECT rule missing (runtime=${rule.runtime?.present}, persistent=${rule.persistent?.present})`);
            log("ACTION rule missing:", JSON.stringify(rule.runtime || {}), JSON.stringify(rule.persistent || {}));
            if (!DRY_RUN) await repairDirectRule(rule, verdict.actions);
          } else {
            verdict.actions.push(`DIRECT rule present (runtime hits=${rule.runtime?.hitCount ?? 0})`);
          }
        } else if (magpieRestartAllowed()) {
          markMagpieRestart();
          const restarted = await restartMagpie();
          verdict.actions.push(`restart magpie: ${restarted}`);
          log("ACTION restart magpie:", restarted);
        } else {
          verdict.actions.push(`restart magpie skipped: ${RESTART_COOLDOWN_MS / 60_000}m cooldown`);
          log("ACTION restart magpie skipped: cooldown");
        }
      }
      log(
        "VERDICT",
        verdict.classification,
        "- direct 200 but magpie path",
        magpie.status || "timeout",
        `after ${magpie.ms}ms`,
        egressBroken ? `(proxied ${proxied.status || "timeout"})` : "(proxied ok)",
      );
    }
  } else if (!direct.ok) {
    // Magpie 真实链路是通的。直连探针失败只说明「采样到的 key / 这条裸出口」
    // 有问题，不代表用户路径坏了：不触发任何代理或引擎修复，也不让计划任务
    // 报失败（2026-12-06：上游对部分 key 瞬时 503，旧逻辑把它当出口故障）。
    if (direct.status === 402) verdict.classification = "balance_exhausted";
    else if (direct.status === 401 || direct.status === 403) verdict.classification = "key_rejected";
    else verdict.classification = "direct_degraded";
    verdict.actions.push(
      `direct probe failed (${direct.status || "timeout"}) while the Magpie path works; no repair applied`,
    );
    log(
      "VERDICT",
      verdict.classification,
      `- magpie ok ${magpie.status}/${magpie.ms}ms, direct:`,
      JSON.stringify(direct).slice(0, 160),
    );
  } else if (!proxied.ok) {
    // 用户链路（直连 + Magpie）都通，只有「经代理」这一条失败。因为
    // xingchiapi.com 被钉成 DIRECT，用户根本不经过它，动节点没有意义，
    // 只会写坏一个本来正常的配置。
    verdict.classification = "proxy_path_unused";
    verdict.actions.push(
      `proxied probe failed (${proxied.status || "timeout"}) but the DIRECT rule and the Magpie path both work; no repair applied`,
    );
    log("VERDICT proxy_path_unused - direct and magpie ok, proxied", proxied.status || "timeout", `after ${proxied.ms}ms`);
  } else {
    log(
      `VERDICT healthy - direct ${direct.status}/${direct.ms}ms, proxied ${proxied.status}/${proxied.ms}ms, magpie ${magpie.status}/${magpie.ms}ms, rule=${rule.applied}`,
    );
  }

  try {
    mkdirSync(dirname(SNAPSHOT_FILE), { recursive: true });
    writeFileSync(SNAPSHOT_FILE, JSON.stringify(verdict, null, 2));
  } catch {
    /* ignore */
  }

  if (JSON_OUT) console.log(JSON.stringify(verdict));
  // 只有用户真实链路（8480 → 3425 → 上游）失败才算故障。直连探针失败但
  // Magpie 仍可用时（key 级 401/402/503、裸出口抖动）只报告，不进失败码。
  process.exit(verdict.fatal ? 1 : 0);
}

main().catch((err) => {
  log("FATAL", String(err?.stack || err));
  process.exit(2);
});
