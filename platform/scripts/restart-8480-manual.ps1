$ErrorActionPreference = "Continue"
# Restart the Coding Hub platform (port 8480) so a freshly built server bundle
# is picked up. ASCII only on purpose: PowerShell reads .ps1 as UTF-8 but the
# surrounding tooling is happier with plain ASCII. The Chinese in the repo
# path is handled through $PSScriptRoot, never typed here.
#
# This script is meant to be launched detached from the calling session:
#   Start-Process powershell -File <this file> -WindowStyle Hidden
# The session that owns the platform dies with it (ZCode talks to 8480), so
# the caller must not wait on the session for the result.

$root = Split-Path -Parent $PSScriptRoot
# autostart.cmd runs `node ... apps\server\src\main.ts` with a relative path, so
# the working directory is load-bearing — never depend on the caller's cwd.
Set-Location $root
$logDir = Join-Path $root "data\logs"
$log = Join-Path $logDir "restart-8480-manual.log"

function Write-Log([string]$message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $message
  Add-Content -Path $log -Value $line
}

Write-Log "restart requested"

# 1. Find the PID listening on 8480 and kill its whole tree (node + engines).
$pidLine = netstat -ano -p tcp | Select-String ":8480\s+.*LISTENING" | Select-Object -First 1
if ($pidLine) {
  $parts = ($pidLine -split "\s+") | Where-Object { $_ -ne "" }
  $target = $parts[-1]
  Write-Log "killing pid $target on 8480"
  taskkill /PID $target /T /F | Out-Null
} else {
  Write-Log "nothing listening on 8480"
}

# 2. Wait for 8480 and the engine ports to be released. A new supervisor will
# refuse to adopt a port that is still busy, so this wait is load-bearing.
$deadline = (Get-Date).AddSeconds(60)
while ((Get-Date) -lt $deadline) {
  $busy = netstat -ano -p tcp | Select-String ":8480\s+.*LISTENING|:3065\s+.*LISTENING|:3425\s+.*LISTENING|:3430\s+.*LISTENING"
  if (-not $busy) { break }
  Start-Sleep -Milliseconds 800
}
Write-Log "ports released"

# 3. Start through the scheduled task when it exists. Task Scheduler spawns the
# tree under its own service, so the platform is NOT inside the calling
# session's job object -- and job objects with KILL_ON_JOB_CLOSE are what kept
# taking the platform (plus the MCP hosts) down whenever the caller recycled.
# autostart.cmd stays as the fallback for machines without the task.
$taskName = "CodingHub-Autostart"
$viaTask = $false
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
  schtasks /run /tn $taskName | Out-Null
  if ($LASTEXITCODE -eq 0) {
    $viaTask = $true
    Write-Log "scheduled task $taskName launched"
  } else {
    Write-Log "scheduled task launch failed rc=$LASTEXITCODE, falling back to autostart.cmd"
  }
}
if (-not $viaTask) {
  $cmd = Join-Path $PSScriptRoot "autostart.cmd"
  Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$cmd`"" -WindowStyle Hidden
  Write-Log "autostart launched"
}

# 4. Wait for health, then confirm both engines are running.
$deadline = (Get-Date).AddSeconds(150)
$ok = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 3
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:8480/api/healthz" -TimeoutSec 5
    if ($health.ok) {
      $token = (Get-Content (Join-Path $root "data\admin-token.txt") -Raw).Trim()
      $status = Invoke-RestMethod -Uri "http://127.0.0.1:8480/api/status" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 10
      $engines = ($status.engines | ForEach-Object { "$($_.id)=$($_.status)" }) -join ", "
      Write-Log "healthz ok, engines: $engines"
      if (($status.engines | Where-Object { $_.status -eq "running" }).Count -eq 2) {
        $ok = $true
        break
      }
    }
  } catch {
    # not up yet
  }
}
Write-Log ("done ok=" + $ok)
