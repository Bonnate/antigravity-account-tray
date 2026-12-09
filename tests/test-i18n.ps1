# i18n check: dot-source tray.ps1 with -NoRun, then verify
#  1) the ko/en/zh tables have the same key set and placeholder ({0}..) counts
#  2) every T 'key' used in code is in the tables
#  3) format calls / fallback / language auto-detection / settings file saving work
#  4) no Hangul string literals remain in tray.ps1 and unified-cli.ps1 outside comments and tables
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File tests\test-i18n.ps1
# Safe while the tray is running: no menu/tray is shown, and the settings file uses a temporary path.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$root = Split-Path -Parent $PSScriptRoot
$tmpSettings = Join-Path ([IO.Path]::GetTempPath()) ('agt-i18n-test-' + [guid]::NewGuid().ToString('N') + '.json')
$env:ANTIGRAVITY_TRAY_SETTINGS_FILE = $tmpSettings

$script:Failures = 0
function Check([bool]$Condition, [string]$Name, [string]$Detail = '') {
    if ($Condition) { Write-Output "PASS  $Name" }
    else { $script:Failures++; Write-Output "FAIL  $Name $Detail" }
}

. (Join-Path $root 'tray.ps1') -NoRun
$ErrorActionPreference = 'Stop'

# 1) Key sets / placeholders
$langs = @('ko', 'en', 'zh')
$allKeys = @($langs | ForEach-Object { $script:I18n[$_].Keys } | Sort-Object -Unique)
foreach ($lang in $langs) {
    $missing = @($allKeys | Where-Object { -not $script:I18n[$lang].ContainsKey($_) })
    Check ($missing.Count -eq 0) "all $($allKeys.Count) keys present in '$lang'" ($missing -join ', ')
}
$placeholderMismatch = @()
foreach ($key in $allKeys) {
    $sets = @($langs | ForEach-Object { (@([regex]::Matches([string]$script:I18n[$_][$key], '\{\d+\}') | ForEach-Object Value | Sort-Object -Unique) -join ',') })
    if (@($sets | Sort-Object -Unique).Count -ne 1) { $placeholderMismatch += "$key [$($sets -join ' | ')]" }
}
Check ($placeholderMismatch.Count -eq 0) 'placeholders match across languages' ($placeholderMismatch -join '; ')

# 2) Every key used in code exists
$usedKeys = @()
foreach ($file in @('tray.ps1', 'unified-cli.ps1', 'imagen-tray.ps1')) {
    $src = [IO.File]::ReadAllText((Join-Path $root $file), [Text.Encoding]::UTF8)
    $usedKeys += @([regex]::Matches($src, "\bT\s+'([A-Za-z0-9_.]+)'") | ForEach-Object { $_.Groups[1].Value })
}
$usedKeys = @($usedKeys | Sort-Object -Unique)
$undefined = @($usedKeys | Where-Object { -not $script:I18n['en'].ContainsKey($_) })
Check ($undefined.Count -eq 0) "all $($usedKeys.Count) keys used in code are defined" ($undefined -join ', ')
$unused = @($allKeys | Where-Object { $_ -notin $usedKeys })
if ($unused.Count) { Write-Output "INFO  keys defined but not referenced via T '...': $($unused -join ', ')" }

# 3) Format calls / fallback
$script:TrayLang = 'en'
Check ((T 'switch.done' 'a@b.com') -eq "Switched to 'a@b.com'") 'format en' (T 'switch.done' 'a@b.com')
Check ((T 'backup.imported' 1 2 3 4) -eq 'IDE: 1 added / 2 kept; CLI: 3 added / 4 kept') 'format en, 4 args' (T 'backup.imported' 1 2 3 4)
$script:TrayLang = 'ko'
Check ((T 'time.hourMinAgo' 3 5) -eq '3시간 5분 전') 'format ko' (T 'time.hourMinAgo' 3 5)
Check ((T 'quota.short' '80%' '?') -eq '주간 80% / 5시간 ?') 'format ko quota' (T 'quota.short' '80%' '?')
$script:TrayLang = 'zh'
Check ((T 'switch.done' 'x') -eq '已切换到“x”') 'format zh' (T 'switch.done' 'x')
Check ((T 'menu.deleteItem' 'a{0}b') -eq '删除 a{0}b...') 'braces in args are not re-formatted' (T 'menu.deleteItem' 'a{0}b')
Check ((T 'no.such.key') -eq 'no.such.key') 'unknown key falls back to key'
$script:I18n['zh'].Remove('menu.exit'); try {
    Check ((T 'menu.exit') -eq 'Exit') 'missing zh key falls back to en' (T 'menu.exit')
} finally { $script:I18n['zh']['menu.exit'] = '退出' }
$script:TrayLang = 'fr'
Check ((T 'menu.exit') -eq 'Exit') 'unknown language falls back to en'

