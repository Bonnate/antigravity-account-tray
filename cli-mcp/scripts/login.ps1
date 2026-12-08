param([string]$Cwd = (Join-Path $PSScriptRoot '..'), [string]$AccountId, [string]$Label, [switch]$NewAccount)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$node = (Get-Command node.exe -ErrorAction Stop).Source
Push-Location -LiteralPath $Cwd
try {
    $loginArgs = @()
    if ($AccountId) { $loginArgs += @('--account', $AccountId) }
    if ($Label) { $loginArgs += @('--label', $Label) }
    if ($NewAccount) { $loginArgs += '--new' }
    & $node (Join-Path $PSScriptRoot 'login.mjs') @loginArgs
    $loginExitCode = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $loginExitCode
