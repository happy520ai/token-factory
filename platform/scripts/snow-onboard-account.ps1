# Add one Snow Router model account and its separately stored check-in identity.
# Run from an interactive PowerShell: powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\snow-onboard-account.ps1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ModelId = 'claude-fable-5-2'
$BaseUrl = 'https://snow-router.com/v1'
$ProviderName = 'Snow Router claude-fable-5-2'
$CheckinPath = if ($env:SNOW_CHECKIN_CONFIG) { $env:SNOW_CHECKIN_CONFIG } else { 'D:\密钥\snow-checkin\accounts.json' }
$PlatformRoot = Split-Path -Parent $PSScriptRoot
$AdminTokenPath = Join-Path $PlatformRoot 'data\admin-token.txt'
$CheckinScript = Join-Path $PSScriptRoot 'snow-checkin.mjs'
$UserSelfUrl = 'https://snow-router.com/api/user/self'
$UserModelUrl = 'https://snow-router.com/v1/models'
$HubBaseUrl = 'http://127.0.0.1:8480'
$ProviderApiUrl = "$HubBaseUrl/api/agent2api/custom-providers"
$AccountsApiUrl = "$HubBaseUrl/api/agent2api/accounts"
$ModelApiUrl = "$HubBaseUrl/api/agent2api/custom-providers/models"
$RemoveProviderApiUrl = "$HubBaseUrl/api/agent2api/custom-providers/remove"
$DeleteAccountApiUrl = "$HubBaseUrl/api/agent2api/accounts"
$guardPaths = @("$CheckinPath.lock.guard", "$CheckinPath.edit.guard")
$guards = @()
$accessToken = $null
$inferenceKey = $null
$createdProviderId = $null
$createdAccountId = $null
$createdProvider = $false
$checkinAdded = $false
$tempPath = $null

