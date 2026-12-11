# Penguin Go daily check-in scheduled task (current user, daily 00:05 Beijing time).
# Profiles and cookies live under data/penguin-profiles and never enter the repository.
# Install: powershell -NoProfile -ExecutionPolicy Bypass -File install-penguin-checkin-task.ps1
# Read-only check: add -VerifyOnly
[CmdletBinding()]
param([switch]$VerifyOnly)

$ErrorActionPreference = 'Stop'
$TaskName = 'Penguin-Checkin'
$TaskPath = '\'
$PlatformRoot = Split-Path -Parent $PSScriptRoot
$CheckinScript = Join-Path $PSScriptRoot 'penguin-checkin.mjs'
$ProfilesDir = Join-Path $PlatformRoot 'data\penguin-profiles'
$NodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$ExpectedArguments = '"{0}"' -f $CheckinScript
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()

if (-not (Test-Path -LiteralPath $CheckinScript -PathType Leaf)) {
  throw 'penguin-checkin.mjs is missing.'
}
$profiles = @(Get-ChildItem -LiteralPath $ProfilesDir -Directory -ErrorAction SilentlyContinue | Where-Object {
  Test-Path -LiteralPath (Join-Path $_.FullName 'meta.json') -PathType Leaf
})
if (-not $profiles.Count) {
  throw "No logged-in profile under $ProfilesDir. Run penguin-login.mjs <slot> for each account first."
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
    Profiles = $profiles.Count
  }
}

function Assert-TaskDefinition {
  $task = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction Stop
  if ($task.Actions.Count -ne 1 -or $task.Triggers.Count -ne 1) {
    throw 'The task must have exactly one action and one daily trigger.'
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
    -Description 'Penguin Go daily check-in at 00:05 Beijing time; sessions stay outside the repository.' | Out-Null
}
Assert-TaskDefinition
Get-TaskSnapshot | ConvertTo-Json -Depth 4
