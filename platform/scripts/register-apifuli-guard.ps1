# 注册 apifuli 号池探针守卫计划任务（管理员运行）：每 5 分钟用 2 把 key
# 直连上游小请求判定恢复/宕机，自动启用/停用全部 582 个账号。
#
# 背景：2026-12-06 apifuli 站级 503 期间每请求顺延 3 账号 × 30s 连接超时，
# 单请求累计 100-300s（「一直重试」）。已手动停用止血；本任务负责恢复后拉回。
#
# 判定脚本：platform\scripts\apifuli-pool-guard.mjs
# 停用守卫：新建空文件 platform\data\logs\.apifuli-guard-off
$ErrorActionPreference = 'Stop'

$name = 'Apifuli-Pool-Guard'
$root = Split-Path -Parent $PSScriptRoot
$ps1  = Join-Path $root 'scripts\apifuli-pool-guard.mjs'
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $ps1)) { throw "找不到 $ps1" }

$action = New-ScheduledTaskAction -Execute 'C:\Program Files\nodejs\node.exe' `
  -Argument ('"{0}"' -f $ps1) -WorkingDirectory $root

$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) `
  -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -Hidden -ExecutionTimeLimit (New-TimeSpan -Minutes 10)

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force `
  -Description '每 5 分钟探测 apifuli 上游：恢复则启用全部账号，连续宕机则停用（请求快速失败）' | Out-Null

$info = Get-ScheduledTask -TaskName $name
[pscustomobject]@{
  TaskName  = $info.TaskName
  State     = $info.State
  UserId    = $info.Principal.UserId
  Interval  = $info.Triggers[0].Repetition.Interval
  Action    = $info.Actions[0].Execute + ' ' + $info.Actions[0].Arguments
} | Format-List