function Read-Hidden([string]$Prompt) {
  $secure = Read-Host -Prompt $Prompt -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Invoke-JsonRequest([string]$Method, [string]$Uri, [hashtable]$Headers, $Body = $null) {
  try {
    if ($null -eq $Body) {
      Invoke-RestMethod -Method $Method -Uri $Uri -Headers $Headers -TimeoutSec 30 -ErrorAction Stop
    } else {
      $json = $Body | ConvertTo-Json -Depth 12 -Compress
      Invoke-RestMethod -Method $Method -Uri $Uri -Headers $Headers `
        -ContentType 'application/json; charset=utf-8' -Body $json -TimeoutSec 30 -ErrorAction Stop
    }
  } catch {
    # Do not forward PowerShell's exception, request object, headers or server body.
    $path = ([Uri]$Uri).AbsolutePath
    throw "Request to $path failed; secrets and upstream response text were suppressed."
  }
}

function Write-CheckinConfig($Config) {
  $script:tempPath = "$CheckinPath.$PID.tmp"
  $json = $Config | ConvertTo-Json -Depth 10
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($script:tempPath, $json + [Environment]::NewLine, $utf8)
  Move-Item -LiteralPath $script:tempPath -Destination $CheckinPath -Force
  $script:tempPath = $null

  $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
  $acl = New-Object Security.AccessControl.FileSecurity
  $acl.SetOwner($identity)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in @($identity, $system)) {
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'None', 'None', 'Allow')
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $CheckinPath -AclObject $acl
}

function Rollback-EngineEntry {
  $hubHeaders = @{ Authorization = "Bearer $script:adminToken"; Accept = 'application/json' }
  try {
    if ($script:createdProvider -and $script:createdProviderId) {
      [void](Invoke-JsonRequest 'POST' $RemoveProviderApiUrl $hubHeaders @{ providerId = $script:createdProviderId })
    } elseif ($script:createdAccountId) {
      $uri = "$DeleteAccountApiUrl/$([Uri]::EscapeDataString($script:createdAccountId))"
      [void](Invoke-JsonRequest 'DELETE' $uri $hubHeaders)
    }
  } catch {
    Write-Warning 'Automatic rollback in Agent2API failed; inspect the Snow provider/account list before retrying.'
  }
}

if (-not (Test-Path -LiteralPath $CheckinPath -PathType Leaf)) {
  throw 'Snow check-in credential file is missing; install Snow-Checkin first.'
}
if (-not (Test-Path -LiteralPath $AdminTokenPath -PathType Leaf)) {
  throw 'Coding Hub admin-token file is missing; sign in to the local Hub and verify its data directory.'
}
if (-not (Test-Path -LiteralPath $CheckinScript -PathType Leaf)) { throw 'Snow check-in script is missing.' }

try {
  # Match the runner's lock order: the schedule runner cannot read a half-written account list.
  foreach ($guardPath in $guardPaths) {
    try {
      $guards += [IO.File]::Open($guardPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    } catch [IO.IOException] {
      throw 'Snow credentials are being used by check-in or another update; retry after it completes.'
    }
  }

  $config = Get-Content -LiteralPath $CheckinPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($config.PSObject.Properties.Name -contains 'accounts') {
    $accounts = @($config.accounts)
  } elseif ($config.userId -and $config.accessToken) {
    $accounts = @([pscustomobject]@{
      id = [string]$config.userId
      label = 'Snow account 1'
      userId = [int]$config.userId
      accessToken = [string]$config.accessToken
    })
  } else {
    throw 'Snow check-in credential file format is not recognized.'
  }

  $label = (Read-Host 'Local label for the Snow account').Trim()
  if ([string]::IsNullOrWhiteSpace($label) -or $label.Length -gt 48) {
    throw 'Label must contain 1 to 48 characters.'
  }
  $userIdText = Read-Host 'Snow user ID'
  $userId = 0
  if (-not [int]::TryParse($userIdText, [ref]$userId) -or $userId -le 0) {
    throw 'Snow user ID must be a positive integer.'
  }
  $existing = @($accounts | Where-Object { [int]$_.userId -eq $userId } | Select-Object -First 1)
  if ($existing.Count -gt 0) {
    $checkinAccount = $existing[0]
    Write-Host 'Using the existing locally managed check-in identity; its saved token will not be replaced.'
  } else {
    $accessToken = Read-Hidden 'Snow system access token (hidden input)'
    if ([string]::IsNullOrWhiteSpace($accessToken)) { throw 'Snow access token cannot be empty.' }
    $checkinAccount = [pscustomobject]@{
      id = [string]$userId
      label = $label
      userId = $userId
      accessToken = $accessToken
    }
  }

  $inferenceKey = Read-Hidden 'Snow inference API key (hidden input; not the system access token)'
  if ([string]::IsNullOrWhiteSpace($inferenceKey)) { throw 'Inference API key cannot be empty.' }

  $userHeaders = @{ Authorization = "Bearer $($checkinAccount.accessToken)"; 'New-Api-User' = [string]$userId; Accept = 'application/json' }
  $profile = Invoke-JsonRequest 'GET' $UserSelfUrl $userHeaders
  if ($profile.success -ne $true -or [int]$profile.data.id -ne $userId) {
    throw 'Snow access token does not match the entered user ID; no account was added.'
  }

  $keyHeaders = @{ Authorization = "Bearer $inferenceKey"; Accept = 'application/json' }
  $catalog = Invoke-JsonRequest 'GET' $UserModelUrl $keyHeaders
  $catalogModels = @($catalog.data | ForEach-Object { [string]$_.id } | Where-Object { $_ })
  if ($catalogModels -notcontains $ModelId) {
    throw 'Inference API key does not expose claude-fable-5-2; no account was added.'
  }

  $script:adminToken = (Get-Content -LiteralPath $AdminTokenPath -Raw -Encoding UTF8).Trim()
  if ([string]::IsNullOrWhiteSpace($script:adminToken)) { throw 'Coding Hub admin token is empty.' }
  $hubHeaders = @{ Authorization = "Bearer $script:adminToken"; Accept = 'application/json' }
  $providers = Invoke-JsonRequest 'GET' $ProviderApiUrl $hubHeaders
  $allProviders = @($providers.providers)
  $snowProviders = @($allProviders | Where-Object { $_.baseUrl -eq $BaseUrl })
  if ($snowProviders.Count -gt 1) { throw 'More than one Snow provider exists; review providers before linking a new key.' }

  if ($snowProviders.Count -eq 1) {
    $provider = $snowProviders[0]
    if ($provider.name -ne $ProviderName) { throw 'A Snow provider with a different label already exists; inspect it before adding keys.' }
    $enabledModels = @($provider.models | Where-Object { $_.enabled -ne $false } | ForEach-Object { [string]$_.id })
    if ($enabledModels.Count -ne 1 -or $enabledModels[0] -ne $ModelId) {
      throw 'Existing Snow provider is not limited to claude-fable-5-2; it was not changed.'
    }
    $providerId = [string]$provider.id
    $addBody = @{ provider = $providerId; apiKey = $inferenceKey; name = $label }
    $added = Invoke-JsonRequest 'POST' $AccountsApiUrl $hubHeaders $addBody
    $createdAccountId = if ($added.account.id) { [string]$added.account.id } elseif ($added.id) { [string]$added.id } else { $null }
    if (-not $createdAccountId) { throw 'Coding Hub did not return the new account ID.' }
  } else {
    $createBody = @{ name = $ProviderName; protocol = 'chat_completions'; baseUrl = $BaseUrl; apiKey = $inferenceKey }
    $created = Invoke-JsonRequest 'POST' $ProviderApiUrl $hubHeaders $createBody
    $providerId = if ($created.provider.id) { [string]$created.provider.id } elseif ($created.id) { [string]$created.id } else { $null }
    if (-not $providerId) {
      $providerRefresh = Invoke-JsonRequest 'GET' $ProviderApiUrl $hubHeaders
      $matches = @($providerRefresh.providers | Where-Object { $_.name -eq $ProviderName -and $_.baseUrl -eq $BaseUrl })
      if ($matches.Count -ne 1) { throw 'Could not uniquely identify the new Snow provider.' }
      $providerId = [string]$matches[0].id
    }
    $createdProvider = $true
    $createdProviderId = $providerId
    $modelBody = @{ providerId = $providerId; models = @(@{ id = $ModelId; enabled = $true }); mappings = @() }
    [void](Invoke-JsonRequest 'POST' $ModelApiUrl $hubHeaders $modelBody)
  }

  if ($existing.Count -eq 0) {
    $accounts += $checkinAccount
    $nextConfig = [ordered]@{ baseUrl = $BaseUrl; accounts = @($accounts) }
    Write-CheckinConfig $nextConfig
    $checkinAdded = $true
  }
  Write-Host 'Snow account onboarding succeeded.'
  Write-Host 'Inference API key: added to the Snow provider, which exposes only claude-fable-5-2.'
  Write-Host 'Check-in token: stored separately in the local restricted credential file.'
  Write-Host 'No inference request was sent. The next scheduled check-in will query status and only claim if needed.'
} catch {
  if ($createdProvider -or $createdAccountId) { Rollback-EngineEntry }
  if ($checkinAdded) {
    # Onboarding is exclusive-locked; reload and remove only this just-added userId.
    try {
      $latest = Get-Content -LiteralPath $CheckinPath -Raw -Encoding UTF8 | ConvertFrom-Json
      $kept = @($latest.accounts | Where-Object { [int]$_.userId -ne $userId })
      $restored = [ordered]@{ baseUrl = $BaseUrl; accounts = $kept }
      Write-CheckinConfig $restored
    } catch {
      Write-Warning 'Could not roll back the locally added check-in record; review the Snow account list before retrying.'
    }
  }
  throw 'Snow account onboarding failed; secret-bearing response text was suppressed.'
} finally {
  $accessToken = $null
  $inferenceKey = $null
  $script:adminToken = $null
  if ($tempPath -and (Test-Path -LiteralPath $tempPath)) { Remove-Item -LiteralPath $tempPath -Force }
  foreach ($guard in $guards) { $guard.Dispose() }
  foreach ($guardPath in $guardPaths) { Remove-Item -LiteralPath $guardPath -Force -ErrorAction SilentlyContinue }
}
