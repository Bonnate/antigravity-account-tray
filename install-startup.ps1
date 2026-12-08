# Register the tray to start with Windows:
# 1. HKCU:\Software\Microsoft\Windows\CurrentVersion\Run (the most reliable autostart)
# 2. Startup folder shortcut
# 3. Start the tray right away
param([switch]$NoLaunch)
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$vbs = Join-Path $here 'run-tray.vbs'
if (-not (Test-Path $vbs)) { throw "run-tray.vbs not found: $vbs" }
if (-not (Test-Path (Join-Path $here 'tray.ps1'))) { throw 'tray.ps1 not found' }

$wscript = Join-Path $env:WINDIR 'System32\wscript.exe'

# 0. Notification AppUserModelID (shows the app name instead of 'Windows PowerShell')
$aumid = 'Antigravity.AccountTray'
$regAumid = "HKCU:\Software\Classes\AppUserModelId\$aumid"
if (-not (Test-Path $regAumid)) { New-Item -Path $regAumid -Force | Out-Null }
Set-ItemProperty -Path $regAumid -Name 'DisplayName' -Value 'Antigravity Account Manager'
Set-ItemProperty -Path $regAumid -Name 'IconUri' -Value (Join-Path $here 'app-icon.ico')
Set-ItemProperty -Path $regAumid -Name 'ShowInSettings' -Value 1 -Type DWord
Write-Host "Notification AppUserModelID registered: $aumid"

# 1. Registry Run key
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$regName = 'AntigravityAccountTray'
$regValue = '"{0}" "{1}"' -f $wscript, $vbs
Set-ItemProperty -Path $regPath -Name $regName -Value $regValue
Write-Host "Registry startup entry added: $regPath -> $regName"

# 2. Startup folder shortcut
$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$link = Join-Path $startup 'Antigravity Account Tray.lnk'

$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($link)
$sc.TargetPath = $wscript
$sc.Arguments = '"{0}"' -f $vbs
$sc.WorkingDirectory = $here
$sc.Description = 'Antigravity IDE + CLI + MCP account manager'
$icon = Join-Path $here 'app-icon.ico'
if (Test-Path $icon) { $sc.IconLocation = $icon }
$sc.Save()
Write-Host "Startup shortcut created: $link"

# 3. Start now if not running
$trayPath = Join-Path $here 'tray.ps1'
$running = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('"' + $trayPath + '"') }
if (-not $running -and -not $NoLaunch) {
    Start-Process -FilePath $wscript -ArgumentList "`"$vbs`"" -WorkingDirectory $here -WindowStyle Hidden
    Write-Host "Tray started in the background."
} else {
    Write-Host "Tray is already running, or launch skipped."
}

