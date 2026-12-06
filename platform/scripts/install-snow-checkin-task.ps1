# Snow Router 每日签到计划任务（SYSTEM 读取 Hub AES 加密凭证）；不修改星驰任务或网关。
# 安装：powershell -NoProfile -ExecutionPolicy Bypass -File install-snow-checkin-task.ps1
# 只读核对：追加 -VerifyOnly。默认不转换已存在的非 SYSTEM 任务；须先设置 SNOW_SYSTEM_TASK_APPROVED=1 明确确认身份切换。
[CmdletBinding()]
param([switch]$VerifyOnly)

$ErrorActionPreference = 'Stop'
$TaskName = 'Snow-Checkin'
$TaskPath = '\'
$PlatformRoot = Split-Path -Parent $PSScriptRoot
$CheckinScript = Join-Path $PSScriptRoot 'snow-checkin.mjs'
$MasterKey = Join-Path $PlatformRoot 'data\master.key'
$NodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$ExpectedArguments = '"{0}"' -f $CheckinScript
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()

if ((Get-TimeZone).Id -ne 'China Standard Time') {
  throw '本任务要求本机时区为 China Standard Time，以确保每天北京时间 00:05 执行。'
}
if (-not (Test-Path -LiteralPath $CheckinScript -PathType Leaf)) {
  throw '找不到 snow-checkin.mjs。'
}
if (-not (Test-Path -LiteralPath $MasterKey -PathType Leaf)) {
  throw 'Coding Hub master.key is unavailable; encrypted Snow accounts cannot run without it.'
}

if (-not $VerifyOnly) {
  $principalCheck = New-Object Security.Principal.WindowsPrincipal($Identity)
  if (-not $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'SYSTEM Snow task installation requires an elevated administrator shell.'
  }
  $systemSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
  $keyAcl = Get-Acl -LiteralPath $MasterKey
  $systemCanRead = @($keyAcl.Access | Where-Object {
    $_.FileSystemRights.ToString().Contains('Read') -and $_.AccessControlType -eq 'Allow'
  } | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }) -contains $systemSid.Value
  if (-not $systemCanRead) {
    $keyAcl.SetAccessRuleProtection($true, $false)
    $keyAcl.SetOwner($Identity.User)
    $systemRule = New-Object Security.AccessControl.FileSystemAccessRule(
      $systemSid, 'FullControl', 'None', 'None', 'Allow')
    $adminRule = New-Object Security.AccessControl.FileSystemAccessRule(
      (New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')), 'FullControl', 'None', 'None', 'Allow')
    $keyAcl.ResetAccessRule($systemRule)
    $keyAcl.AddAccessRule($adminRule)
    Set-Acl -LiteralPath $MasterKey -AclObject $keyAcl
  }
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
  $actualSid = (New-Object Security.Principal.NTAccount($task.Principal.UserId)).Translate(
    [Security.Principal.SecurityIdentifier]).Value
  $systemSid = 'S-1-5-18'
  $correctPrincipal = $actualSid -eq $systemSid -and ([string]$task.Principal.LogonType -eq 'ServiceAccount')
  $keyAcl = Get-Acl -LiteralPath $MasterKey
  $keyReadableByRunner = @($keyAcl.Access | Where-Object {
    $_.FileSystemRights.ToString().Contains('Read') -and $_.AccessControlType -eq 'Allow'
  } | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }) -contains $systemSid
  if (-not ($correctTrigger -and $correctAction -and $correctSettings -and $correctPrincipal -and $keyReadableByRunner)) {
    throw 'Task verification failed: check action, daily 00:05, run identity, wake/missed-run settings, and master-key read access.'
  }
}

$existing = Get-TaskSnapshot
if (-not $VerifyOnly) {
  $principalCheck = New-Object Security.Principal.WindowsPrincipal($Identity)
  if (-not $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'SYSTEM Snow task installation requires an elevated administrator shell.'
  }
  if ($existing) {
    $existingSid = (New-Object Security.Principal.NTAccount($existing.UserId)).Translate(
      [Security.Principal.SecurityIdentifier]).Value
    if ($existingSid -ne 'S-1-5-18' -and $env:SNOW_SYSTEM_TASK_APPROVED -ne '1') {
      throw 'Existing Snow-Checkin uses another identity. Re-run only after authorizing SYSTEM task conversion with SNOW_SYSTEM_TASK_APPROVED=1.'
    }
    if ($existing.State -eq 'Running') { throw 'Snow-Checkin is running; task identity was not changed.' }
    if ($existingSid -ne 'S-1-5-18') {
      Unregister-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Confirm:$false
    }
  }
  $action = New-ScheduledTaskAction -Execute $NodeExe -Argument $ExpectedArguments `
    -WorkingDirectory $PlatformRoot
  $trigger = New-ScheduledTaskTrigger -Daily -At '00:05'
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -StartWhenAvailable -WakeToRun `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
  $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Action $action `
    -Trigger $trigger -Settings $settings -Principal $principal -Force `
    -Description 'Snow Router daily check-in at 00:05 Beijing time; credentials stay outside the repository.' | Out-Null
}
Assert-TaskDefinition
Get-TaskSnapshot | ConvertTo-Json -Depth 4
