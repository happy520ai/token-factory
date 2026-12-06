# Coding Hub watchdog: re-launch the stack when 8480 refuses connections.
# Registered as scheduled task CodingHub-Watchdog (every 5 minutes).
#
# Scope on purpose:
#   - acts only on ECONNREFUSED (nothing listening), never on "slow" or 5xx,
#     because restarting a live platform cuts every ZCode session riding 8480;
#   - if the platform is up but an engine loopback port is dead, it asks the
#     Supervisor to restart just that engine instead of the whole stack.
#
# 临时停用：新建空文件 platform\data\logs\.watchdog-off。

param(
  # Test seams: HealthPort/Launcher/RecoveryRounds let the down-branch be
  # exercised without touching the live stack (defaults = production).
  [int]$HealthPort = 8480,
  [string]$Launcher = '',
  [int]$RecoveryRounds = 40
)

$ErrorActionPreference = 'SilentlyContinue'

$root = Split-Path -Parent $PSScriptRoot
$cmd  = if ($Launcher) { $Launcher } else { Join-Path $root 'scripts\autostart.cmd' }
$log  = Join-Path $root 'data\logs\watchdog.log'
$off  = Join-Path $root 'data\logs\.watchdog-off'
$tok  = Join-Path $root 'data\admin-token.txt'

if (Test-Path -LiteralPath $off) { exit 0 }
if (-not (Test-Path -LiteralPath $cmd)) { exit 0 }

# The machine-wide proxy (127.0.0.1:10808) must not swallow loopback calls.
[System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy

# Rotate own log past 512 KB so a chatty watchdog cannot grow without bound.
if ((Test-Path -LiteralPath $log) -and ((Get-Item -LiteralPath $log).Length -gt 524288)) {
  Move-Item -LiteralPath $log -Destination "$log.1" -Force
}

function Stamp { (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') }
function Log([string]$msg) { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Stamp), $msg) -Encoding UTF8 }

function PortUp([int]$port) {
  $c = New-Object System.Net.Sockets.TcpClient
  try {
    $r = $c.BeginConnect('127.0.0.1', $port, $null, $null)
    if ($r.AsyncWaitHandle.WaitOne(1500) -and $c.Connected) { $c.EndConnect($r); return $true }
    return $false
  } catch { return $false } finally { $c.Close() }
}

$platformUp = PortUp $HealthPort

if (-not $platformUp) {
  Log ("platform down on {0} -> launching launcher (detached, hidden)" -f $HealthPort)
  Start-Process -FilePath 'C:\Windows\System32\cmd.exe' `
    -ArgumentList @('/c', ('"{0}"' -f $cmd)) -WorkingDirectory $root -WindowStyle Hidden

  # Give the standard boot path time to bring platform + both engines up.
  $ok = $false
  for ($i = 0; $i -lt $RecoveryRounds; $i++) {
    Start-Sleep -Seconds 3
    if (PortUp $HealthPort) { $ok = $true; break }
  }
  if ($ok) {
    Log ("recovered after {0}s: {1} up, magpie3425={2}, agent2api3065={3}" -f `
      (($i + 1) * 3), $HealthPort, (PortUp 3425), (PortUp 3065))
  } else {
    Log ("STILL DOWN after {0}s - manual intervention needed" -f ($RecoveryRounds * 3))
  }
  exit 0
}

# Platform alive: only heal a dead engine loopback, one restart per engine.
foreach ($e in @(@{ name = 'magpie'; port = 3425 }, @{ name = 'agent2api'; port = 3065 })) {
  if (PortUp $e.port) { continue }
  if (-not (Test-Path -LiteralPath $tok)) {
    Log ("engine {0} down on {1} but admin token file missing -> skipped" -f $e.name, $e.port)
    continue
  }
  $admin = (Get-Content -LiteralPath $tok -Raw).Trim()
  Log ("engine {0} down on {1} -> POST /api/engines/{0}/restart" -f $e.name, $e.port)
  try {
    Invoke-RestMethod -Method Post -TimeoutSec 60 `
      -Uri ('http://127.0.0.1:{0}/api/engines/{1}/restart' -f $HealthPort, $e.name) `
      -Headers @{ Authorization = ('Bearer {0}' -f $admin) } | Out-Null
  } catch {
    Log ("restart call failed: {0}" -f $_.Exception.Message)
  }
  $back = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Seconds 3
    if (PortUp $e.port) { $back = $true; break }
  }
  Log ("engine {0} recovered={1} ({2}s)" -f $e.name, $back, (($i + 1) * 3))
}
exit 0
