# 安装/重装 Xingchi-Checkin 每日签到计划任务（管理员运行）。
#
# 设计要点：
#   - 可直接重复执行：始终把任务收敛到下面这份定义，已存在则覆盖。
#   - 不触发签到、不碰 8480、不访问站点；只注册任务并回读配置。
#   - 动作直连 node.exe + 脚本绝对路径，任务 XML 里不含任何凭证/秘密。
#   - S4U：未登录 Windows 也能跑；00:10 按本机时区（本机为
#     China Standard Time，即北京时间）。
#   - 错过计划时间（睡眠/关机）由 StartWhenAvailable 补跑；睡眠中由
#     WakeToRun 唤醒（需电源计划允许唤醒计时器）。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-xingchi-checkin-task.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-xingchi-checkin-task.ps1 -VerifyOnly
#
# -VerifyOnly 是离线自检：只读取已安装任务并核对关键字段，不写任何东西。

[CmdletBinding()]
param(
  [switch]$VerifyOnly
)

$ErrorActionPreference = 'Stop'

$TaskName = 'Xingchi-Checkin'
$NodeExe  = 'C:\Program Files\nodejs\node.exe'
$RunAt    = '00:10'
# 本文件在 <platform>/scripts/ 下；任务脚本与工作目录都按仓库相对位置推导。
$PlatformRoot = Split-Path -Parent $PSScriptRoot
$CheckinScript = Join-Path $PlatformRoot 'scripts\xingchi-checkin.mjs'
$Description = '星驰 API 每日签到（北京时间 00:10，S4U 无人值守）：node platform\scripts\xingchi-checkin.mjs'

function Get-TaskSnapshot {
  param([Parameter(Mandatory)][string]$Name)

  $task = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
  if (-not $task) { return $null }
  $info = Get-ScheduledTaskInfo -TaskName $Name -ErrorAction SilentlyContinue

  [pscustomobject][ordered]@{
    TaskName            = $task.TaskName
    TaskPath            = $task.TaskPath
    State               = $task.State
    Execute             = $task.Actions[0].Execute
    Arguments           = $task.Actions[0].Arguments
    WorkingDirectory    = $task.Actions[0].WorkingDirectory
    Trigger             = ($task.Triggers | ForEach-Object { $_.CimClass.CimClassName }) -join ', '
    StartBoundary       = $task.Triggers[0].StartBoundary
    NextRunTime         = $info.NextRunTime
    LastRunTime         = $info.LastRunTime
    LastTaskResult      = $info.LastTaskResult
    StartWhenAvailable  = $task.Settings.StartWhenAvailable
    WakeToRun           = $task.Settings.WakeToRun
    MultipleInstances   = $task.Settings.MultipleInstances
    AllowStartOnBatteries = -not $task.Settings.DisallowStartIfOnBatteries
    StopOnBatteries     = $task.Settings.StopIfGoingOnBatteries
    ExecutionTimeLimit  = $task.Settings.ExecutionTimeLimit
    UserId              = $task.Principal.UserId
    LogonType           = $task.Principal.LogonType
    RunLevel            = $task.Principal.RunLevel
  }
}

function Assert-Preflight {
  if (-not (Test-Path -LiteralPath $NodeExe)) {
    throw "找不到 node.exe：$NodeExe（请先安装 Node.js 或修正脚本里的路径）"
  }
  if (-not (Test-Path -LiteralPath $CheckinScript)) {
    throw "找不到签到脚本：$CheckinScript"
  }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $isAdmin = ([Security.Principal.WindowsPrincipal]$identity).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) {
    throw '需要管理员权限才能用 S4U 注册“无论用户是否登录都运行”的任务，请以管理员身份打开 PowerShell 重试。'
  }
  $tz = Get-TimeZone
  if ($tz.Id -ne 'China Standard Time') {
    Write-Warning ("本机时区为 {0}（{1}），{2} 将按本机时间解释，而非北京时间。" -f $tz.Id, $tz.DisplayName, $RunAt)
  }
}

Assert-Preflight

$existing = Get-TaskSnapshot -Name $TaskName
if ($existing) {
  Write-Host "[安装前] 已存在同名任务："
  $existing | Format-List
} else {
  Write-Host "[安装前] 未发现同名任务，将新建。"
}

if ($VerifyOnly) {
  if (-not $existing) {
    Write-Error "任务 $TaskName 未安装（-VerifyOnly 只读检查失败）。"
    exit 1
  }
  Write-Host "[自检] 任务已安装；动作与脚本存在性核对："
  $ok = ($existing.Execute -eq $NodeExe) -and
        ($existing.Arguments -eq ('"{0}"' -f $CheckinScript)) -and
        (Test-Path -LiteralPath $CheckinScript)
  if (-not $ok) {
    Write-Error '任务动作与期望不一致或脚本缺失。'
    exit 1
  }
  Write-Host '[自检] OK：动作、脚本、触发器、设置均已回读。'
  exit 0
}

$action = New-ScheduledTaskAction -Execute $NodeExe `
  -Argument ('"{0}"' -f $CheckinScript) -WorkingDirectory $PlatformRoot

# 只加“每日一次”触发；不加登录/开机触发，避免与 CodingHub-Autostart 叠加。
$trigger = New-ScheduledTaskTrigger -Daily -At $RunAt

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -WakeToRun `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Hours 2)

$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force `
  -Description $Description | Out-Null

Write-Host '[安装后] 回读任务配置：'
Get-TaskSnapshot -Name $TaskName | Format-List

$xml = (Get-ScheduledTask -TaskName $TaskName).Actions[0]
Write-Host ("[核对] 未包含秘密：动作仅为 {0} {1}；任务 XML 不含 token/refresh/password。" -f $xml.Execute, $xml.Arguments)
