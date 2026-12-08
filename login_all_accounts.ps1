# Google Flow Multi-Account Auto-Registration Script
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$gflowHome = Join-Path $env:LOCALAPPDATA 'ffroliva\gflow-cli'

# Discover saved Antigravity IDE profiles dynamically (no hardcoded personal emails)
$profilesDir = Join-Path $env:APPDATA 'Antigravity\Profiles'
$targetAccounts = @()
if (Test-Path -LiteralPath $profilesDir) {
    foreach ($dir in (Get-ChildItem -LiteralPath $profilesDir -Directory | Sort-Object Name)) {
        if ($dir.Name -match '@') {
            $pName = ($dir.Name.Split('@')[0] -replace '[^a-zA-Z0-9_-]', '_')
            $targetAccounts += @{ Name = $pName; Email = $dir.Name }
        }
    }
}

$total = $targetAccounts.Count
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "   Google Flow (gflow-cli) - register all accounts one by one" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
if ($total -eq 0) {
    Write-Host "No saved Antigravity profiles found: $profilesDir" -ForegroundColor Yellow
    pause
    exit 0
}
Write-Host "Opens a Chrome sign-in window for each unregistered account (${total} accounts in total)."
Write-Host "Sign in; once the Flow editor appears, the next account starts."
Write-Host ""

$index = 0
foreach ($acc in $targetAccounts) {
    $index++
    $pDir = Join-Path $gflowHome "profile_$($acc.Name)"
    $isRegistered = (Test-Path (Join-Path $pDir "Default\Network\Cookies")) -or (Test-Path (Join-Path $pDir "Cookies"))

    if ($isRegistered) {
        Write-Host "[$index/$total] '$($acc.Email)' ($($acc.Name)) -> already registered, skipping." -ForegroundColor Green
        continue
    }

    Write-Host "----------------------------------------------------------"
    Write-Host "[$index/$total] '$($acc.Email)' ($($acc.Name)) opening sign-in window..." -ForegroundColor Yellow
    Write-Host "Sign in to this account in Chrome and wait for the Flow screen."
    
    $exe = Join-Path $env:USERPROFILE '.local\bin\gflow.exe'
    if (-not (Test-Path $exe)) { $exe = 'gflow' }

    & $exe auth login --profile $acc.Name --account $acc.Email --browser chrome

    Write-Host "[$index/$total] '$($acc.Email)' sign-in step done." -ForegroundColor Green
}

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "All accounts checked." -ForegroundColor Cyan
Write-Host "Registered profiles:"
& gflow auth list
Write-Host "==========================================================" -ForegroundColor Cyan
pause
