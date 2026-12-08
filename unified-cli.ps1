# Shared account UI and the embedded CLI/MCP bridge. IDE switching stays in tray.ps1.
$script:CliEngineDir = Join-Path $AppDir 'cli-mcp'
$script:CliBridge = Join-Path $script:CliEngineDir 'scripts\tray-bridge.mjs'
$script:IncognitoLoginScript = Join-Path $script:CliEngineDir 'scripts\incognito-login.ps1'
$script:IncognitoLoginPending = $null
$script:UnifiedSnapshot = $null
$script:UnifiedCliError = ''
$script:CliPending = $null
$script:QuotaAutoRefreshEnabled = $true
$script:QuotaAutoRefreshIntervalMs = 300000
$script:QuotaAutoTimer = $null
$script:QuotaAutoPending = $null
$script:QuotaAutoLastUpdated = $null
$script:QuotaAutoLastError = ''
$script:IdeAutoSwitchTimer = $null
$script:IdeAutoSwitchItem = $null
$script:IdeAutoSwitchLastAttempt = [datetime]::MinValue
$script:UsageMenu = $null
$script:UnifiedAccountsForm = $null
$script:UnifiedGrid = $null
$script:UnifiedNL = [Environment]::NewLine
$script:UnifiedNode = try { (Get-Command node.exe -ErrorAction Stop).Source } catch { $null }

function Get-UnifiedPlanLabel($Account) {
    if ($null -eq $Account) { return '' }
    $prop = $Account.PSObject.Properties['subscription']
    if ($prop -and -not [string]::IsNullOrWhiteSpace([string]$prop.Value)) { return ([string]$prop.Value).Trim() }
    if (Get-Command Read-Subscriptions -ErrorAction SilentlyContinue) {
        $subs = Read-Subscriptions
        foreach ($candidate in @($Account.ideProfileName, $Account.email, $Account.key)) {
            if ($candidate -and $subs.ContainsKey([string]$candidate)) { return [string]$subs[[string]$candidate] }
        }
    }
    return ''
}
function Format-UnifiedAccountLabel($Account) {
    $label = if ($Account.label) { [string]$Account.label } else { [string]$Account.email }
    $plan = Get-UnifiedPlanLabel $Account
    if ($plan) { return "[$plan] $label" }
    return $label
}
function Get-UnifiedPlanSortRank([string]$Plan) {
    if ([string]::IsNullOrWhiteSpace($Plan)) { return 99 }
    switch ($Plan.Trim().ToLowerInvariant()) {
        'ultra' { return 0 }
        'pro'   { return 1 }
        'jio'   { return 2 }
        'free'  { return 3 }
        default { return 50 }
    }
}
function Get-UnifiedQuotaBucketPercent($Quota, [string]$BucketId) {
    if ($null -eq $Quota -or $null -eq $Quota.buckets) { return $null }
    $hit = @($Quota.buckets | Where-Object { $_.id -eq $BucketId } | Select-Object -First 1)
    if ($hit.Count -and $null -ne $hit[0].remainingPercent) { return [double]$hit[0].remainingPercent }
    return $null
}
function Format-UnifiedShortQuota($Quota) {
    $weekly = Get-UnifiedQuotaBucketPercent $Quota 'gemini-weekly'
    $hours  = Get-UnifiedQuotaBucketPercent $Quota 'gemini-5h'
    if ($null -eq $weekly -and $null -eq $hours) { return (T 'quota.notChecked') }
    $wTxt = if ($null -ne $weekly) { "$weekly%" } else { '?' }
    $hTxt = if ($null -ne $hours) { "$hours%" } else { '?' }
    return (T 'quota.short' $wTxt $hTxt)
}
function Sort-UnifiedByPlanAndQuota($Items, [scriptblock]$GetPlan, [scriptblock]$GetQuota, [scriptblock]$GetName) {
    $decorated = foreach ($item in @($Items)) {
        $plan = [string](& $GetPlan $item)
        $quota = & $GetQuota $item
        $w = Get-UnifiedQuotaBucketPercent $quota 'gemini-weekly'
        $h = Get-UnifiedQuotaBucketPercent $quota 'gemini-5h'
        [pscustomobject]@{
            Item = $item
            Plan = $plan.Trim()
            PlanRank = Get-UnifiedPlanSortRank $plan
            PlanKey = $plan.Trim().ToLowerInvariant()
            WeeklySort = if ($null -ne $w) { -$w } else { 1.0 }
            FiveHourSort = if ($null -ne $h) { -$h } else { 1.0 }
            Name = [string](& $GetName $item)
        }
    }
    return @($decorated | Sort-Object PlanRank, PlanKey, WeeklySort, FiveHourSort, Name)
}

function Quote-UnifiedArgument([string]$Value) {
    $escaped = $Value -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}
