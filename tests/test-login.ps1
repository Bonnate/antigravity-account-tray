# Login save / switch / add flows against a throwaway data folder and a test-only credential name.
# The real Antigravity data, login and app are never touched.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('agm_login_test_' + [guid]::NewGuid().ToString('N'))
$realAppData = $env:APPDATA
New-Item -ItemType Directory -Path (Join-Path $sandbox 'Antigravity\User') -Force | Out-Null
$env:APPDATA = $sandbox
$failed = 0
function Check([string]$Name, [bool]$Ok) {
    if ($Ok) { Write-Host "PASS $Name" } else { Write-Host "FAIL $Name"; $script:failed++ }
}
try {
    . (Join-Path $repo 'tray.ps1') -NoRun
    $CredTarget = 'gemini:antigravity-login-test'
    $ExePath = 'C:\not-started.exe'
    $script:launches = 0
    function Stop-Antigravity([switch]$Graceful) {}
    function Start-AntigravityApp { $script:launches++ }
    function Start-Sleep {}

    function New-Login([string]$Email, [string]$Access) {
        $json = @{ token = @{ access_token = $Access; token_type = 'Bearer'; refresh_token = "refresh-$Email" }; auth_method = 'consumer'; id_token_email = $Email; writer_id = 'w' } | ConvertTo-Json -Compress
        return ,([Text.Encoding]::UTF8.GetBytes($json))
    }
    function Saved([string]$Email) {
        $enc = [IO.File]::ReadAllBytes((Join-Path (Join-Path $ProfilesPath $Email) 'credential.blob'))
        return [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($enc, $null, 'CurrentUser'))
    }
    function Live { try { return [Text.Encoding]::UTF8.GetString((Read-CredBlob)) } catch { return '' } }

    Write-CredBlob (New-Login 'a@example.com' 'a1')
    Check 'save creates the account' ((Save-CurrentAccount) -eq 'a@example.com')
    Write-CredBlob (New-Login 'a@example.com' 'a2')
    Check 'saving again replaces the stored login' ((Save-CurrentAccount) -eq 'UPDATED' -and (Saved 'a@example.com') -match '"a2"')

    Write-CredBlob (New-Login 'b@example.com' 'b1')
    Check 'background sync never adds an account' (-not (Sync-ActiveLogin) -and -not (Test-Path (Join-Path $ProfilesPath 'b@example.com')))
    [void](Save-CurrentAccount)
    Write-CredBlob (New-Login 'b@example.com' 'b2')
    Switch-Profile 'a@example.com'
    Check 'switch keeps the latest login of the account being left' ((Saved 'b@example.com') -match '"b2"')
    Check 'switch installs the chosen login and starts the app' ((Live) -match '"a2"' -and $script:launches -eq 1)

    Write-CredBlob (New-Login 'b@example.com' 'b3')
    Check 'a sign-in made inside the app is followed' ((Sync-ActiveLogin) -and (Get-ActiveProfile) -eq 'b@example.com' -and (Saved 'b@example.com') -match '"b3"')

    Start-AccountSignIn
    Check 'adding an account empties the stored login' ((Live) -eq '' -and (Complete-AccountSignIn) -eq '')
    Write-CredBlob (New-Login 'c@example.com' 'c1')
    Check 'the new sign-in is saved and becomes active' ((Complete-AccountSignIn) -eq 'c@example.com' -and (Saved 'c@example.com') -match '"c1"' -and (Get-ActiveProfile) -eq 'c@example.com')

    Start-AccountSignIn
    Stop-AccountSignIn
    Check 'cancelling restores the previous account' ((Live) -match '"c1"' -and (Get-ActiveProfile) -eq 'c@example.com')

    Remove-CredBlob
    Switch-Profile 'a@example.com'
    Check 'switching works while signed out' ((Live) -match '"a2"')
} finally {
    try { if ($CredTarget -eq 'gemini:antigravity-login-test') { Remove-CredBlob } } catch {}
    $env:APPDATA = $realAppData
    if ($sandbox -like '*agm_login_test_*') { Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue }
}
if ($failed) { Write-Host "$failed failed"; exit 1 }
Write-Host 'all passed'
