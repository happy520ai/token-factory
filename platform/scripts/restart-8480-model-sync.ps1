$ErrorActionPreference = "Continue"
# Restart the Coding Hub platform (8480) so freshly edited TypeScript sources
# are picked up. ASCII only: the repo path contains non-ASCII characters, so
# every path is derived from $PSScriptRoot and never typed here.
#
# Why not scripts/restart-8480-manual.ps1: its `taskkill` inside the script
# was observed to hang (2026-12-03), leaving the old process holding 8480.
# Here taskkill runs through cmd with a bounded wait, then the platform is
# relaunched through the scheduled task so it is NOT inside the calling
# session's job object (see docs/memory: platform keeps dying with the host).
#
# Run detached:  Start-Process powershell -File <this file> -WindowStyle Hidden
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$logDir = Join-Path $root "data\logs"
$log = Join-Path $logDir "restart-model-sync.log"

function Write-Log([string]$message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $message
  Add-Content -Path $log -Value $line
}

Write-Log "restart requested"

# 1. Kill the platform tree (node + both engines) on 8480.
$pidLine = netstat -ano -p tcp | Select-String ":8480\s+.*LISTENING" | Select-Object -First 1
if ($pidLine) {
  $parts = ($pidLine -split "\s+") | Where-Object { $_ -ne "" }
  $target = $parts[-1]
  Write-Log "killing pid $target on 8480"
  $killer = Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "taskkill /PID $target /T /F" `
    -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir "restart-kill.out") `
    -RedirectStandardError (Join-Path $logDir "restart-kill.err")
  if (-not $killer.WaitForExit(30000)) {
    Write-Log "taskkill did not exit in 30s, forcing"
    try { $killer.Kill() } catch {}
  }
  Write-Log "taskkill exit=" + $killer.ExitCode
} else {
  Write-Log "nothing listening on 8480"
}

# 2. Wait until 8480 and the engine ports are free. A new supervisor refuses to
#    adopt a busy port, so this wait is load-bearing.
$deadline = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $deadline) {
  $busy = netstat -ano -p tcp | Select-String ":8480\s+.*LISTENING|:3065\s+.*LISTENING|:3425\s+.*LISTENING|:3430\s+.*LISTENING"
  if (-not $busy) { break }
  Start-Sleep -Milliseconds 800
}
Write-Log "ports released"

# 3. Relaunch through the scheduled task (Task Scheduler spawns the tree under
#    its own service, so the platform is not inside the calling session's job
#    object). autostart.cmd is the fallback.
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
$deadline = (Get-Date).AddSeconds(180)
$ok = $false
$token = (Get-Content (Join-Path $root "data\admin-token.txt") -Raw).Trim()
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 3
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:8480/api/healthz" -TimeoutSec 5
    if ($health.ok) {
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
Write-Log ("engines ready ok=" + $ok)

# 5. Acceptance: the new routes must exist and answer. A 404 here means the
#    running process still holds the old source.
if ($ok) {
  try {
    $sync = Invoke-RestMethod -Uri "http://127.0.0.1:8480/api/models/sync" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 15
    Write-Log ("GET /api/models/sync ok, enabled=" + $sync.enabled + " intervalMs=" + $sync.nextIntervalMs)
  } catch {
    Write-Log ("GET /api/models/sync FAILED: " + $_.Exception.Message)
  }
  try {
    $models = Invoke-RestMethod -Uri "http://127.0.0.1:8480/gw/v1/models" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 30
    $ids = @($models.data | ForEach-Object { $_.id })
    $numes = $ids -contains "numes-free-kimi-k3.1-pro"
    $kimi = $ids -contains "kimi-k3.1-pro"
    Write-Log ("catalog: models=" + $ids.Count + " numes-alias=" + $numes + " kimi=" + $kimi)
  } catch {
    Write-Log ("GET /gw/v1/models FAILED: " + $_.Exception.Message)
  }
  $pid2 = netstat -ano -p tcp | Select-String ":8480\s+.*LISTENING" | Select-Object -First 1
  if ($pid2) {
    $parts = ($pid2 -split "\s+") | Where-Object { $_ -ne "" }
    Write-Log ("new pid on 8480: " + $parts[-1])
  }
}
Write-Log "restart finished"
