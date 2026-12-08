param()
$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$release = Get-Content -LiteralPath (Join-Path $projectRoot 'resources\agy-release.json') -Raw | ConvertFrom-Json
$destination = Join-Path $projectRoot '.runtime\agy'
New-Item -ItemType Directory -Path $destination -Force | Out-Null
$binary = Join-Path $destination 'agy.exe'
if ((Test-Path -LiteralPath $binary) -and (Get-FileHash -LiteralPath $binary -Algorithm SHA512).Hash.ToLowerInvariant() -eq $release.sha512) {
    Write-Host "Verified Antigravity CLI $($release.version): $binary"
    exit 0
}
$download = Join-Path $destination ('download-' + [Guid]::NewGuid().ToString() + '.exe')
Invoke-WebRequest -Uri $release.url -OutFile $download
if ((Get-FileHash -LiteralPath $download -Algorithm SHA512).Hash.ToLowerInvariant() -ne $release.sha512) {
    throw 'Official AGY release checksum did not match. Download preserved for inspection; installed executable was not replaced.'
}
Move-Item -LiteralPath $download -Destination $binary -Force
Write-Host "Installed and verified Antigravity CLI $($release.version): $binary"
