# 注册 Coding Hub 看门狗计划任务（管理员运行）：每 5 分钟检查 8480，
# 连接被拒（没人监听）就走 scripts\autostart.cmd 标准入口重新拉起。
#
# 为什么现在要加（推翻 register-autostart.ps1 里「不加看门狗」的决定）：
#   - 2026-11-18 19:09 与 2026-11-25 09:44 两次全栈静默退出（autostart.log
#     只留下一行 "Coding Hub exited code=-1"，无优雅退出日志、终止来源未核实），
#     CodingHub-Autostart 的 RestartCount 并没有把栈救回来，
#     结果 11-25 那次从 09:44 断到 10:00 才由人工重启脚本恢复，期间 ZCode
#     直接报 provider=magpie ECONNREFUSED。
#   - 计划任务侧不做「无限重复」（Duration 校验过不去），这里用 10 年上限 + 
#     一次性触发，够覆盖机器寿命；到期重跑本脚本即可。
#
# 只治 ECONNREFUSED，不治「慢」：重启 8480 会掐断所有挂在网关上的会话。
# 临时停用：新建空文件 platform\data\logs\.watchdog-off。
$ErrorActionPreference = 'Stop'

$name = 'CodingHub-Watchdog'
$root = Split-Path -Parent $PSScriptRoot
$ps1  = Join-Path $root 'scripts\watchdog-8480.ps1'
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $ps1)) { throw "找不到 $ps1" }

$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
  -Argument ('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $ps1) -WorkingDirectory $root

$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -Hidden -ExecutionTimeLimit (New-TimeSpan -Minutes 10)

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force `
  -Description '每 5 分钟检查 Coding Hub 网关 8480：连接被拒则经 autostart.cmd 重新拉起；平台在跑但引擎端口死了则单独重启该引擎' | Out-Null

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