# Language auto-detection
$origCulture = [Threading.Thread]::CurrentThread.CurrentUICulture
try {
    foreach ($case in @(@('ko-KR', 'ko'), @('zh-CN', 'zh'), @('zh-TW', 'zh'), @('en-US', 'en'), @('fr-FR', 'en'), @('ja-JP', 'en'))) {
        [Threading.Thread]::CurrentThread.CurrentUICulture = New-Object Globalization.CultureInfo($case[0])
        Check ((Resolve-TrayLanguage 'auto') -eq $case[1]) "auto with UI culture $($case[0]) -> $($case[1])" (Resolve-TrayLanguage 'auto')
    }
} finally { [Threading.Thread]::CurrentThread.CurrentUICulture = $origCulture }
Check ((Resolve-TrayLanguage 'zh') -eq 'zh') 'explicit preference wins over culture'

# Settings file save/load (temporary path)
Check ($script:TraySettingsFile -eq $tmpSettings) 'settings path override used by test'
Check ((Get-TrayLanguagePreference) -eq 'auto') 'no settings file -> auto'
try {
    '{"other":123}' | Set-Content -LiteralPath $tmpSettings -Encoding UTF8
    Set-TrayLanguage 'zh' -Save
    Check ($script:TrayLang -eq 'zh' -and (Get-TrayLanguagePreference) -eq 'zh') 'save zh and read back'
    $saved = Get-Content -LiteralPath $tmpSettings -Raw | ConvertFrom-Json
    Check ($saved.other -eq 123) 'other settings keys are preserved'
    Set-TrayLanguage 'bogus' -Save
    Check ((Get-TrayLanguagePreference) -eq 'auto') 'invalid preference stored as auto'
    '{ broken' | Set-Content -LiteralPath $tmpSettings -Encoding UTF8
    Check ((Get-TrayLanguagePreference) -eq 'auto') 'broken settings file -> auto'
} finally { Remove-Item -LiteralPath $tmpSettings -Force -ErrorAction SilentlyContinue }

# Language menu: 4 items, the radio check matches the current setting
Set-TrayLanguage 'en'
$menu = New-UnifiedLanguageMenu
$texts = @($menu.MenuItems | ForEach-Object Text)
Check ($menu.Text -eq 'Language' -and $texts.Count -eq 4) 'language menu has 4 choices' ($texts -join ' / ')
Check (($texts -join '|') -eq 'Auto|한국어|English|中文') 'language menu labels' ($texts -join '|')
$checked = @($menu.MenuItems | Where-Object Checked | ForEach-Object Text)
Check ($checked.Count -eq 1 -and $checked[0] -eq 'English' -and $menu.MenuItems[2].RadioCheck) 'only current language is radio-checked' ($checked -join ',')
$menu.Dispose()

# 4) Hangul string literals (token based, comments excluded)
$hangul = '[\uac00-\ud7a3\u1100-\u11ff\u3131-\u318e]'
$allowed = @()  # no intentional exceptions
foreach ($file in @('tray.ps1', 'unified-cli.ps1', 'imagen-tray.ps1')) {
    $tokens = $null; $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $file), [ref]$tokens, [ref]$errors)
    Check ($errors.Count -eq 0) "$file parses without errors" (($errors | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }) -join '; ')
    $hits = @($tokens | Where-Object {
        $_.Kind -ne 'Comment' -and $_.Text -match $hangul -and ($allowed -notcontains $_.Text)
    })
    Check ($hits.Count -eq 0) "$file has no Hangul string literals outside comments" (($hits | ForEach-Object { "L$($_.Extent.StartLineNumber): $($_.Text)" }) -join '; ')
}
$tokens = $null; $errors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root 'i18n.ps1'), [ref]$tokens, [ref]$errors)
Check ($errors.Count -eq 0) 'i18n.ps1 parses without errors'

Remove-Item Env:\ANTIGRAVITY_TRAY_SETTINGS_FILE -ErrorAction SilentlyContinue
if ($script:Failures) { Write-Output "`n$($script:Failures) check(s) failed"; exit 1 }
Write-Output "`nAll i18n checks passed"
exit 0