function Invoke-UnifiedCommand([string[]]$Arguments) {
    if (-not $script:UnifiedNode -or -not (Test-Path -LiteralPath $script:CliBridge)) { throw (T 'err.engineMissing') }
    $output = & $script:UnifiedNode --no-warnings $script:CliBridge @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) { throw (($output | ForEach-Object { [string]$_ }) -join $script:UnifiedNL) }
    return (($output -join $script:UnifiedNL) | ConvertFrom-Json)
}
function Refresh-UnifiedSnapshot {
    try { $script:UnifiedSnapshot = Invoke-UnifiedCommand @('snapshot'); $script:UnifiedCliError = '' }
    catch { $script:UnifiedCliError = $_.Exception.Message }
}
function Format-UnifiedQuota($Account) {
    if (-not $Account.quota) { return (T 'quota.notChecked') }
    $weekly = @($Account.quota.buckets | Where-Object id -eq 'gemini-weekly' | Select-Object -First 1)
    $hours = @($Account.quota.buckets | Where-Object id -eq 'gemini-5h' | Select-Object -First 1)
    $weekText = if ($weekly.Count -and $null -ne $weekly[0].remainingPercent) { "$($weekly[0].remainingPercent)%" } else { '?' }
    $hourText = if ($hours.Count -and $null -ne $hours[0].remainingPercent) { "$($hours[0].remainingPercent)%" } else { '?' }
    $cWeekly = @($Account.quota.buckets | Where-Object id -eq '3p-weekly' | Select-Object -First 1)
    $cHours = @($Account.quota.buckets | Where-Object id -eq '3p-5h' | Select-Object -First 1)
    $claudePart = ''
    if ($cWeekly.Count -or $cHours.Count) {
        $cw = if ($cWeekly.Count -and $null -ne $cWeekly[0].remainingPercent) { "$($cWeekly[0].remainingPercent)%" } else { '?' }
        $ch = if ($cHours.Count -and $null -ne $cHours[0].remainingPercent) { "$($cHours[0].remainingPercent)%" } else { '?' }
        $claudePart = " · C $cw/$ch"
    }
    $time = try { ([datetime]::Parse($Account.quota.checkedAt)).ToLocalTime().ToString('MM/dd HH:mm') } catch { '?' }
    return (T 'quota.full' $weekText $hourText $claudePart $time)
}
function Format-UnifiedResetRemaining($ResetAt, [switch]$IncludeTime) {
    if (-not $ResetAt) { return '' }
    $reset = [datetimeoffset]::MinValue
    if (-not [datetimeoffset]::TryParse([string]$ResetAt, [ref]$reset)) { return '' }
    $remaining = $reset - [datetimeoffset]::Now
    $text = if ($remaining.TotalSeconds -le 0) {
        T 'reset.passed'
    } elseif ($remaining.TotalSeconds -lt 60) {
        T 'reset.lt1m'
    } elseif ($remaining.TotalHours -lt 1) {
        T 'reset.min' $remaining.Minutes
    } else {
        T 'reset.hourMin' ([Math]::Floor($remaining.TotalHours)) $remaining.Minutes
    }
    if ($IncludeTime) { $text += (T 'reset.at' $reset.ToLocalTime().ToString('MM/dd HH:mm')) }
    return $text
}
function Format-UnifiedUsageBucket($Bucket) {
    $percent = if ($Bucket -and $null -ne $Bucket.remainingPercent) { "$($Bucket.remainingPercent)%" } else { '?' }
    $remaining = Format-UnifiedResetRemaining $Bucket.resetAt
    if ($remaining) { return "$percent ($remaining)" }
    return $percent
}
function Format-UnifiedUsageMenuLine($Account) {
    $name = Format-UnifiedAccountLabel $Account
    $tag = if ($Account.ideActive) { ' [Antigravity]' } else { '' }
    if (-not $Account.cliAccountId) { return "$name$tag — $(T 'cli.notRegistered')" }
    if (-not $Account.quota) {
        if ($Account.quotaCheckError) { return "$name$tag — $(T 'usage.checkError')" }
        return "$name$tag — $(T 'quota.notChecked')"
    }
    $gW = $Account.quota.buckets | Where-Object id -eq 'gemini-weekly' | Select-Object -First 1
    $gH = $Account.quota.buckets | Where-Object id -eq 'gemini-5h' | Select-Object -First 1
    $cW = $Account.quota.buckets | Where-Object id -eq '3p-weekly' | Select-Object -First 1
    $cH = $Account.quota.buckets | Where-Object id -eq '3p-5h' | Select-Object -First 1
    $gwTxt = Format-UnifiedUsageBucket $gW
    $ghTxt = Format-UnifiedUsageBucket $gH
    $summary = "G $gwTxt / 5h $ghTxt"
    if ($cW -or $cH) {
        $cwTxt = Format-UnifiedUsageBucket $cW
        $chTxt = Format-UnifiedUsageBucket $cH
        $summary += " · C $cwTxt / 5h $chTxt"
    }
    return "$name$tag — $summary"
}
function Get-UnifiedCliState($Account) {
    if (-not $Account.cliAccountId) { return (T 'cli.notRegistered') }
    if ($Account.providerUnsupported) { return (T 'cli.state.providerCheck') }
    if (-not $Account.cliReady) { return (T 'cli.state.loginNeeded') }
    if (-not $Account.cliEnabled) { return (T 'cli.state.excluded') }
    if ($Account.cliInUse) { return (T 'cli.state.inUse') }
    if ($Account.cooldownUntil) { return (T 'cli.state.cooldown' ([datetime]::Parse($Account.cooldownUntil)).ToLocalTime().ToString('MM/dd HH:mm')) }
    return (T 'cli.state.saved')
}
function Set-UnifiedCliDefault([string]$Id) {
    Invoke-UnifiedCommand @('select', $Id) | Out-Null
    Refresh-UnifiedSnapshot
    Update-Tooltip
}
function Format-UnifiedLastUse($Account) {
    if (-not $Account.lastUsedAt) { return (T 'lastUse.none') }
    try { return Format-TimeAgo ([datetime]::Parse($Account.lastUsedAt).ToLocalTime()) }
    catch { return (T 'time.unknown') }
}
function Update-UnifiedCliMenu {
    if (-not $script:CliSwitchMenu) { return }
    $script:CliSwitchMenu.MenuItems.Clear()
    if ($script:UnifiedCliError) {
        $errorItem = New-NativeItem (T 'menu.cliCheck') $null
        $errorItem.Enabled = $false
        $script:CliSwitchMenu.MenuItems.Add($errorItem) | Out-Null
        return
    }
    $cliAccounts = @($script:UnifiedSnapshot.accounts | Where-Object cliAccountId)
    $ordered = Sort-UnifiedByPlanAndQuota $cliAccounts { param($a) Get-UnifiedPlanLabel $a } { param($a) $a.quota } { param($a) if ($a.label) { $a.label } else { $a.email } }
    $prevGroupKey = $null
    foreach ($entry in $ordered) {
        if ($null -ne $prevGroupKey -and $entry.PlanKey -ne $prevGroupKey) {
            $script:CliSwitchMenu.MenuItems.Add('-') | Out-Null
        }
        $prevGroupKey = $entry.PlanKey
        $account = $entry.Item
        $suffix = Format-UnifiedShortQuota $account.quota
        if ($account.cliSelected) { $suffix += ' · ' + (T 'cli.defaultAccount') }
        if ($account.ideActive) { $suffix += ' · ' + (T 'cli.agInUse') }
        if ($account.cliInUse) { $suffix += ' · ' + (T 'cli.state.inUse') }
        elseif (-not $account.cliReady -or -not $account.cliEnabled -or $account.cooldownUntil -or $account.providerUnsupported) { $suffix += ' · ' + (Get-UnifiedCliState $account) }
        $id = [string]$account.cliAccountId
        $displayName = Format-UnifiedAccountLabel $account
        $item = New-NativeItem ("$displayName ($suffix)") { try { Set-UnifiedCliDefault $id } catch { Show-UnifiedError $_ } }.GetNewClosure()
        $item.Checked = [bool]$account.cliSelected
        $item.Tag = $id
        $item.Enabled = [bool]$account.cliReady -and -not [bool]$account.cliSelected
        $script:CliSwitchMenu.MenuItems.Add($item) | Out-Null
    }
    if ($script:CliSwitchMenu.MenuItems.Count -eq 0) {
        $empty = New-NativeItem (T 'menu.noCliAccounts') $null; $empty.Enabled = $false
        $script:CliSwitchMenu.MenuItems.Add($empty) | Out-Null
    }
    if ($script:CliRotationItem) {
        $cliThreshold = if ($script:UnifiedSnapshot -and $script:UnifiedSnapshot.rotation -and $null -ne $script:UnifiedSnapshot.rotation.minRemainingPercent) { [double]$script:UnifiedSnapshot.rotation.minRemainingPercent } else { 5 }
        $script:CliRotationItem.Text = if ($cliThreshold -gt 0) { T 'menu.cliRotationPct' $cliThreshold } else { T 'menu.cliRotationEmpty' }
        $script:CliRotationItem.Checked = [bool]$script:UnifiedSnapshot.rotation.enabled
    }
}
function Update-UnifiedUsageMenu {
    if (-not $script:UsageMenu) { return }
    $script:UsageMenu.MenuItems.Clear()
    if ($script:UnifiedCliError) {
        $errorItem = New-NativeItem (T 'menu.cliCheck') $null; $errorItem.Enabled = $false
        $script:UsageMenu.MenuItems.Add($errorItem) | Out-Null
        return
    }
    $headerText = if ($script:QuotaAutoPending) {
        T 'usage.refreshing'
    } elseif ($script:QuotaAutoLastUpdated) {
        $modeText = if ($script:QuotaAutoRefreshEnabled) { T 'usage.auto5m' } else { T 'usage.autoOff' }
        T 'usage.lastFull' $script:QuotaAutoLastUpdated.ToString('HH:mm:ss') $modeText
    } else {
        $latestChecked = @($script:UnifiedSnapshot.accounts | Where-Object { $_.quota -and $_.quota.checkedAt } | ForEach-Object { try { ([datetime]::Parse($_.quota.checkedAt)).ToLocalTime() } catch { $null } } | Where-Object { $_ -ne $null } | Sort-Object -Descending | Select-Object -First 1)
        $modeText = if ($script:QuotaAutoRefreshEnabled) { T 'usage.auto5m' } else { T 'usage.autoOff' }
        if ($latestChecked.Count) { T 'usage.recent' $latestChecked[0].ToString('MM/dd HH:mm') $modeText } else { T 'usage.waiting' $modeText }
    }
    $header = New-NativeItem $headerText $null; $header.Enabled = $false
    $script:UsageMenu.MenuItems.Add($header) | Out-Null
    if ($script:QuotaAutoLastError) {
        $errBrief = if ($script:QuotaAutoLastError.Length -gt 60) { $script:QuotaAutoLastError.Substring(0, 57) + '...' } else { $script:QuotaAutoLastError }
        $errItem = New-NativeItem (T 'usage.lastError' $errBrief) $null; $errItem.Enabled = $false
        $script:UsageMenu.MenuItems.Add($errItem) | Out-Null
    }
    $script:UsageMenu.MenuItems.Add('-') | Out-Null
    $accounts = @($script:UnifiedSnapshot.accounts)
    if ($accounts.Count -eq 0) {
        $empty = New-NativeItem (T 'menu.noAccounts') $null; $empty.Enabled = $false
        $script:UsageMenu.MenuItems.Add($empty) | Out-Null
    } else {
        $ordered = Sort-UnifiedByPlanAndQuota $accounts { param($a) Get-UnifiedPlanLabel $a } { param($a) $a.quota } { param($a) if ($a.label) { $a.label } else { $a.email } }
        $prevGroupKey = $null
        foreach ($entry in $ordered) {
            if ($null -ne $prevGroupKey -and $entry.PlanKey -ne $prevGroupKey) {
                $script:UsageMenu.MenuItems.Add('-') | Out-Null
            }
            $prevGroupKey = $entry.PlanKey
            $account = $entry.Item
            $line = Format-UnifiedUsageMenuLine $account
            if ($account.cliAccountId) {
                $id = [string]$account.cliAccountId
                $item = New-NativeItem $line { try { Show-UnifiedQuota $id } catch { Show-UnifiedError $_ } }.GetNewClosure()
                $item.Checked = [bool]$account.ideActive
                $script:UsageMenu.MenuItems.Add($item) | Out-Null
            } else {
                $item = New-NativeItem $line $null; $item.Enabled = $false
                $script:UsageMenu.MenuItems.Add($item) | Out-Null
            }
        }
    }
    $script:UsageMenu.MenuItems.Add('-') | Out-Null
    $refreshNow = New-NativeItem (T 'usage.refreshNow') { try { Start-UnifiedQuotaRefresh -Manual } catch { Show-UnifiedError $_ } }
    $refreshNow.Enabled = ($null -eq $script:QuotaAutoPending)
    $script:UsageMenu.MenuItems.Add($refreshNow) | Out-Null
    $autoItem = New-NativeItem (T 'usage.autoToggle') {
        $script:QuotaAutoRefreshEnabled = -not [bool]$script:QuotaAutoRefreshEnabled
        if ($script:QuotaAutoRefreshEnabled) { Start-UnifiedQuotaAutoRefreshTimer } else { Stop-UnifiedQuotaAutoRefreshTimer -KeepPending }
        Update-UnifiedUsageMenu
    }
    $autoItem.Checked = [bool]$script:QuotaAutoRefreshEnabled
    $script:UsageMenu.MenuItems.Add($autoItem) | Out-Null
}
function Test-IdeProcessRunning {
    $sessionId = (Get-Process -Id $PID).SessionId
    return [bool](Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Where-Object SessionId -eq $sessionId)
}
function Invoke-IdeAutoSwitchResult($Target) {
    if (-not $Target -or -not $script:UnifiedSnapshot.ideAutoSwitchEnabled -or
        (Get-ActiveProfile) -ne $Target.from -or -not (Test-IdeProcessRunning)) { return }
    $script:IdeAutoSwitchLastAttempt = Get-Date
    Show-Notification (T 'autoSwitch.title') (T 'autoSwitch.msg' $Target.label)
    try {
        Switch-Profile $Target.to -Graceful
        Build-NativeMenu
        Update-Tooltip
    } catch {
        if (-not (Test-IdeProcessRunning) -and $ExePath) {
            Start-Process 'explorer.exe' -ArgumentList ('"' + $ExePath + '"') -ErrorAction SilentlyContinue
        }
        Show-Notification (T 'autoSwitch.failed') $_.Exception.Message
    }
}
function Start-IdeAutoSwitchTimer {
    Stop-IdeAutoSwitchTimer
    if (-not $script:UnifiedSnapshot.ideAutoSwitchEnabled) { return }
    $timer = New-Object Windows.Forms.Timer
    $timer.Interval = 60000
    $timer.Add_Tick({ try { Start-UnifiedQuotaRefresh -IdeOnly } catch {} })
    $script:IdeAutoSwitchTimer = $timer
    $timer.Start()
}
function Stop-IdeAutoSwitchTimer {
    if ($script:IdeAutoSwitchTimer) {
        $script:IdeAutoSwitchTimer.Stop()
        $script:IdeAutoSwitchTimer.Dispose()
        $script:IdeAutoSwitchTimer = $null
    }
}
function Update-IdeAutoSwitchMenu {
    if ($script:IdeAutoSwitchItem) {
        $enabled = [bool]$script:UnifiedSnapshot.ideAutoSwitchEnabled
        $script:IdeAutoSwitchItem.Checked = $enabled
        $state = if ($enabled) { T 'common.on' } else { T 'common.off' }
        $script:IdeAutoSwitchItem.Text = T 'menu.ideAutoSwitchState' $state
    }
}
function Start-UnifiedQuotaRefresh([switch]$Manual, [switch]$IdeOnly) {
    if ($script:QuotaAutoPending) {
        if ($Manual) { Show-Notification (T 'app.name') (T 'usage.alreadyRefreshing') }
        return
    }
    if (-not $script:UnifiedNode -or -not (Test-Path -LiteralPath $script:CliBridge)) {
        if ($Manual) { throw (T 'err.nodeOrBridge') }
        return
    }
    $bridgeArguments = @($script:CliBridge, 'quota-all')
    if ($IdeOnly) {
        if (-not $script:UnifiedSnapshot.ideAutoSwitchEnabled -or
            ((Get-Date) - $script:IdeAutoSwitchLastAttempt).TotalSeconds -lt 180 -or
            -not (Test-IdeProcessRunning)) { return }
        $activeProfile = Get-ActiveProfile
        if (-not $activeProfile) { return }
        $bridgeArguments = @($script:CliBridge, 'ide-auto-switch-check', $activeProfile)
    }
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $script:UnifiedNode
    $start.Arguments = ($bridgeArguments | ForEach-Object { Quote-UnifiedArgument ([string]$_) }) -join ' '
    $start.WorkingDirectory = $AppDir
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = New-Object Text.UTF8Encoding($false)
    $start.StandardErrorEncoding = New-Object Text.UTF8Encoding($false)
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $start
    if (-not $process.Start()) {
        if ($Manual) { throw (T 'err.quotaStart') }
        return
    }
    $pollTimer = New-Object Windows.Forms.Timer
    $pollTimer.Interval = 300
    $script:QuotaAutoPending = [pscustomobject]@{
        Process = $process
        Out = $process.StandardOutput.ReadToEndAsync()
        Error = $process.StandardError.ReadToEndAsync()
        Timer = $pollTimer
        Started = (Get-Date)
        Manual = [bool]$Manual
        IdeOnly = [bool]$IdeOnly
    }
    if ($Manual) { Show-Notification (T 'app.name') (T 'usage.refreshingAll') }
    $pollTimer.Add_Tick({
        $pending = $script:QuotaAutoPending
        if (-not $pending) { return }
        if (-not $pending.Process.HasExited) {
            if (((Get-Date) - $pending.Started).TotalSeconds -lt 150) { return }
            try { $pending.Process.Kill() } catch {}
        }
        if (-not $pending.Out.IsCompleted -or -not $pending.Error.IsCompleted) { return }
        $pending.Timer.Stop(); $pending.Timer.Dispose(); $script:QuotaAutoPending = $null
        try {
            if ($pending.Process.ExitCode -ne 0) { throw ([string]$pending.Error.Result) }
            $data = $pending.Out.Result | ConvertFrom-Json
            if ($pending.IdeOnly) {
                Refresh-UnifiedSnapshot
                Invoke-IdeAutoSwitchResult $data.target
                return
            }
            $script:QuotaAutoLastUpdated = Get-Date
            $script:QuotaAutoLastError = ''
            Refresh-UnifiedSnapshot; Update-Tooltip; Update-UnifiedCliMenu; Update-UnifiedUsageMenu
            if ($script:UnifiedGrid -and -not $script:UnifiedGrid.IsDisposed) { Update-UnifiedAccountTable }
            if ($pending.Manual) {
                Show-Notification (T 'app.name') (T 'usage.refreshDone' $data.succeeded $data.total)
            }
        } catch {
            $script:QuotaAutoLastError = [string]$_.Exception.Message
            if ($pending.Manual) { Show-UnifiedError $_ }
        } finally { $pending.Process.Dispose() }
    })
    $pollTimer.Start()
}
function Start-UnifiedQuotaAutoRefreshTimer {
    Stop-UnifiedQuotaAutoRefreshTimer -KeepPending
    if (-not $script:QuotaAutoRefreshEnabled) { return }
    $timer = New-Object Windows.Forms.Timer
    $timer.Interval = 5000
    $timer.Add_Tick({
        if ($script:QuotaAutoTimer -and $script:QuotaAutoTimer.Interval -ne $script:QuotaAutoRefreshIntervalMs) {
            $script:QuotaAutoTimer.Interval = $script:QuotaAutoRefreshIntervalMs
        }
        if ($script:QuotaAutoRefreshEnabled) {
            try { Start-UnifiedQuotaRefresh } catch {}
        }
    })
    $script:QuotaAutoTimer = $timer
    $timer.Start()
}
function Stop-UnifiedQuotaAutoRefreshTimer([switch]$KeepPending) {
    if ($script:QuotaAutoTimer) {
        try { $script:QuotaAutoTimer.Stop(); $script:QuotaAutoTimer.Dispose() } catch {}
        $script:QuotaAutoTimer = $null
    }
    if (-not $KeepPending -and $script:QuotaAutoPending) {
        try { $script:QuotaAutoPending.Timer.Stop(); $script:QuotaAutoPending.Timer.Dispose() } catch {}
        try { if (-not $script:QuotaAutoPending.Process.HasExited) { $script:QuotaAutoPending.Process.Kill() }; $script:QuotaAutoPending.Process.Dispose() } catch {}
        $script:QuotaAutoPending = $null
    }
}
function Show-UnifiedError($Record) {
    [Windows.Forms.MessageBox]::Show([string]$Record.Exception.Message, (T 'app.name'), 'OK', 'Error') | Out-Null
}
function Start-UnifiedOperation([string[]]$Arguments, [string]$Title, [scriptblock]$OnDone) {
    if ($script:CliPending) { Show-Notification (T 'app.name') (T 'op.busy'); return }
    if (-not $script:UnifiedNode) { throw (T 'err.nodeMissing') }
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $script:UnifiedNode
    $start.Arguments = (@($script:CliBridge) + $Arguments | ForEach-Object { Quote-UnifiedArgument ([string]$_) }) -join ' '
    $start.WorkingDirectory = $AppDir
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = New-Object Text.UTF8Encoding($false)
    $start.StandardErrorEncoding = New-Object Text.UTF8Encoding($false)
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $start
    if (-not $process.Start()) { throw (T 'err.opStart') }
    $timer = New-Object Windows.Forms.Timer
    $timer.Interval = 150
    $script:CliPending = [pscustomobject]@{ Process=$process; Out=$process.StandardOutput.ReadToEndAsync(); Error=$process.StandardError.ReadToEndAsync(); Timer=$timer; Started=(Get-Date); Title=$Title; Done=$OnDone }
    Show-Notification (T 'app.name') $Title
    $timer.Add_Tick({
        $pending = $script:CliPending
        if (-not $pending) { return }
        if (-not $pending.Process.HasExited) {
            if (((Get-Date) - $pending.Started).TotalSeconds -lt 90) { return }
            try { $pending.Process.Kill() } catch {}
        }
        if (-not $pending.Out.IsCompleted -or -not $pending.Error.IsCompleted) { return }
        $pending.Timer.Stop(); $pending.Timer.Dispose(); $script:CliPending = $null
        try {
            if ($pending.Process.ExitCode -ne 0) { throw ([string]$pending.Error.Result) }
            $data = $pending.Out.Result | ConvertFrom-Json
            Reset-AliasCache
            if (Get-Command Reset-SubscriptionCache -ErrorAction SilentlyContinue) { Reset-SubscriptionCache }
            Refresh-UnifiedSnapshot; Update-Tooltip; Update-UnifiedCliMenu; Update-UnifiedUsageMenu
            if ($pending.Done) { & $pending.Done $data }
            if ($script:UnifiedGrid -and -not $script:UnifiedGrid.IsDisposed) { Update-UnifiedAccountTable }
        } catch { Show-UnifiedError $_ }
        finally { $pending.Process.Dispose() }
    })
    $timer.Start()
}
function Show-UnifiedQuota([string]$Id) {
    if (-not $Id) { $Id = $script:UnifiedSnapshot.cliActiveAccountId }
    if (-not $Id -and $script:UnifiedSnapshot) {
        $fallback = @($script:UnifiedSnapshot.accounts | Where-Object { $_.ideActive -and $_.cliAccountId -and $_.cliReady } | Select-Object -First 1)
        if (-not $fallback.Count) { $fallback = @($script:UnifiedSnapshot.accounts | Where-Object { $_.cliAccountId -and $_.cliReady } | Select-Object -First 1) }
        if ($fallback.Count) { $Id = [string]$fallback[0].cliAccountId }
    }
    if (-not $Id) { throw (T 'err.noCliToQuery') }
    Start-UnifiedOperation @('quota', $Id) (T 'quota.querying') {
        param($result)
        $account = $script:UnifiedSnapshot.accounts | Where-Object cliAccountId -eq $result.accountId | Select-Object -First 1
        $titleLine = Format-UnifiedAccountLabel $account
        $lines = @($titleLine, (Format-UnifiedQuota $account))
        if ($result.error) { $lines += (T 'quota.refreshFailed' $result.error) }
        elseif ($result.refresh -ne 'live') { $lines += (T 'quota.cached') }
        else { $lines += (T 'quota.live') }
        foreach ($bucket in @($account.quota.buckets)) {
            $pct = if ($null -ne $bucket.remainingPercent) { "$($bucket.remainingPercent)%" } else { '?' }
            $remaining = Format-UnifiedResetRemaining $bucket.resetAt -IncludeTime
            $resetTxt = if ($remaining) { " · $remaining" } else { '' }
            $groupName = if ($bucket.group) { "$($bucket.group) - $($bucket.window)" } else { "$($bucket.id)" }
            $lines += "• ${groupName}: $pct$resetTxt"
        }
        [Windows.Forms.MessageBox]::Show(($lines -join $script:UnifiedNL), (T 'quota.title'), 'OK', 'Information') | Out-Null
    }
}
function Start-UnifiedLogin([switch]$NewAccount) {
    $arguments = @('-NoProfile','-NoExit','-ExecutionPolicy','Bypass','-File',(Join-Path $script:CliEngineDir 'scripts\login.ps1'))
    if ($NewAccount) { $arguments += '-NewAccount' }
    else {
        Refresh-UnifiedSnapshot
        if (-not $script:UnifiedSnapshot.cliActiveAccountId) { throw (T 'err.selectCliFirst') }
        $arguments += @('-AccountId', $script:UnifiedSnapshot.cliActiveAccountId)
    }
    $line = ($arguments | ForEach-Object { Quote-UnifiedArgument ([string]$_) }) -join ' '
    Start-Process -FilePath (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList $line -WorkingDirectory $AppDir -WindowStyle Normal | Out-Null
}
function Update-UnifiedAccountTable {
    if (-not $script:UnifiedGrid -or $script:UnifiedGrid.IsDisposed) { return }
    $selectedKey = if ($script:UnifiedGrid.CurrentRow) { $script:UnifiedGrid.CurrentRow.Tag.key } else { '' }
    $script:UnifiedGrid.Rows.Clear()
    foreach ($account in @($script:UnifiedSnapshot.accounts)) {
        $plan = Get-UnifiedPlanLabel $account
        $values = [object[]]@($account.label, $(if ($plan) { $plan } else { '-' }), $account.email,
            $(if ($account.ideActive) { T 'table.inUse' } elseif ($account.ideProfileName) { T 'table.registered' } else { T 'table.noProfile' }),
            $(if ($account.cliSelected) { T 'cli.defaultAccount' } elseif ($account.cliAccountId) { T 'table.registered' } else { T 'table.notRegistered' }),
            (Format-UnifiedLastUse $account), (Get-UnifiedCliState $account), (Format-UnifiedQuota $account))
        $index = $script:UnifiedGrid.Rows.Add($values)
        $script:UnifiedGrid.Rows[$index].Tag = $account
        if ($account.key -eq $selectedKey) { $script:UnifiedGrid.CurrentCell = $script:UnifiedGrid.Rows[$index].Cells[0] }
    }
}
function Get-UnifiedSelectedAccount {
    if (-not $script:UnifiedGrid.CurrentRow) { throw (T 'err.selectAccount') }
    return $script:UnifiedGrid.CurrentRow.Tag
}
function Remove-UnifiedAccount($Account) {
    if (-not $Account) { throw (T 'err.selectDelete') }

    $label = if ($Account.label) { $Account.label } else { $Account.email }
    $ideName = $Account.ideProfileName
    $cliId = $Account.cliAccountId

    if ($Account.ideActive) {
        throw (T 'err.deleteActive' $label)
    }

    $msg = (T 'delete.confirm' $label) + "`n`n"
    if ($ideName -and $cliId) {
        $msg += (T 'delete.ideProfile' $ideName) + "`n" + (T 'delete.cli')
    } elseif ($ideName) {
        $msg += (T 'delete.ideProfile' $ideName)
    } elseif ($cliId) {
        $msg += (T 'delete.cli')
    }
    $msg += "`n`n" + (T 'delete.irreversible')

    $confirm = [System.Windows.Forms.MessageBox]::Show($msg, (T 'delete.confirmTitle'),[System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Warning)
    if ($confirm -ne [System.Windows.Forms.DialogResult]::Yes) { return }

    # 1. Delete IDE profile folder
    if ($ideName) {
        $pDir = Join-Path $ProfilesPath $ideName
        if (Test-Path -LiteralPath $pDir) {
            Remove-Item -LiteralPath $pDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        $aliases = Read-Aliases
        if ($aliases -and $aliases.ContainsKey($ideName)) {
            $aliases.Remove($ideName)
            Write-Aliases $aliases
            Reset-AliasCache
        }
        if (Get-Command Read-Subscriptions -ErrorAction SilentlyContinue) {
            $subs = Read-Subscriptions
            if ($subs -and $subs.ContainsKey($ideName)) {
                $subs.Remove($ideName)
                Write-Subscriptions $subs
                Reset-SubscriptionCache
            }
        }
    }

    # 2. Delete CLI account
    if ($cliId) {
        try {
            Invoke-UnifiedCommand @('archive-cli', $cliId) | Out-Null
        } catch {}
    }

    # 3. Resync catalog
    try { Invoke-UnifiedCommand @('sync') | Out-Null } catch {}
    Refresh-UnifiedSnapshot
    Build-NativeMenu
    Show-Notification (T 'delete.doneTitle') (T 'delete.doneMsg' $label)
}
function New-UnifiedAccountForm {
    Refresh-UnifiedSnapshot
    if ($script:UnifiedCliError) { throw $script:UnifiedCliError }
    $form = New-Object Windows.Forms.Form
    $form.Text = T 'accounts.title'
    $form.Size = New-Object Drawing.Size(1240, 500)
    $form.MinimumSize = New-Object Drawing.Size(1060, 380)
    $form.StartPosition = 'CenterScreen'
    $bar = New-Object Windows.Forms.FlowLayoutPanel
    $bar.Dock = 'Top'; $bar.AutoSize = $true; $bar.WrapContents = $true; $bar.Padding = New-Object Windows.Forms.Padding(6)
    $grid = New-Object Windows.Forms.DataGridView
    $grid.Dock = 'Fill'; $grid.ReadOnly = $true; $grid.AllowUserToAddRows = $false; $grid.AllowUserToDeleteRows = $false
    $grid.MultiSelect = $false; $grid.SelectionMode = 'FullRowSelect'; $grid.RowHeadersVisible = $false; $grid.AutoSizeColumnsMode = 'Fill'
    foreach ($column in @(@('label',(T 'col.name')),@('plan',(T 'col.plan')),@('email',(T 'col.email')),@('ide','Antigravity'),@('cli','CLI'),@('used',(T 'col.used')),@('state',(T 'col.state')),@('quota',(T 'col.quota')))) { $grid.Columns.Add($column[0],$column[1]) | Out-Null }
    $grid.Columns['plan'].FillWeight = 55
    $grid.Columns['quota'].FillWeight = 210
    $note = New-Object Windows.Forms.Label
    $note.Dock = 'Bottom'; $note.Height = 34; $note.Padding = New-Object Windows.Forms.Padding(8)
    $note.Text = T 'accounts.note'
    # Third value $true = destructive action (red text)
    $actions = @(
        @((T 'btn.useAg'), { $a=Get-UnifiedSelectedAccount; if (-not $a.ideProfileName) { throw (T 'err.noAgProfile') }; Switch-Account $a.ideProfileName }, $false),
        @((T 'btn.cliDefault'), { $a=Get-UnifiedSelectedAccount; if (-not $a.cliReady) { throw (T 'err.cliLoginFirst') }; Set-UnifiedCliDefault $a.cliAccountId }, $false),
        @((T 'btn.quota'), { $a=Get-UnifiedSelectedAccount; if (-not $a.cliAccountId) { throw (T 'err.quotaCliOnly') }; Show-UnifiedQuota $a.cliAccountId }, $false),
        @((T 'btn.rename'), {
            $a=Get-UnifiedSelectedAccount
            $name=Show-UnifiedNamePrompt $a.label
            if ($name) { Invoke-UnifiedCommand @('rename',$a.key,$name) | Out-Null; Reset-AliasCache }
        }, $false),
        @((T 'btn.subscription'), {
            $a=Get-UnifiedSelectedAccount
            $plan=Show-UnifiedSubscriptionPrompt (Get-UnifiedPlanLabel $a) $a.label
            if ($null -ne $plan) { Invoke-UnifiedCommand @('set-subscription',$a.key,$plan) | Out-Null; if (Get-Command Reset-SubscriptionCache -ErrorAction SilentlyContinue) { Reset-SubscriptionCache } }
        }, $false),
        @((T 'btn.cliToggle'), { $a=Get-UnifiedSelectedAccount; if (-not $a.cliAccountId) { throw (T 'err.selectCliAccount') }; Invoke-UnifiedCommand @('enabled',$a.cliAccountId,(-not [bool]$a.cliEnabled).ToString().ToLowerInvariant()) | Out-Null }, $false),
        @((T 'btn.clearCooldown'), { $a=Get-UnifiedSelectedAccount; if (-not $a.cliAccountId) { throw (T 'err.selectCliAccount') }; Invoke-UnifiedCommand @('cooldown-clear',$a.cliAccountId) | Out-Null }, $false),
        @((T 'btn.archiveCli'), { $a=Get-UnifiedSelectedAccount; if (-not $a.cliAccountId) { throw (T 'err.selectCliAccount') }; Invoke-UnifiedCommand @('archive-cli',$a.cliAccountId) | Out-Null }, $false),
        @((T 'btn.delete'), { $a=Get-UnifiedSelectedAccount; Remove-UnifiedAccount $a }, $true),
        @((T 'btn.addIncognito'), { Show-IncognitoAddAccountDialog }, $false),
        @((T 'btn.refresh'), { }, $false)
    )
    foreach ($action in $actions) {
        $button = New-Object Windows.Forms.Button; $button.Text = $action[0]; $button.AutoSize = $true
        if ($action[2]) {
            $button.ForeColor = [System.Drawing.Color]::Firebrick
        }
        $handler = $action[1]
        $button.Add_Click({
            try { & $handler; Refresh-UnifiedSnapshot; Update-UnifiedAccountTable; Update-UnifiedCliMenu; Update-UnifiedUsageMenu; Update-Tooltip }
            catch { Show-UnifiedError $_ }
        }.GetNewClosure())
        $bar.Controls.Add($button)
    }
    $form.Controls.Add($grid); $form.Controls.Add($bar); $form.Controls.Add($note)
    $script:UnifiedAccountsForm = $form; $script:UnifiedGrid = $grid
    Update-UnifiedAccountTable
    return $form
}
function Show-UnifiedAccounts {
    if ($script:UnifiedAccountsForm -and -not $script:UnifiedAccountsForm.IsDisposed) { $script:UnifiedAccountsForm.Activate(); return }
    $form=New-UnifiedAccountForm
    try { $form.ShowDialog() | Out-Null }
    finally { $script:UnifiedAccountsForm=$null; $script:UnifiedGrid=$null; $form.Dispose() }
}
function Show-UnifiedNamePrompt([string]$Initial) {
    $form=New-Object Windows.Forms.Form; $form.Text=(T 'rename.title'); $form.Size=New-Object Drawing.Size(430,145); $form.StartPosition='CenterParent'
    $nameText=New-Object Windows.Forms.TextBox; $nameText.Location=New-Object Drawing.Point(14,14); $nameText.Width=385; $nameText.Text=$Initial; $nameText.MaxLength=120
    $ok=New-Object Windows.Forms.Button; $ok.Text=(T 'common.save'); $ok.Location=New-Object Drawing.Point(315,48); $ok.DialogResult='OK'
    $form.Controls.Add($nameText); $form.Controls.Add($ok); $form.AcceptButton=$ok
    try { if ($form.ShowDialog() -eq 'OK') { return $nameText.Text.Trim() } } finally { $form.Dispose() }
}
function Show-UnifiedSubscriptionPrompt([string]$Initial, [string]$AccountLabel) {
    $form=New-Object Windows.Forms.Form; $form.Text=(T 'sub.title'); $form.Size=New-Object Drawing.Size(430,175); $form.StartPosition='CenterParent'; $form.FormBorderStyle='FixedDialog'; $form.MaximizeBox=$false; $form.MinimizeBox=$false
    $lbl=New-Object Windows.Forms.Label; $lbl.Location=New-Object Drawing.Point(14,12); $lbl.Size=New-Object Drawing.Size(385,34)
    $lbl.Text=(T 'sub.label' $AccountLabel)
    $combo=New-Object Windows.Forms.ComboBox; $combo.Location=New-Object Drawing.Point(14,54); $combo.Width=385; $combo.DropDownStyle='DropDown'; $combo.MaxLength=60
    foreach ($preset in @('Pro','Jio','Ultra','Free')) { $combo.Items.Add($preset) | Out-Null }
    $combo.Text=$Initial
    $ok=New-Object Windows.Forms.Button; $ok.Text=(T 'common.save'); $ok.Location=New-Object Drawing.Point(235,94); $ok.DialogResult='OK'
    $cancel=New-Object Windows.Forms.Button; $cancel.Text=(T 'common.cancel'); $cancel.Location=New-Object Drawing.Point(320,94); $cancel.DialogResult='Cancel'
    $form.Controls.AddRange(@($lbl,$combo,$ok,$cancel)); $form.AcceptButton=$ok; $form.CancelButton=$cancel
    try { if ($form.ShowDialog() -eq 'OK') { return $combo.Text.Trim() } else { return $null } } finally { $form.Dispose() }
}
function Show-UnifiedJobs {
    Refresh-UnifiedSnapshot
    if ($script:UnifiedCliError) { throw $script:UnifiedCliError }
    $form=New-Object Windows.Forms.Form; $form.Text=(T 'jobs.title'); $form.Size=New-Object Drawing.Size(1100,620); $form.StartPosition='CenterScreen'
    $grid=New-Object Windows.Forms.DataGridView; $grid.Dock='Top'; $grid.Height=300; $grid.ReadOnly=$true; $grid.AllowUserToAddRows=$false; $grid.RowHeadersVisible=$false; $grid.MultiSelect=$false; $grid.SelectionMode='FullRowSelect'; $grid.AutoSizeColumnsMode='Fill'
    foreach ($column in @(@('state',(T 'jobs.col.state')),@('title',(T 'jobs.col.title')),@('owner',(T 'jobs.col.owner')),@('account',(T 'jobs.col.account')),@('switches',(T 'jobs.col.switches')))) { $grid.Columns.Add($column[0],$column[1]) | Out-Null }
    $details=New-Object Windows.Forms.TextBox; $details.Dock='Fill'; $details.Multiline=$true; $details.ReadOnly=$true; $details.ScrollBars='Both'; $details.Text=(T 'jobs.hint')
    foreach ($job in @($script:UnifiedSnapshot.jobs)) {
        $account=$script:UnifiedSnapshot.accounts|Where-Object cliAccountId -eq $job.accountId|Select-Object -First 1
        $index=$grid.Rows.Add([object[]]@($job.state,$job.title,$job.ownerLabel,$(if ($account) { $account.label } else { $job.accountId }),$job.accountSwitches))
        $grid.Rows[$index].Tag=$job
    }
    $grid.Add_SelectionChanged({
        if ($grid.CurrentRow) {
            $job=$grid.CurrentRow.Tag
            $details.Text=@((T 'jobs.jobId' $job.jobId),(T 'jobs.sessionId' $job.sessionId),(T 'jobs.project' $job.cwd),'',(T 'jobs.lastOutput'),$job.lastText,'',(T 'jobs.error'),$job.lastError,'',(T 'jobs.footer')) -join [Environment]::NewLine
        }
    }.GetNewClosure())
    $form.Controls.Add($details); $form.Controls.Add($grid)
    try { $form.ShowDialog()|Out-Null } finally { $form.Dispose() }
}
function Export-UnifiedProfiles([string]$ZipPath) {
    $destination=[IO.Path]::GetFullPath($ZipPath)
    if (Test-Path -LiteralPath $destination) { throw (T 'err.backupExists') }
    $temporary=$destination + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    Refresh-UnifiedSnapshot
    if ($script:UnifiedCliError) { throw $script:UnifiedCliError }
    try {
        $ideCount=@(Get-Profiles).Count
        if ($ideCount) { Export-AllProfiles $temporary | Out-Null }
        else {
            $stream=[IO.File]::Open($temporary,'CreateNew','Write','None')
            $archive=New-Object IO.Compression.ZipArchive($stream,[IO.Compression.ZipArchiveMode]::Create,$false)
            $writer=New-Object IO.StreamWriter($archive.CreateEntry('manifest.json').Open(),(New-Object Text.UTF8Encoding($false)))
            try { $writer.Write((@{version=2;app='antigravity-account-tray';accounts_count=0}|ConvertTo-Json)) }
            finally { $writer.Dispose(); $archive.Dispose(); $stream.Dispose() }
        }
        $cliCount=0
        if ($script:UnifiedSnapshot.readyCLICount) { $result=Invoke-UnifiedCommand @('append-backup',$temporary); $cliCount=$result.cliAccounts }
        Move-Item -LiteralPath $temporary -Destination $destination
        return [pscustomobject]@{IDEAccounts=$ideCount;CLIAccounts=$cliCount}
    } finally {
        if ([IO.Path]::GetDirectoryName($temporary) -ne [IO.Path]::GetDirectoryName($destination)) { throw (T 'err.backupTempPath') }
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    }
}
function Import-UnifiedProfiles([string]$ZipPath) {
    $inspection=Invoke-UnifiedCommand @('inspect-backup',$ZipPath)
    $cli=[pscustomobject]@{added=0;skipped=0}
    $ide=[pscustomobject]@{Added=0;Skipped=0}
    if ($inspection.hasCLICredentials) { $cli=Invoke-UnifiedCommand @('import-backup',$ZipPath) }
    if ($inspection.hasDesktopProfiles) { $ide=Import-AllProfiles $ZipPath }
    if (-not $inspection.hasCLICredentials -and -not $inspection.hasDesktopProfiles) { throw (T 'err.noCompatibleBackup') }
    Reset-AliasCache; Refresh-UnifiedSnapshot
    return [pscustomobject]@{IDEAdded=$ide.Added;IDESkipped=$ide.Skipped;CLIAdded=$cli.added;CLISkipped=$cli.skipped}
}
function Show-UnifiedBackupDialog([bool]$Export) {
    $dialog=if ($Export) { New-Object Windows.Forms.SaveFileDialog } else { New-Object Windows.Forms.OpenFileDialog }
    $dialog.Filter=(T 'backup.filter')
    if ($Export) { $dialog.FileName='antigravity-unified-accounts-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.zip' }
    try {
        if ($dialog.ShowDialog() -eq 'OK') {
            $result=if ($Export) { Export-UnifiedProfiles $dialog.FileName } else { Import-UnifiedProfiles $dialog.FileName }
            $message=if ($Export) { T 'backup.exported' $result.IDEAccounts $result.CLIAccounts } else { T 'backup.imported' $result.IDEAdded $result.IDESkipped $result.CLIAdded $result.CLISkipped }
            [Windows.Forms.MessageBox]::Show($message,(T 'app.name'),'OK','Information')|Out-Null
            Build-NativeMenu
        }
    } finally { $dialog.Dispose() }
}
function Find-IncognitoBrowser {
    $chromePaths = @()
    foreach ($regPath in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe')) {
        try {
            $v = (Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue).'(default)'
            if ($v) { $chromePaths += [string]$v }
        } catch {}
    }
    if ($env:ProgramFiles) { $chromePaths += (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe') }
    if (${env:ProgramFiles(x86)}) { $chromePaths += (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe') }
    if ($env:LOCALAPPDATA) { $chromePaths += (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe') }
    foreach ($p in ($chromePaths | Select-Object -Unique)) {
        if ($p -and (Test-Path -LiteralPath $p)) {
            return [pscustomobject]@{ Name = (T 'browser.chrome'); Exe = $p; Args = @('--incognito', '--new-window') }
        }
    }
    $edgePaths = @()
    foreach ($regPath in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe')) {
        try {
            $v = (Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue).'(default)'
            if ($v) { $edgePaths += [string]$v }
        } catch {}
    }
    if (${env:ProgramFiles(x86)}) { $edgePaths += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') }
    if ($env:ProgramFiles) { $edgePaths += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') }
    foreach ($p in ($edgePaths | Select-Object -Unique)) {
        if ($p -and (Test-Path -LiteralPath $p)) {
            return [pscustomobject]@{ Name = (T 'browser.edge'); Exe = $p; Args = @('--inprivate', '--new-window') }
        }
    }
    return $null
}
function Open-IncognitoUrl([string]$Url) {
    if ([string]::IsNullOrWhiteSpace($Url)) { return '' }
    $browser = Find-IncognitoBrowser
    if ($browser) {
        $argLine = (@($browser.Args) + @($Url) | ForEach-Object { Quote-UnifiedArgument ([string]$_) }) -join ' '
        Start-Process -FilePath $browser.Exe -ArgumentList $argLine | Out-Null
        return $browser.Name
    }
    Start-Process -FilePath $Url | Out-Null
    return (T 'browser.default')
}
function Show-IncognitoAddAccountDialog {
    if (-not $script:UnifiedNode) { throw (T 'err.nodeMissing') }
    if (-not (Test-Path -LiteralPath $script:IncognitoLoginScript)) { throw (T 'err.incognitoScript') }
    if ($script:IncognitoLoginPending -and $script:IncognitoLoginPending.Process -and -not $script:IncognitoLoginPending.Process.HasExited) {
        Show-Notification (T 'add.title') (T 'add.inProgress')
        return
    }
    $psExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script:IncognitoLoginScript)
    $argLine = ($arguments | ForEach-Object { Quote-UnifiedArgument ([string]$_) }) -join ' '
    $proc = Start-Process -FilePath $psExe -ArgumentList $argLine -WorkingDirectory $AppDir -WindowStyle Normal -PassThru
    Show-Notification (T 'add.titleIncognito') (T 'add.opened')
    $timer = New-Object Windows.Forms.Timer
    $timer.Interval = 500
    $script:IncognitoLoginPending = [pscustomobject]@{ Process = $proc; Timer = $timer }
    $timer.Add_Tick({
        $pending = $script:IncognitoLoginPending
        if (-not $pending) { return }
        if (-not $pending.Process.HasExited) { return }
        $exitCode = $pending.Process.ExitCode
        $pending.Timer.Stop(); $pending.Timer.Dispose(); $script:IncognitoLoginPending = $null
        try { $pending.Process.Dispose() } catch {}
        try {
            Reset-AliasCache
            if (Get-Command Reset-SubscriptionCache -ErrorAction SilentlyContinue) { Reset-SubscriptionCache }
            Refresh-UnifiedSnapshot; Update-Tooltip; Update-UnifiedCliMenu; Update-UnifiedUsageMenu
            if ($script:SwitchMenu -and (Get-Command Update-SwitchMenuItems -ErrorAction SilentlyContinue)) { Update-SwitchMenuItems $script:SwitchMenu }
            if ($script:UnifiedGrid -and -not $script:UnifiedGrid.IsDisposed) { Update-UnifiedAccountTable }
            if ($exitCode -eq 0) {
                Show-Notification (T 'add.doneTitle') (T 'add.doneMsg')
            }
        } catch {}
    })
    $timer.Start()
}
function New-UnifiedSectionHeader([string]$Title) {
    $hdr = New-NativeItem ("── $Title ──") $null
    $hdr.Enabled = $false
    return $hdr
}
# Language submenu: Auto / Korean / English / Chinese (radio check). Saves on selection and rebuilds the menu.
function Set-UnifiedLanguage([string]$Preference) {
    Set-TrayLanguage $Preference -Save
    if (Get-Command Register-TrayAumid -ErrorAction SilentlyContinue) { Register-TrayAumid }
    Build-NativeMenu
    Update-Tooltip
}
function New-UnifiedLanguageMenu {
    $langMenu = New-NativeItem (T 'menu.language') $null
    $choices = @(,@('auto', (T 'lang.auto'))) +@($script:TrayLanguageNames.Keys | ForEach-Object { ,@($_, $script:TrayLanguageNames[$_]) })
    foreach ($choice in $choices) {
        $pref = [string]$choice[0]
        $item = New-NativeItem ([string]$choice[1]) { try { Set-UnifiedLanguage $pref } catch { Show-UnifiedError $_ } }.GetNewClosure()
        $item.RadioCheck = $true
        $item.Checked = ($pref -eq $script:TrayLanguagePreference)
        $langMenu.MenuItems.Add($item) | Out-Null
    }
    return $langMenu
}
function Build-UnifiedNativeMenu {
    Refresh-UnifiedSnapshot
    $ctx=New-Object Windows.Forms.ContextMenu

    # 1. Antigravity (IDE) section
    $ctx.MenuItems.Add((New-UnifiedSectionHeader 'Antigravity'))|Out-Null
    $script:SwitchMenu=New-NativeItem (T 'menu.switch') $null
    $script:SwitchMenu.Add_Popup({ Refresh-UnifiedSnapshot; Update-SwitchMenuItems $script:SwitchMenu })
    Update-SwitchMenuItems $script:SwitchMenu
    $ctx.MenuItems.Add($script:SwitchMenu)|Out-Null
    $ctx.MenuItems.Add((New-NativeItem (T 'menu.addIncognito') {
        try { Show-IncognitoAddAccountDialog } catch { Show-UnifiedError $_ }
    }))|Out-Null
    $ctx.MenuItems.Add((New-NativeItem (T 'menu.saveCurrent') {
        try { Save-CurrentAccount|Out-Null; Start-UnifiedOperation @('sync') (T 'op.linkSaved') { Show-Notification (T 'app.name') (T 'op.listUpdated') } } catch { Show-UnifiedError $_ }
    }))|Out-Null
    $script:IdeAutoSwitchItem = New-NativeItem (T 'menu.ideAutoSwitch') {
        try {
            $mode = if ($script:UnifiedSnapshot.ideAutoSwitchEnabled) { 'off' } else { 'on' }
            Invoke-UnifiedCommand @('ide-auto-switch', $mode) | Out-Null
            Refresh-UnifiedSnapshot
            Update-IdeAutoSwitchMenu
            Start-IdeAutoSwitchTimer
            if ($mode -eq 'on') {
                $script:IdeAutoSwitchLastAttempt = [datetime]::MinValue
                Start-UnifiedQuotaRefresh -IdeOnly
            }
        } catch { Show-UnifiedError $_ }
    }
    Update-IdeAutoSwitchMenu
    $ctx.MenuItems.Add($script:IdeAutoSwitchItem)|Out-Null

    # 2. CLI (MCP) section
    $ctx.MenuItems.Add('-')|Out-Null
    $ctx.MenuItems.Add((New-UnifiedSectionHeader 'CLI'))|Out-Null
    $script:CliSwitchMenu=New-NativeItem (T 'menu.cliDefault') $null
    $script:CliSwitchMenu.Add_Popup({ Refresh-UnifiedSnapshot; Update-UnifiedCliMenu })
    $ctx.MenuItems.Add($script:CliSwitchMenu)|Out-Null
    $script:CliWorkItem=New-NativeItem (T 'menu.cliWorkNone') $null; $script:CliWorkItem.Enabled=$false
    $ctx.MenuItems.Add($script:CliWorkItem)|Out-Null
    $cliThresholdInit = if ($script:UnifiedSnapshot -and $script:UnifiedSnapshot.rotation -and $null -ne $script:UnifiedSnapshot.rotation.minRemainingPercent) { [double]$script:UnifiedSnapshot.rotation.minRemainingPercent } else { 5 }
    $cliRotationLabel = if ($cliThresholdInit -gt 0) { T 'menu.cliRotationPct' $cliThresholdInit } else { T 'menu.cliRotationEmpty' }
    $script:CliRotationItem=New-NativeItem $cliRotationLabel {
        try { $mode=if ($script:UnifiedSnapshot.rotation.enabled) {'off'} else {'on'}; Invoke-UnifiedCommand @('rotation',$mode)|Out-Null; Refresh-UnifiedSnapshot; Update-UnifiedCliMenu } catch { Show-UnifiedError $_ }
    }
    $ctx.MenuItems.Add($script:CliRotationItem)|Out-Null
    $ctx.MenuItems.Add((New-NativeItem (T 'menu.jobs') { try { Show-UnifiedJobs } catch { Show-UnifiedError $_ } }))|Out-Null

    # 3. Usage & management section
    $ctx.MenuItems.Add('-')|Out-Null
    $ctx.MenuItems.Add((New-UnifiedSectionHeader (T 'section.usage')))|Out-Null
    $script:UsageMenu=New-NativeItem (T 'menu.usage') $null
    $script:UsageMenu.Add_Popup({ Refresh-UnifiedSnapshot; Update-UnifiedUsageMenu })
    Update-UnifiedUsageMenu
    $ctx.MenuItems.Add($script:UsageMenu)|Out-Null
    $ctx.MenuItems.Add((New-NativeItem (T 'menu.accounts') { try { Show-UnifiedAccounts } catch { Show-UnifiedError $_ } }))|Out-Null

    $tools=New-NativeItem (T 'menu.tools') $null
    $tools.MenuItems.Add((New-NativeItem (T 'menu.relogin') { try { Start-UnifiedLogin } catch { Show-UnifiedError $_ } }))|Out-Null
    $tools.MenuItems.Add((New-NativeItem (T 'menu.refreshList') { try { Start-UnifiedOperation @('sync') (T 'op.checkingList') { Build-NativeMenu } } catch { Show-UnifiedError $_ } }))|Out-Null
    $tools.MenuItems.Add('-')|Out-Null
    $tools.MenuItems.Add((New-NativeItem (T 'menu.export') { try { Show-UnifiedBackupDialog $true } catch { Show-UnifiedError $_ } }))|Out-Null
    $tools.MenuItems.Add((New-NativeItem (T 'menu.import') { try { Show-UnifiedBackupDialog $false } catch { Show-UnifiedError $_ } }))|Out-Null
    $tools.MenuItems.Add('-')|Out-Null
    $tools.MenuItems.Add((New-NativeItem (T 'menu.openAliases') { Start-Process 'notepad.exe' -ArgumentList (Quote-UnifiedArgument $AliasesFile) }))|Out-Null
    $tools.MenuItems.Add((New-NativeItem (T 'menu.openSubs') {
        $subPath = if ($SubscriptionsFile) { $SubscriptionsFile } else { Join-Path $AppDir 'subscriptions.json' }
        if (-not (Test-Path -LiteralPath $subPath)) { '{}' | Set-Content -LiteralPath $subPath -Encoding UTF8 }
        Start-Process 'notepad.exe' -ArgumentList (Quote-UnifiedArgument $subPath)
    }))|Out-Null
    $tools.MenuItems.Add('-')|Out-Null
    $delSub = New-NativeItem (T 'menu.delete') $null
    $delSub.Add_Popup({
        $delSub.MenuItems.Clear()
        $deletable = @($script:UnifiedSnapshot.accounts | Where-Object { -not $_.ideActive })
        if ($deletable.Count -eq 0) {
            $em = New-NativeItem (T 'menu.noDeletable') $null; $em.Enabled = $false
            $delSub.MenuItems.Add($em) | Out-Null
        } else {
            foreach ($acc in $deletable) {
                $itemAcc = $acc
                $targetLabel = if ($itemAcc.label) { $itemAcc.label } else { $itemAcc.email }
                $delSub.MenuItems.Add((New-NativeItem (T 'menu.deleteItem' $targetLabel) {
                    try { Remove-UnifiedAccount $itemAcc } catch { Show-UnifiedError $_ }
                }.GetNewClosure())) | Out-Null
            }
        }
    })
    $tools.MenuItems.Add($delSub)|Out-Null
    $tools.MenuItems.Add('-')|Out-Null
    $tools.MenuItems.Add((New-UnifiedLanguageMenu))|Out-Null
    $ctx.MenuItems.Add($tools)|Out-Null

    $ctx.MenuItems.Add('-')|Out-Null
    $ctx.MenuItems.Add((New-NativeItem (T 'menu.exit') { Stop-IdeAutoSwitchTimer; Stop-UnifiedQuotaAutoRefreshTimer; $script:notify.Visible=$false; $script:AppContext.ExitThread() }))|Out-Null
    $ctx.Add_Popup({
        Refresh-UnifiedSnapshot; Reset-AliasCache
        if (Get-Command Reset-SubscriptionCache -ErrorAction SilentlyContinue) { Reset-SubscriptionCache }
        Update-SwitchMenuItems $script:SwitchMenu; Update-IdeAutoSwitchMenu; Update-UnifiedCliMenu; Update-UnifiedUsageMenu; Update-Tooltip
        $jobs=@($script:UnifiedSnapshot.activeJobs)
        $script:CliWorkItem.Text=if ($jobs.Count) { T 'menu.cliWork' (($jobs|ForEach-Object {
            $j=$_; $a=$script:UnifiedSnapshot.accounts|Where-Object cliAccountId -eq $j.accountId|Select-Object -First 1
            "$(if ($a) {$a.label} else {$j.accountId}) [$($j.state)]"
        }) -join ', ') } else { T 'menu.cliWorkNone' }
    })
    Update-UnifiedCliMenu
    Update-UnifiedUsageMenu
    if ($script:notify) { $old=$script:notify.ContextMenu; $script:notify.ContextMenu=$ctx; if ($old) {$old.Dispose()} }
    return $ctx
}
