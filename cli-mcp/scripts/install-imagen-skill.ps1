# Installs the gemini-imagen skill for Claude Code, Codex and Antigravity (user-wide).
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$utf8 = New-Object System.Text.UTF8Encoding($false)
$skill = [IO.File]::ReadAllText((Join-Path $repo 'cli-mcp\skills\gemini-imagen\SKILL.md'), $utf8)
$skill = $skill.Replace('{{CLI}}', (Join-Path $repo 'imagen.cmd'))
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$roots = (Join-Path $env:USERPROFILE '.claude\skills'), (Join-Path $codexHome 'skills'), (Join-Path $env:USERPROFILE '.gemini\config\skills')
foreach ($root in $roots) {
    $dir = Join-Path $root 'gemini-imagen'
    New-Item -ItemType Directory -Force $dir | Out-Null
    [IO.File]::WriteAllText((Join-Path $dir 'SKILL.md'), $skill, $utf8)
    Write-Output "Skill: $dir"
}
