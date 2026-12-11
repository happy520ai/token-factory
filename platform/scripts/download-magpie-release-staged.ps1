$ErrorActionPreference = 'Stop'
$assetDir = 'F:\token管理工厂\platform\data\tmp\magpie-v0.1.6066-20261210-1000\asset'
$sumDir = 'F:\token管理工厂\platform\data\tmp\magpie-v0.1.6066-20261210-1000\checksums'
$assetName = 'magpie-cli-windows-amd64.exe'
$version = 'v0.1.6066'
$size = 105588736L
$sha = 'db6d2d817b4b0b66f405467b32fbdb65441576902b01e66ab68dcfddf2962e80'
$url = "https://github.com/yetone/magpie-releases/releases/download/$version/$assetName"
$sumUrl = "https://github.com/yetone/magpie-releases/releases/download/$version/SHA256SUMS"
$sumPath = Join-Path $sumDir 'SHA256SUMS'
& curl.exe -q -fL --http1.1 --connect-timeout 15 --max-time 90 -o $sumPath $sumUrl
if ($LASTEXITCODE -ne 0) { throw "SHA256SUMS download failed rc=$LASTEXITCODE" }
$line = Get-Content $sumPath | Where-Object { $_ -match [regex]::Escape($assetName) } | Select-Object -First 1
if (-not $line -or $line -notmatch $sha) { throw 'official SHA256SUMS does not contain the expected Windows asset hash' }
$chunkDir = Join-Path $assetDir 'chunks'
New-Item -ItemType Directory -Path $chunkDir -Force | Out-Null
$chunkSize = 1048576
$part = Join-Path $assetDir "$assetName.part"
if (Test-Path $part) { Remove-Item -LiteralPath $part -Force }
$chunks = [int][math]::Ceiling($size / $chunkSize)
for ($index = 0; $index -lt $chunks; $index++) {
  $start = [long]$index * $chunkSize
  $end = [math]::Min($start + $chunkSize - 1, $size - 1)
  $chunk = Join-Path $chunkDir ("chunk-{0:D4}.part" -f $index)
  $want = $end - $start + 1
  $ok = $false
  for ($attempt = 1; $attempt -le 6 -and -not $ok; $attempt++) {
    if (Test-Path $chunk) { Remove-Item -LiteralPath $chunk -Force }
    & curl.exe -q -fL --http1.1 --connect-timeout 10 --max-time 90 -r "$start-$end" -o $chunk $url
    if ($LASTEXITCODE -eq 0 -and (Test-Path $chunk) -and (Get-Item $chunk).Length -eq $want) { $ok = $true; break }
    if (Test-Path $chunk) { Remove-Item -LiteralPath $chunk -Force }
    Start-Sleep -Seconds ([math]::Min($attempt * 2, 10))
  }
  if (-not $ok) { throw "range $start-$end failed after retries" }
  Write-Output ("downloaded={0}/{1}" -f ($end + 1), $size)
}
$stream = [IO.File]::Open($part, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
try {
  Get-ChildItem $chunkDir -Filter 'chunk-*.part' | Sort-Object Name | ForEach-Object {
    $bytes = [IO.File]::ReadAllBytes($_.FullName)
    $stream.Write($bytes, 0, $bytes.Length)
  }
} finally { $stream.Dispose() }
$item = Get-Item $part
$actual = (Get-FileHash -Algorithm SHA256 $part).Hash.ToLower()
Write-Output ("bytes={0} sha256={1}" -f $item.Length, $actual)
if ($item.Length -ne $size -or $actual -ne $sha) { throw 'final asset size/hash mismatch' }
$final = Join-Path $assetDir $assetName
if (Test-Path $final) { throw 'final staged asset already exists' }
Move-Item -LiteralPath $part -Destination $final
Write-Output ("VERIFIED_STAGED={0}" -f $final)
