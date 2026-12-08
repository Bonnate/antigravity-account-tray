$ErrorActionPreference = 'Stop'
$project = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$server = Join-Path $project 'src\server.mjs'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$configHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$config = Join-Path $configHome 'config.toml'
if (Test-Path -LiteralPath $config) { Copy-Item -LiteralPath $config -Destination ($config + '.gemini-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss')) }
$codex = (Get-Command codex -ErrorAction Stop).Source
& $codex mcp add gemini_cli_account_supervisor -- $node $server
if ($LASTEXITCODE -ne 0) { throw 'Codex MCP registration failed.' }
Write-Host 'Registered gemini_cli_account_supervisor. New chats load both Gemini and Claude MCP tools.'
Write-Host 'An already-open chat can call the same MCP tools through: node scripts/mcp-call.mjs <tool> [arguments.json]'
