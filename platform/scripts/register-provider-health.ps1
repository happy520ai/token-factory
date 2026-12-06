# 注册 provider 健康巡检计划任务（管理员运行）。
# 与 CodingHub-Autostart 同一套模式：S4U（不登录也运行）+ 每日触发 + 失败重启。
# 巡检是只读的：只发一次最小真实请求，不改账号、不删 provider。
$ErrorActionPreference = 'Stop'

$name = 'CodingHub-ProviderHealth'
$root = Split-Path -Parent $PSScriptRoot
$cmd  = Join-Path $root 'scripts\provider-health.cmd'
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $cmd)) { throw "找不到 $cmd" }

$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\cmd.exe' `
  -Argument ('/c ""{0}""' -f $cmd) -WorkingDirectory $root

# 每天 09:10 跑一次。避开 00:05 与开机高峰；巡检约 1-3 分钟。
$daily = New-ScheduledTaskTrigger -Daily -At '09:10'
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 20) `
  -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 5)

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger $daily, $logon `
  -Principal $principal -Settings $settings -Force `
  -Description 'Coding Hub provider 健康巡检：每个 provider 发一次最小真实请求，核对实际响应方，输出 data/provider-health.json' | Out-Null

$info = Get-ScheduledTask -TaskName $name
[pscustomobject]@{
  TaskName  = $info.TaskName
  State     = $info.State
  UserId    = $info.Principal.UserId
  LogonType = $info.Principal.LogonType
  Triggers  = ($info.Triggers | ForEach-Object { $_.CimClass.CimClassName }) -join ', '
  Action    = $info.Actions[0].Execute + ' ' + $info.Actions[0].Arguments
} | Format-List
