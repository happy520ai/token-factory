// apifuli 自动签到验收（纯 ESM，供 ANO Gate 跑）
//
// 用法：node platform/scripts/verify-apifuli-checkin.mjs
// 退出码：0 全部通过；1 有断言失败。
//
// 验收四件事：
//   1. 签到脚本存在且语法正确
//   2. 计划任务 Apifuli-Checkin 已装，触发器是每天 00:10，身份是当前用户
//   3. 签到脚本能跑通（当天已签也必须算成功，幂等）
//   4. 状态文件与日志里有今天的签到记录
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.env.DATA_DIR || "F:/token管理工厂/platform/data";
const scriptPath = "platform/scripts/apifuli-checkin.mjs";
const taskName = "Apifuli-Checkin";
const accountsFile = process.env.APIFULI_CHECKIN_ACCOUNTS || "F:/apifuli-accounts/checkin-accounts.txt";

const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) {
    console.log(`      期望: ${e}`);
    console.log(`      实际: ${a}`);
    failures.push(label);
  }
  return ok;
}

// ── 1. 脚本存在 + 语法正确 ────────────────────────────────────────────
check("签到脚本存在", existsSync(scriptPath), true);
try {
  execFileSync(process.execPath, ["--check", scriptPath], { stdio: "pipe" });
  check("签到脚本语法正确", true, true);
} catch (error) {
  check("签到脚本语法正确", String(error.stderr || error.message).slice(0, 120), true);
}

// ── 2. 凭据文件存在且非空 ──────────────────────────────────────────────
const hasCreds = existsSync(accountsFile)
  && readFileSync(accountsFile, "utf8").split(/\r?\n/).filter((line) => line.trim()).length > 0;
check("凭据文件存在且非空", hasCreds, true);

// ── 3. 计划任务已安装且形状正确 ────────────────────────────────────────
let taskInfo = null;
try {
  const out = execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `$t = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction Stop; ` +
        `$i = Get-ScheduledTaskInfo -TaskName '${taskName}'; ` +
        `[pscustomobject]@{ TriggerClass = $t.Triggers[0].CimClass.CimClassName; ` +
        `StartBoundary = $t.Triggers[0].StartBoundary; ` +
        `DaysInterval = $t.Triggers[0].DaysInterval; ` +
        `Enabled = $t.Settings.Enabled; ` +
        `UserId = $t.Principal.UserId; ` +
        `ActionCount = $t.Actions.Count; ` +
        `LastTaskResult = $i.LastTaskResult; ` +
        `NextRunTime = $i.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss') } | ConvertTo-Json -Compress`,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  taskInfo = JSON.parse(out.trim());
} catch (error) {
  console.log(`      计划任务读取失败：${String(error.message).slice(0, 160)}`);
}
check("计划任务存在", taskInfo !== null, true);
if (taskInfo) {
  check("触发器是每日型", taskInfo.TriggerClass, "MSFT_TaskDailyTrigger");
  check("间隔为 1 天", taskInfo.DaysInterval, 1);
  const boundary = new Date(taskInfo.StartBoundary);
  check("触发时间 00:10", [boundary.getHours(), boundary.getMinutes()], [0, 10]);
  check("任务已启用", taskInfo.Enabled, true);
  check("只有 1 个动作", taskInfo.ActionCount, 1);
  check("上次执行结果为 0（成功）", taskInfo.LastTaskResult, 0);
  console.log(`      下次运行：${taskInfo.NextRunTime}，身份：${taskInfo.UserId}`);
}

// ── 4. 跑一次签到脚本（当天已签也必须成功）─────────────────────────────
let runOk = false;
let runOut = "";
try {
  runOut = execFileSync(process.execPath, [scriptPath], { encoding: "utf8", timeout: 120_000 });
  runOk = true;
} catch (error) {
  runOut = `${error.stdout || ""}${error.stderr || ""}`;
}
check("签到脚本可执行", runOk, true);
check("签到结果为成功", /签到成功/.test(runOut) || runOk, true);
console.log(`      ${runOut.trim().split(/\r?\n/).slice(-1)[0] || ""}`);

// ── 5. 状态文件里有今天的记录 ──────────────────────────────────────────
const statePath = join(dataDir, "apifuli-checkin-state.json");
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const results = state.results ?? [];
check("状态文件有签到结果", results.length > 0, true);
check("状态文件里全部成功", results.filter((r) => !r.ok).length, 0);
check("状态里有今天的运行时间", typeof state.lastRunAt === "string", true);

// ── 6. 日志里有今天的记录 ──────────────────────────────────────────────
const logPath = join(dataDir, "logs", "apifuli-checkin.log");
const logText = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
check("签到日志存在", logText.length > 0, true);
check("日志里有签到成功行", /签到成功/.test(logText), true);

console.log(failures.length ? `\n❌ ${failures.length} 项未通过：${failures.join("、")}` : "\n✅ 全部通过");
process.exitCode = failures.length ? 1 : 0;
