$ErrorActionPreference = 'Stop'
$configDirectory = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$destination = Join-Path $configDirectory 'skills\gemini-cli-mcp'
$source = Join-Path (Split-Path -Parent $PSScriptRoot) 'skills\gemini-cli-mcp\SKILL.md'
New-Item -ItemType Directory -Path $destination -Force | Out-Null
$target = Join-Path $destination 'SKILL.md'
if (Test-Path -LiteralPath $target) {
    if ((Get-FileHash -LiteralPath $source).Hash -eq (Get-FileHash -LiteralPath $target).Hash) { Write-Host 'Gemini MCP skill is already installed.'; exit 0 }
    throw 'A different gemini-cli-mcp skill already exists; it was preserved. Review both versions before replacing it.'
}
Copy-Item -LiteralPath $source -Destination $target
Write-Host "Installed skill: $target"
