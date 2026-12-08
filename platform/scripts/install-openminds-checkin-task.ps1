# OpenMinds 公益站每日领取计划任务（当前用户身份，凭据在 data/ 不进仓库）
# 安装：powershell -NoProfile -ExecutionPolicy Bypass -File install-openminds-checkin-task.ps1
# 只读核对：追加 -VerifyOnly
[CmdletBinding()]
param([switch]$VerifyOnly)

$ErrorActionPreference = 'Stop'
$TaskName = 'OpenMinds-Checkin'
$TaskPath = '\'
$PlatformRoot = Split-Path -Parent $PSScriptRoot
$CheckinScript = Join-Path $PSScriptRoot 'openminds-checkin.mjs'
$SessionFile = Join-Path $PlatformRoot 'data\openminds-session.json'
$NodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$ExpectedArguments = '"{0}"' -f $CheckinScript
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()

if (-not (Test-Path -LiteralPath $CheckinScript -PathType Leaf)) {
  throw '找不到 openminds-checkin.mjs。'
}
if (-not (Test-Path -LiteralPath $SessionFile -PathType Leaf)) {
  throw "找不到登录凭据文件 $SessionFile，请先在浏览器登录并导出。"
}

function Get-TaskSnapshot {
  $task = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue
  if (-not $task) { return $null }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName -TaskPath $TaskPath
  [pscustomobject][ordered]@{
    TaskName = $task.TaskName
    State = [string]$task.State
    Execute = $task.Actions[0].Execute
    Arguments = $task.Actions[0].Arguments
    WorkingDirectory = $task.Actions[0].WorkingDirectory
    StartBoundary = $task.Triggers[0].StartBoundary
    NextRunTime = $info.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss')
    LastRunTime = $info.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss')
    LastTaskResult = $info.LastTaskResult
    StartWhenAvailable = $task.Settings.StartWhenAvailable
    WakeToRun = $task.Settings.WakeToRun
    MultipleInstances = [string]$task.Settings.MultipleInstances
    ExecutionTimeLimit = $task.Settings.ExecutionTimeLimit
    UserId = $task.Principal.UserId
    LogonType = [string]$task.Principal.LogonType
  }
}

function Assert-TaskDefinition {
  $task = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction Stop
  if ($task.Actions.Count -ne 1 -or $task.Triggers.Count -ne 1) {
    throw '任务必须只有一个动作和一个每日触发器。'
  }
  $trigger = $task.Triggers[0]
  $boundary = [DateTimeOffset]::Parse($trigger.StartBoundary)
  $correctTime = $boundary.Hour -eq 0 -and $boundary.Minute -eq 5 -and $boundary.Second -eq 0
  $correctTrigger = $trigger.CimClass.CimClassName -eq 'MSFT_TaskDailyTrigger' -and
                    $trigger.DaysInterval -eq 1 -and $trigger.Enabled -and $correctTime
  $correctAction = $task.Actions[0].Execute -eq $NodeExe -and
                   $task.Actions[0].Arguments -eq $ExpectedArguments -and
                   $task.Actions[0].WorkingDirectory -eq $PlatformRoot
  $correctSettings = $task.Settings.Enabled -and $task.Settings.StartWhenAvailable -and
                     $task.Settings.WakeToRun -and
                     ([string]$task.Settings.MultipleInstances -eq 'IgnoreNew') -and
                     (-not $task.Settings.DisallowStartIfOnBatteries) -and
                     (-not $task.Settings.StopIfGoingOnBatteries) -and
                     $task.Settings.ExecutionTimeLimit -eq 'PT30M'
  if (-not ($correctTrigger -and $correctAction -and $correctSettings)) {
    throw 'Task verification failed: check action, daily 00:05, wake/missed-run settings.'
  }
}

if (-not $VerifyOnly) {
  $action = New-ScheduledTaskAction -Execute $NodeExe -Argument $ExpectedArguments `
    -WorkingDirectory $PlatformRoot
  $trigger = New-ScheduledTaskTrigger -Daily -At '00:05'
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -StartWhenAvailable -WakeToRun `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
  $principal = New-ScheduledTaskPrincipal -UserId $Identity.Name -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Action $action `
    -Trigger $trigger -Settings $settings -Principal $principal -Force `
    -Description 'OpenMinds daily free-claim at 00:05 Beijing time; single account, idempotent.' | Out-Null
}
Assert-TaskDefinition
Get-TaskSnapshot | ConvertTo-Json -Depth 4
