# Logic checks for imagen-tray.ps1 (argument building, results, history, settings, i18n keys).
# Uses a throwaway APPDATA folder; never starts the tray or a generation.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$realAppData = $env:APPDATA
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('imgt_test_' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $sandbox | Out-Null
$env:APPDATA = $sandbox
$failed = 0
function Check([string]$Name, [bool]$Ok) { if ($Ok) { Write-Host "PASS $Name" } else { Write-Host "FAIL $Name"; $script:failed++ } }
try {
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $repo 'imagen-tray.ps1'), [ref]$null, [ref]$errors)
    Check 'imagen-tray.ps1 parses' ($errors.Count -eq 0)
    . (Join-Path $repo 'imagen-tray.ps1')

    $s = Get-ImagenSettings
    Check 'defaults' ($s.aspect -eq 'Auto' -and $s.count -eq 1 -and $s.removeWatermark -eq $true)
    $s.aspect = '16:9'; $s.count = 3; $s.removeWatermark = $false; Save-ImagenSettings $s
    $r = Get-ImagenSettings
    Check 'settings round trip' ($r.aspect -eq '16:9' -and $r.count -eq 3 -and $r.removeWatermark -eq $false)

    Check 'argument quoting' ((ConvertTo-ArgumentString @('a b', 'c"d', 'e', '')) -eq '"a b" "c\"d" e ""')
    $spec = [pscustomobject]@{ Prompt = "- a red`r`nboat"; Aspect = '16:9'; Count = 2; References = @('C:\a b\ref.png'); Output = 'C:\out dir'; RemoveWatermark = $false }
    Check 'arguments skip the cleaner by default' (((New-ImagenArguments $spec) -join '|') -eq '--json|-o|C:\out dir|-n|2|--no-clean|-a|16:9|-r|C:\a b\ref.png|--|- a red boat')
    $spec.RemoveWatermark = $true; $spec.Aspect = 'Auto'
    $a = New-ImagenArguments $spec
    Check 'cleaner switch and auto aspect' (-not $a.Contains('--no-clean') -and -not $a.Contains('-a'))

    $json = '{"results":[{"output":"C:\\x\\a.png","error":null}],"note":null}'
    $ok = @(ConvertFrom-ImagenOutput ("queued 1 job(s)`n" + $json))
    Check 'result line is parsed' ($ok.Count -eq 1 -and $ok[0].output -eq 'C:\x\a.png')
    Check 'no JSON gives null' ($null -eq (ConvertFrom-ImagenOutput 'boom'))

    1..35 | ForEach-Object { Add-ImagenHistory "p$_" "C:\f$_.png" }
    $h = @(Get-ImagenHistory)
    Check 'history keeps the newest 30' ($h.Count -eq 30 -and $h[0].prompt -eq 'p35')
    Check 'engine is found in this repository' (Test-ImagenEngineDir $repo)

    $text = Get-Content -LiteralPath (Join-Path $repo 'imagen-tray.ps1') -Raw -Encoding UTF8
    Check 'no Hangul in imagen-tray.ps1' ($text -notmatch '[\uAC00-\uD7A3]')
    $i18n = Get-Content -LiteralPath (Join-Path $repo 'i18n.ps1') -Raw -Encoding UTF8
    $used = [regex]::Matches($text, "T '(img\.[\w.]+)'") | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
    $missing = @($used | Where-Object { ([regex]::Matches($i18n, "'" + [regex]::Escape($_) + "'")).Count -lt 3 })
    Check 'every img.* key exists in ko/en/zh' ($missing.Count -eq 0)
} finally {
    $env:APPDATA = $realAppData
    if ($sandbox -like '*imgt_test_*') { Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue }
}
if ($failed) { Write-Host "$failed failed"; exit 1 }
Write-Host 'all passed'
