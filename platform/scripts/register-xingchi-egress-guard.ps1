# 注册星驰出口健康巡检计划任务（管理员运行）。
# 与 CodingHub-ProviderHealth 同一套模式：S4U（不登录也运行）+ 周期触发。
#
# 巡检做什么（scripts/xingchi-egress-guard.mjs）：
#   - 发一次最小真实请求直连 xingchiapi.com，判定 key/余额/出口三类故障；
#   - 再发一次经系统代理的同一请求，判定出口层是否坏了；
#   - 出口坏了就自动把 Clash 主组切回「♻️ 自动选择」，并补写缺失的 DIRECT 规则。
#
# 为什么每 5 分钟（2026-12-03 事故）：
#   Clash 的「♻️ 自动选择」是 url-test 组，健康检查间隔 1800 秒（30 分钟），
#   死节点最长要挂半小时才被换掉。星驰每个请求挂 303 秒，所以 30 分钟的空窗
#   足够把用户的一整个工作会话拖死。5 分钟巡检把这个空窗压到可接受范围。
#
# 退出码非 0 表示发现问题；脚本已尽力自动修复，日志在 data/logs/xingchi-egress-cron.log。
#
# 临时停用：schtasks /end /tn "CodingHub-XingchiEgressGuard" 然后 /delete。

$ErrorActionPreference = 'Stop'

$name = 'CodingHub-XingchiEgressGuard'
$root = Split-Path -Parent $PSScriptRoot
$cmd  = Join-Path $root 'scripts\xingchi-egress-guard.cmd'
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $cmd)) { throw "找不到 $cmd" }

$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\cmd.exe' `
  -Argument ('/c ""{0}""' -f $cmd) -WorkingDirectory $root

# 每 5 分钟一次。任务本身很轻（两次最小请求 + 一次规则读取），
# 但 5 分钟的间隔必须短于「死节点被 url-test 换掉」的 30 分钟。
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -Hidden -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force `
  -Description '星驰出口健康巡检：直连+经代理双探针判定出口/余额/key 故障，出口坏了自动切 Clash 节点并补 DIRECT 规则' | Out-Null

$info = Get-ScheduledTask -TaskName $name
[pscustomobject]@{
  TaskName  = $info.TaskName
  State     = $info.State
  UserId    = $info.Principal.UserId
  LogonType = $info.Principal.LogonType
  RunLevel  = $info.Principal.RunLevel
  Interval  = $info.Triggers[0].Repetition.Interval
  Action    = $info.Actions[0].Execute + ' ' + $info.Actions[0].Arguments
} | Format-List
