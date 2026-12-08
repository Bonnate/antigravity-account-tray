param([Parameter(Mandatory=$true)][string]$Id)

$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -ErrorAction Stop).Source
& $node (Join-Path $PSScriptRoot 'accounts.mjs') remove $Id
exit $LASTEXITCODE
