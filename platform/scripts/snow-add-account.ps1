[CmdletBinding()]
param(
  [switch]$LinkInferenceApiKey
)

$ErrorActionPreference = 'Stop'
$configPath = if ($env:SNOW_CHECKIN_CONFIG) { $env:SNOW_CHECKIN_CONFIG } else { 'D:\密钥\snow-checkin\accounts.json' }
$baseUrl = 'https://snow-router.com'
$catalogModel = 'claude-fable-5-2'

function Read-Hidden([string]$Prompt) {
  $secure = Read-Host -Prompt $Prompt -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
  throw 'Snow credential file is missing; install the Snow check-in task first.'
}

$guardPaths = @("$configPath.lock.guard", "$configPath.edit.guard")
$guards = @()
$accessToken = $null
$tempPath = $null
try {
  foreach ($guardPath in $guardPaths) {
    try {
      $guards += [IO.File]::Open($guardPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    } catch [IO.IOException] {
      throw 'Snow credentials are being used by check-in or another update; retry later.'
    }
  }

  $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($config.baseUrl -and $config.baseUrl -ne $baseUrl) { throw 'Unexpected Snow service URL.' }
  if ($config.PSObject.Properties.Name -contains 'accounts') {
    $accounts = @($config.accounts)
  } elseif ($config.userId -and $config.accessToken) {
    # Migrate the original single-account format without replacing its credential.
    $accounts = @([pscustomobject]@{
      id = [string]$config.userId
      label = 'Snow account 1'
      userId = [int]$config.userId
      accessToken = [string]$config.accessToken
    })
  } else {
    throw 'Unrecognized Snow credential format; no file was changed.'
  }

  $label = (Read-Host 'Local label for this Snow account').Trim()
  if ([string]::IsNullOrWhiteSpace($label)) { throw 'Account label cannot be empty; no file was changed.' }
  $userIdText = Read-Host 'Snow user ID'
  $userId = 0
  if (-not [int]::TryParse($userIdText, [ref]$userId) -or $userId -le 0) {
    throw 'Snow user ID must be a positive integer; no file was changed.'
  }
  if (@($accounts | Where-Object { [int]$_.userId -eq $userId }).Count -gt 0) {
    throw 'This Snow user ID is already managed; no file was changed.'
  }
  $accessToken = Read-Hidden 'Snow system access token (hidden input)'
  if ([string]::IsNullOrWhiteSpace($accessToken)) { throw 'Access token cannot be empty; no file was changed.' }

  # Validate identity and credential before persisting. Never print the response body.
  $headers = @{
    Authorization = "Bearer $accessToken"
    'New-Api-User' = [string]$userId
    Accept = 'application/json'
  }
  $profile = Invoke-RestMethod -Method Get -Uri "$baseUrl/api/user/self" -Headers $headers -TimeoutSec 20
  if ($profile.success -ne $true -or [int]$profile.data.id -ne $userId) {
    throw 'Token validation did not match the supplied Snow user ID; no file was changed.'
  }

  $accounts += [pscustomobject]@{
    id = [string]$userId
    label = $label
    userId = $userId
    accessToken = $accessToken
  }
  $next = [ordered]@{ baseUrl = $baseUrl; accounts = @($accounts) }
  $tempPath = "$configPath.$PID.tmp"
  $json = $next | ConvertTo-Json -Depth 8
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($tempPath, $json + [Environment]::NewLine, $utf8)
  Move-Item -LiteralPath $tempPath -Destination $configPath -Force
  $tempPath = $null

  # Preserve the strict current-user + SYSTEM ACL used by the task installer.
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
  $acl = New-Object Security.AccessControl.FileSecurity
  $acl.SetOwner($identity)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in @($identity, $system)) {
    $rule = New-Object Security.AccessControl.FileSystemAccessRule(
      $sid, 'FullControl', 'None', 'None', 'Allow')
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $configPath -AclObject $acl
  Write-Host ("Added Snow account locally. Managed check-in account count: {0}. Token values were not displayed." -f $accounts.Count)
  Write-Host 'Add this account separately under Coding Hub > Config > Custom Providers using its inference API key.'
} finally {
  $accessToken = $null
  if ($tempPath -and (Test-Path -LiteralPath $tempPath)) { Remove-Item -LiteralPath $tempPath -Force }
  foreach ($guard in $guards) { $guard.Dispose() }
  foreach ($guardPath in $guardPaths) { Remove-Item -LiteralPath $guardPath -Force -ErrorAction SilentlyContinue }
}
