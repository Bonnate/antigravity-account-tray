param([string]$Id, [string]$Label)

$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -ErrorAction Stop).Source
if ($Id) {
    $created = & $node (Join-Path $PSScriptRoot 'accounts.mjs') add $(if ($Label) { $Label } else { $Id }) $Id
    if ($LASTEXITCODE -ne 0) { throw 'Could not add the CLI account.' }
    & (Join-Path $PSScriptRoot 'login.ps1') -AccountId $Id
} else { & (Join-Path $PSScriptRoot 'login.ps1') -NewAccount -Label $Label }
exit $LASTEXITCODE
