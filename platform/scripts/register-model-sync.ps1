# Register the daily Coding Hub model catalog sync task.
# Same pattern as register-autostart.ps1 (S4U principal, path derived from $PSScriptRoot),
# but with a daily time trigger instead of boot/logon. ASCII only by design: the project
# root contains non-ASCII characters, so the path is always derived, never hardcoded.
$ErrorActionPreference = 'Stop'

$name = 'CodingHub-ModelSync'
$root = Split-Path -Parent $PSScriptRoot
$cmd  = Join-Path $root 'scripts\model-sync.cmd'
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $cmd)) { throw "missing $cmd" }

$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\cmd.exe' `
  -Argument ('/c ""{0}""' -f $cmd) -WorkingDirectory $root

$trigger = New-ScheduledTaskTrigger -Daily -At '04:30'

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
  -RestartCount 1 -RestartInterval (New-TimeSpan -Minutes 15)

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force `
  -Description 'Coding Hub daily model catalog refresh and cold-account revival' | Out-Null

$info = Get-ScheduledTask -TaskName $name
[pscustomobject]@{
  TaskName  = $info.TaskName
  State     = $info.State
  UserId    = $info.Principal.UserId
  LogonType = $info.Principal.LogonType
  RunLevel  = $info.Principal.RunLevel
  NextRun   = ($info | Get-ScheduledTaskInfo).NextRunTime
  Action    = $info.Actions[0].Execute + ' ' + $info.Actions[0].Arguments
} | Format-List
