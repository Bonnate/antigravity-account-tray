# Remove startup registration (registry and shortcut) and stop the running tray.
$ErrorActionPreference = 'Continue'

# 0. AppUserModelID
Remove-Item -Path 'HKCU:\Software\Classes\AppUserModelId\Antigravity.AccountTray' -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "Notification AppUserModelID removed"

# 1. Registry Run key
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$regName = 'AntigravityAccountTray'
Remove-ItemProperty -Path $regPath -Name $regName -ErrorAction SilentlyContinue
Write-Host "Registry startup entry removed: $regName"

# 2. Startup folder shortcut
$link = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\Antigravity Account Tray.lnk'
if (Test-Path $link) { Remove-Item -LiteralPath $link -Force; Write-Host "Deleted: $link" }
else { Write-Host 'No startup shortcut (already removed)' }

# 3. Stop the tray.ps1 host process
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*antigravity-account-tray\tray.ps1*' } |
    ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force
        Write-Host "Tray stopped (pid $($_.ProcessId))"
    }
