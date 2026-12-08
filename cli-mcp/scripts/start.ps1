$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$server = Join-Path $PSScriptRoot '..\src\server.mjs'
& $node $server
exit $LASTEXITCODE
