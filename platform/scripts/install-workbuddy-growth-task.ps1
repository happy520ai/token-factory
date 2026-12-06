[CmdletBinding()]
param([switch]$VerifyOnly)

$ErrorActionPreference = 'Stop'
$TaskName = 'WorkBuddy-Daily-Growth'
$PlatformRoot = Split-Path -Parent $PSScriptRoot
$Script = Join-Path $PSScriptRoot 'workbuddy-growth.mjs'
$NodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$Arguments = '"{0}" --run' -f $Script

if (-not (Test-Path -LiteralPath $Script)) { throw 'Growth runner is missing.' }
if ((Get-TimeZone).Id -ne 'China Standard Time') {
  throw 'Expected China Standard Time; refusing to install at the wrong local time.'
}

function Get-Snapshot {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { return $null }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  [pscustomobject][ordered]@{
    TaskName = $task.TaskName
    State = [string]$task.State
    Enabled = $task.Settings.Enabled
    Execute = $task.Actions[0].Execute
    Arguments = $task.Actions[0].Arguments
    WorkingDirectory = $task.Actions[0].WorkingDirectory
    Times = @($task.Triggers | ForEach-Object { ([datetime]$_.StartBoundary).ToString('HH:mm') })
    TriggerTypes = @($task.Triggers | ForEach-Object { $_.CimClass.CimClassName })
    StartWhenAvailable = $task.Settings.StartWhenAvailable
    WakeToRun = $task.Settings.WakeToRun
    MultipleInstances = [string]$task.Settings.MultipleInstances
    ExecutionTimeLimit = $task.Settings.ExecutionTimeLimit
    AllowStartOnBatteries = -not $task.Settings.DisallowStartIfOnBatteries
    StopOnBatteries = $task.Settings.StopIfGoingOnBatteries
    RestartCount = $task.Settings.RestartCount
    RestartInterval = $task.Settings.RestartInterval
    LogonType = [string]$task.Principal.LogonType
    LastRunTime = $info.LastRunTime.ToString('o')
    NextRunTime = $info.NextRunTime.ToString('o')
    LastTaskResult = $info.LastTaskResult
  }
}

$before = Get-Snapshot
if (-not $VerifyOnly) {
  # Keep an existing task visible before an explicitly requested reinstall.
  if ($before) { $before | ConvertTo-Json -Compress | Write-Output }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $isAdmin = ([Security.Principal.WindowsPrincipal]$identity).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) { throw 'Administrator privileges are required for unattended S4U.' }

  $action = New-ScheduledTaskAction -Execute $NodeExe -Argument $Arguments -WorkingDirectory $PlatformRoot
  # Main round and one makeup round; no login trigger and no rapid retry loop.
  $triggers = @(
    (New-ScheduledTaskTrigger -Daily -At '13:00'),
    (New-ScheduledTaskTrigger -Daily -At '18:00')
  )
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -WakeToRun `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 4)
  $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType S4U -RunLevel Highest
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers `
    -Settings $settings -Principal $principal -Force `
    -Description 'WorkBuddy growth tasks: discover all eligible accounts on each run, 13:00 daily and 18:00 makeup (Beijing time). Logs contain no account names or secrets.' | Out-Null
}

$snapshot = Get-Snapshot
if (-not $snapshot) { throw 'Scheduled task is not installed.' }
$times = @($snapshot.Times | Sort-Object)
$daily = @($snapshot.TriggerTypes | Where-Object { $_ -eq 'MSFT_TaskDailyTrigger' }).Count -eq 2
$ok = $snapshot.Enabled -and $snapshot.Execute -eq $NodeExe -and
  $snapshot.Arguments -eq $Arguments -and $snapshot.WorkingDirectory -eq $PlatformRoot -and
  ($times -join ',') -eq '13:00,18:00' -and $daily -and
  $snapshot.StartWhenAvailable -and $snapshot.WakeToRun -and
  $snapshot.MultipleInstances -eq 'IgnoreNew' -and $snapshot.LogonType -eq 'S4U' -and
  $snapshot.AllowStartOnBatteries -and -not $snapshot.StopOnBatteries -and
  $snapshot.RestartCount -eq 0
$snapshot | ConvertTo-Json -Compress | Write-Output
if (-not $ok) { throw 'Scheduled task verification failed.' }
