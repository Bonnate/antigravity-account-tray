param([switch]$NoLaunch)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$engine = Join-Path $root 'cli-mcp'
$node = (Get-Command node.exe -ErrorAction Stop).Source
if (-not (Test-Path -LiteralPath (Join-Path $engine 'node_modules\@modelcontextprotocol\sdk\package.json'))) {
    & npm ci --prefix $engine --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'MCP dependency installation failed.' }
}
if (-not (Test-Path -LiteralPath (Join-Path $engine '.runtime\agy\agy.exe'))) {
    & (Join-Path $engine 'scripts\install-agy.ps1')
}
& $node (Join-Path $engine 'scripts\tray-bridge.mjs') sync | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Account linking failed; existing profiles were preserved.' }
& $node (Join-Path $engine 'scripts\restart-daemon.mjs')
if ($LASTEXITCODE -ne 0) { throw 'MCP restart failed. Active jobs are preserved; complete them before installing again.' }
& (Join-Path $engine 'scripts\register-codex-mcp.ps1')

$configHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$skillSource = Join-Path $engine 'skills\gemini-cli-mcp\SKILL.md'
$skillTarget = Join-Path $configHome 'skills\gemini-cli-mcp\SKILL.md'
$legacyRoot = Join-Path (Split-Path -Parent $root) 'gemini-cli-account-supervisor-mcp'
$legacySkill = Join-Path $legacyRoot 'skills\gemini-cli-mcp\SKILL.md'
if (Test-Path -LiteralPath $skillTarget) {
    $existingHash = (Get-FileHash -LiteralPath $skillTarget).Hash
    if ($existingHash -ne (Get-FileHash -LiteralPath $skillSource).Hash) {
        if (-not (Test-Path -LiteralPath $legacySkill) -or $existingHash -ne (Get-FileHash -LiteralPath $legacySkill).Hash) {
            throw 'A custom Gemini MCP skill exists; it was preserved. Compare it with cli-mcp\skills\gemini-cli-mcp\SKILL.md.'
        }
        Copy-Item -LiteralPath $skillTarget -Destination ($skillTarget + '.before-unified-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
        Copy-Item -LiteralPath $skillSource -Destination $skillTarget
    }
} else {
    New-Item -ItemType Directory -Path (Split-Path -Parent $skillTarget) -Force | Out-Null
    Copy-Item -LiteralPath $skillSource -Destination $skillTarget
}

$claudeSkillSource = Join-Path $engine 'skills\claude-cli-mcp\SKILL.md'
$claudeSkillTarget = Join-Path $configHome 'skills\claude-cli-mcp\SKILL.md'
if (Test-Path -LiteralPath $claudeSkillTarget) {
    if ((Get-FileHash -LiteralPath $claudeSkillTarget).Hash -ne (Get-FileHash -LiteralPath $claudeSkillSource).Hash) {
        throw 'A custom Claude MCP skill exists; it was preserved. Compare it with cli-mcp\skills\claude-cli-mcp\SKILL.md.'
    }
} else {
    New-Item -ItemType Directory -Path (Split-Path -Parent $claudeSkillTarget) -Force | Out-Null
    Copy-Item -LiteralPath $claudeSkillSource -Destination $claudeSkillTarget
}

$stateDirectory = if ($env:GEMINI_SUPERVISOR_STATE_DIR) { [IO.Path]::GetFullPath($env:GEMINI_SUPERVISOR_STATE_DIR) } else { Join-Path $env:LOCALAPPDATA 'GeminiCliSupervisorMcp' }
$backup = Join-Path $stateDirectory ('migration-backups\startup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$legacyValue = (Get-ItemProperty -LiteralPath $runKey -Name 'GeminiCliAccountSupervisorTray' -ErrorAction SilentlyContinue).GeminiCliAccountSupervisorTray
$legacyVbs = Join-Path $legacyRoot 'run-tray.vbs'
if ($legacyValue -and $legacyValue.Contains('"' + $legacyVbs + '"')) {
    New-Item -ItemType Directory -Path $backup -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $backup 'legacy-run-value.txt'),$legacyValue,(New-Object Text.UTF8Encoding($false)))
    Remove-ItemProperty -LiteralPath $runKey -Name 'GeminiCliAccountSupervisorTray'
}
$legacyShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\Gemini CLI Account Supervisor.lnk'
if (Test-Path -LiteralPath $legacyShortcut) {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($legacyShortcut)
    if ($shortcut.Arguments.Contains('"' + $legacyVbs + '"')) {
        New-Item -ItemType Directory -Path $backup -Force | Out-Null
        $resolvedBackup=[IO.Path]::GetFullPath($backup)
        $resolvedState=[IO.Path]::GetFullPath($stateDirectory).TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar
        if (-not $resolvedBackup.StartsWith($resolvedState,[StringComparison]::OrdinalIgnoreCase)) { throw 'Startup backup path is outside the state directory.' }
        Move-Item -LiteralPath $legacyShortcut -Destination (Join-Path $backup 'Gemini CLI Account Supervisor.lnk')
    }
}
if (-not $NoLaunch) {
    $trayPaths = @((Join-Path $root 'tray.ps1'),(Join-Path $legacyRoot 'tray.ps1'))
    foreach ($process in @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'")) {
        if ($process.ProcessId -eq $PID) { continue }
        foreach ($trayPath in $trayPaths) {
            if ($process.CommandLine -and $process.CommandLine.Contains('"' + $trayPath + '"')) { Stop-Process -Id $process.ProcessId -ErrorAction Stop; break }
        }
    }
}
& (Join-Path $root 'install-startup.ps1') -NoLaunch:$NoLaunch
Write-Host 'Antigravity unified tray, Gemini/Claude MCP, and both Codex skills are installed.'
