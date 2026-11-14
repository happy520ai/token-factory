# 注册 Coding Hub 开机自启计划任务（管理员运行）。
# 与机器上已有的 5 个 Node 常驻任务同一套模式：S4U（不登录也运行）+ 开机/登录触发 + 失败重启。
$ErrorActionPreference = 'Stop'

$name = 'CodingHub-Autostart'
# 从脚本位置反推项目根（本文件在 <root>/scripts/ 下），换机器/换路径都能用
$root = Split-Path -Parent $PSScriptRoot
$cmd  = Join-Path $root 'scripts\autostart.cmd'
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $cmd)) { throw "找不到 $cmd" }

$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\cmd.exe' `
  -Argument ('/c ""{0}""' -f $cmd) -WorkingDirectory $root

$boot = New-ScheduledTaskTrigger -AtStartup
$boot.Delay = 'PT30S'
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger $boot, $logon `
  -Principal $principal -Settings $settings -Force `
  -Description 'Coding Hub 统一控制面：开机后自动拉起平台与两个引擎（含每日签到调度）' | Out-Null

# 不额外加“每 5 分钟重复”看门狗：任务计划程序对本机 PS 版本的无限重复
# （Duration）校验过不去；进程异常退出由下面的 RestartOnFailure 覆盖，
# 服务内部的引擎崩溃则由 Supervisor 自己的指数退避重启覆盖。

$info = Get-ScheduledTask -TaskName $name
[pscustomobject]@{
  TaskName  = $info.TaskName
  State     = $info.State
  UserId    = $info.Principal.UserId
  LogonType = $info.Principal.LogonType
  RunLevel  = $info.Principal.RunLevel
  Triggers  = ($info.Triggers | ForEach-Object { $_.CimClass.CimClassName }) -join ', '
  Action    = $info.Actions[0].Execute + ' ' + $info.Actions[0].Arguments
} | Format-List
