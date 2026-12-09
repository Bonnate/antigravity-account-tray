# Gemini image generation inside the account tray.
# Each image is one job on the CLI account pool (cli-mcp\scripts\imagen.mjs), so account routing and quota
# switching apply. Dot-sourced by unified-cli.ps1. Needs: T, New-NativeItem, Show-Notification (tray.ps1).
# Settings and history live in %APPDATA%\Antigravity, never in the repository.
# Watermark removal is optional: it runs only when a local cleaner is installed (IMAGEN_CLEANER_DIR or the imagen-helper folder
# of this checkout) and the menu switch is on.
if (-not $AppDir) { $AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$script:ImagenMaxRunning = 2
$script:ImagenMaxHistory = 30
$script:ImagenJobs = New-Object System.Collections.ArrayList
$script:ImagenLastOutput = $null

function Get-ImagenDataDir { Join-Path $env:APPDATA 'Antigravity' }
function Get-ImagenSettingsFile { Join-Path (Get-ImagenDataDir) 'imagen-settings.json' }
function Get-ImagenHistoryFile { Join-Path (Get-ImagenDataDir) 'imagen-history.json' }

function Read-ImagenJson([string]$Path, $Fallback) {
    if (-not (Test-Path -LiteralPath $Path)) { return $Fallback }
    try { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $Fallback }
}
function Write-ImagenJson([string]$Path, $Value) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
    $temporary = "$Path.tmp"
    [System.IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $temporary -Destination $Path -Force
}
function Get-ImagenSettings {
    $saved = Read-ImagenJson (Get-ImagenSettingsFile) $null
    $settings = [ordered]@{
        outputDir = (Join-Path ([Environment]::GetFolderPath('MyPictures')) 'Gemini Imagen')
        aspect = 'Auto'; count = 1; removeWatermark = $true
    }
    if ($saved) { foreach ($key in @($settings.Keys)) { if ($null -ne $saved.$key -and "$($saved.$key)" -ne '') { $settings[$key] = $saved.$key } } }
    $settings.removeWatermark = [bool]$settings.removeWatermark
    return $settings
}
function Save-ImagenSettings($Settings) { Write-ImagenJson (Get-ImagenSettingsFile) $Settings }

# Folder that holds cli-mcp\scripts\imagen.mjs (this repository).
function Test-ImagenEngineDir([string]$Dir) { return [bool]($Dir -and (Test-Path -LiteralPath (Join-Path $Dir 'cli-mcp\scripts\imagen.mjs'))) }
function Find-ImagenEngineDir { if (Test-ImagenEngineDir $AppDir) { return $AppDir } return $null }

function ConvertTo-ArgumentString([string[]]$Values) {
    return (($Values | ForEach-Object {
        $value = [string]$_
        if ($value -eq '') { '""' }
        elseif ($value -notmatch '[\s"]') { $value }
        else { '"' + ($value -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' }
    }) -join ' ')
}

# Arguments for imagen.mjs. The description goes last, after "--", so it can start with a dash.
function New-ImagenArguments($Spec) {
    $arguments = @('--json', '-o', $Spec.Output, '-n', [string]$Spec.Count)
    if (-not $Spec.RemoveWatermark) { $arguments += '--no-clean' }
    if ($Spec.Aspect -and $Spec.Aspect -ne 'Auto') { $arguments += @('-a', $Spec.Aspect) }
    foreach ($reference in @($Spec.References)) { $arguments += @('-r', $reference) }
    $arguments += @('--', (($Spec.Prompt -replace '\s*[\r\n]+\s*', ' ').Trim()))
    return $arguments
}

# imagen prints one JSON line when it is done; other lines on stdout are ignored.
function ConvertFrom-ImagenOutput([string]$Text) {
    foreach ($line in @(($Text -split "`r?`n") | Where-Object { $_.TrimStart().StartsWith('{') } | Select-Object -Last 1)) {
        try {
            $data = $line | ConvertFrom-Json
            if ($null -ne $data.results) { return @($data.results) }
        } catch {}
    }
    return $null
}


function Get-ImagenHistory { return @(Read-ImagenJson (Get-ImagenHistoryFile) @()) }
function Add-ImagenHistory([string]$Prompt, [string]$File) {
    $entries = @(Get-ImagenHistory)
    $entries = @([pscustomobject]@{ time = (Get-Date).ToString('o'); prompt = $Prompt; file = $File }) + $entries
    Write-ImagenJson (Get-ImagenHistoryFile) @($entries | Select-Object -First $script:ImagenMaxHistory)
}
function Format-ImagenShort([string]$Text, [int]$Length) {
    $flat = ($Text -replace '\s+', ' ').Trim()
    if ($flat.Length -le $Length) { return $flat }
    return $flat.Substring(0, $Length - 3) + '...'
}
function Show-ImagenMessage([string]$Text, [string]$Icon = 'Information') {
    [void][System.Windows.Forms.MessageBox]::Show($Text, (T 'app.name'), 'OK', $Icon)
}
# --- Account pool (from the tray's snapshot of the CLI accounts) ------------
# Image-model quota used up (written by the imagen command): account id -> reset time.
function Get-ImagenQuotaMap {
    $map = @{}
    $dir = if ($env:GEMINI_SUPERVISOR_STATE_DIR) { $env:GEMINI_SUPERVISOR_STATE_DIR } else { Join-Path $env:LOCALAPPDATA 'GeminiCliSupervisorMcp' }
    $file = Join-Path $dir 'imagen-quota.json'
    if (Test-Path -LiteralPath $file) {
        try {
            $raw = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($property in $raw.PSObject.Properties) {
                $until = [datetime]::MinValue
                if ([datetime]::TryParse([string]$property.Value, [ref]$until) -and $until.ToUniversalTime() -gt (Get-Date).ToUniversalTime()) { $map[$property.Name] = $until }
            }
        } catch {}
    }
    return $map
}
function Get-ImagenAccountState($Account, [datetime]$Now = (Get-Date), $QuotaMap = $null) {
    if ($Account.cliEnabled -eq $false) { return 'off' }
    if ($Account.cliReady -eq $false -or $Account.providerUnsupported) { return 'login' }
    $until = [datetime]::MinValue
    if ($Account.cooldownUntil -and [datetime]::TryParse([string]$Account.cooldownUntil, [ref]$until) -and $until.ToUniversalTime() -gt $Now.ToUniversalTime()) { return 'cooling' }
    if ($QuotaMap -and $Account.cliAccountId -and $QuotaMap.ContainsKey([string]$Account.cliAccountId)) { return 'imageQuota' }
    if ($Account.cliInUse) { return 'busy' }
    if ($Account.cliAvailable -eq $false) { return 'unavailable' }
    return 'ready'
}
function Get-ImagenQuotaPercent($Account, [string]$BucketId) {
    $bucket = @($Account.quota.buckets | Where-Object { $_.id -eq $BucketId }) | Select-Object -First 1
    if ($bucket -and $null -ne $bucket.remainingPercent) { return [int][Math]::Round([double]$bucket.remainingPercent) }
    return $null
}
function Get-ImagenPool {
    $accounts = @()
    if ($script:UnifiedSnapshot -and $script:UnifiedSnapshot.accounts) { $accounts = @($script:UnifiedSnapshot.accounts | Where-Object { $_.cliAccountId }) }
    $quotaMap = Get-ImagenQuotaMap
    $rows = @($accounts | ForEach-Object {
        $label = if ($_.label) { [string]$_.label } else { [string]$_.email }
        $minutes = 0
        $until = [datetime]::MinValue
        if ($_.cooldownUntil -and [datetime]::TryParse([string]$_.cooldownUntil, [ref]$until)) { $minutes = [int][Math]::Max(0, [Math]::Ceiling(($until.ToUniversalTime() - (Get-Date).ToUniversalTime()).TotalMinutes)) }
        [pscustomobject]@{ Id = $_.cliAccountId; Label = $label; State = (Get-ImagenAccountState $_ (Get-Date) $quotaMap); Minutes = $minutes; ResetAt = $(if ($quotaMap.ContainsKey([string]$_.cliAccountId)) { $quotaMap[[string]$_.cliAccountId] } else { $null })
            FiveHour = (Get-ImagenQuotaPercent $_ 'gemini-5h'); Weekly = (Get-ImagenQuotaPercent $_ 'gemini-weekly') }
    })
    $count = { param($state) @($rows | Where-Object { $_.State -eq $state }).Count }
    $lows = @($rows | Where-Object { $_.State -in 'ready', 'busy' -and $null -ne $_.FiveHour } | ForEach-Object { $_.FiveHour })
    return [pscustomobject]@{
        Rows = $rows; Total = $rows.Count; Ready = (& $count 'ready'); Busy = (& $count 'busy'); Cooling = (& $count 'cooling'); ImageQuota = (& $count 'imageQuota')
        Lowest = $(if ($lows.Count) { ($lows | Measure-Object -Minimum).Minimum } else { $null })
    }
}
function Get-ImagenPoolText {
    $pool = Get-ImagenPool
    if ($pool.Total -eq 0) { return (T 'img.pool.none') }
    $text = T 'img.pool.line' $pool.Ready $pool.Busy $pool.Cooling $pool.Total
    if ($pool.ImageQuota) { $text += (T 'img.pool.imgq' $pool.ImageQuota) }
    if ($null -ne $pool.Lowest) { $text += (T 'img.pool.low' $pool.Lowest) }
    return $text
}
function Format-ImagenPoolRow($Row) {
    $state = if ($Row.State -eq 'cooling') { T 'img.st.cooling' $Row.Minutes }
        elseif ($Row.State -eq 'imageQuota' -and $Row.ResetAt) { T 'img.st.imageQuota' ([datetime]$Row.ResetAt).ToLocalTime().ToString('HH:mm') }
        else { T ('img.st.' + $Row.State) }
    $none = '-'
    $five = if ($null -ne $Row.FiveHour) { "$($Row.FiveHour)%" } else { $none }
    $week = if ($null -ne $Row.Weekly) { "$($Row.Weekly)%" } else { $none }
    return (T 'img.pool.row' $Row.Label $state $five $week)
}
# Accounts that are running image jobs right now.
function Get-ImagenWorkingAccounts {
    if (-not ($script:UnifiedSnapshot -and $script:UnifiedSnapshot.activeJobs)) { return @() }
    $ids = @($script:UnifiedSnapshot.activeJobs | Where-Object { $_.title -like 'image:*' -and $_.accountId } | ForEach-Object { $_.accountId } | Select-Object -Unique)
    $pool = Get-ImagenPool
    return @($ids | ForEach-Object { $id = $_; $row = $pool.Rows | Where-Object { $_.Id -eq $id } | Select-Object -First 1; if ($row) { $row.Label } })
}
function Get-ImagenStatusText {
    $running = @($script:ImagenJobs | Where-Object { $_.Process }).Count
    if ($script:ImagenJobs.Count -eq 0) { return (T 'img.idle') }
    $text = T 'img.busy' $running ($script:ImagenJobs.Count - $running)
    $who = @(Get-ImagenWorkingAccounts)
    if ($who.Count) { $text += ' (' + ($who -join ', ') + ')' }
    return $text
}

# --- Generation -------------------------------------------------------------
function Start-ImagenProcess($Job) {
    $engine = Find-ImagenEngineDir
    if (-not $engine) { throw (T 'img.noEngine') }
    $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if (-not $node) { throw (T 'img.noNode') }
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $node
    $start.Arguments = ConvertTo-ArgumentString (@((Join-Path $engine 'cli-mcp\scripts\imagen.mjs')) + (New-ImagenArguments $Job.Spec))
    $start.WorkingDirectory = $engine
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $start.StandardErrorEncoding = New-Object System.Text.UTF8Encoding($false)
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $start
    if (-not $process.Start()) { throw (T 'img.noNode') }
    $Job.Process = $process
    $Job.Out = $process.StandardOutput.ReadToEndAsync()
    $Job.Err = $process.StandardError.ReadToEndAsync()
    $Job.Started = Get-Date
}
function Start-ImagenQueued {
    foreach ($job in @($script:ImagenJobs)) {
        if ($job.Process) { continue }
        if (@($script:ImagenJobs | Where-Object { $_.Process }).Count -ge $script:ImagenMaxRunning) { break }
        try { Start-ImagenProcess $job }
        catch { [void]$script:ImagenJobs.Remove($job); Show-ImagenMessage $_.Exception.Message 'Error' }
    }
}
function Complete-ImagenJob($Job) {
    [void]$script:ImagenJobs.Remove($Job)
    $results = ConvertFrom-ImagenOutput ([string]$Job.Out.Result)
    $made = @($results | Where-Object { $_.output })
    foreach ($result in $made) { Add-ImagenHistory $Job.Spec.Prompt ([string]$result.output) }
    if ($made.Count) {
        $script:ImagenLastOutput = [string]$made[-1].output
        $failed = @($results).Count - $made.Count
        $suffix = if ($failed) { T 'img.failedSuffix' $failed } else { '' }
        $used = @($made | Where-Object { $_.account } | ForEach-Object { [string]$_.account } | Select-Object -Unique)
        $switched = @($made | Where-Object { $_.accountSwitches -gt 0 }).Count
        if ($used.Count) { $suffix += (T 'img.via' ($used -join ', ')) }
        if ($switched) { $suffix += (T 'img.switched' $switched) }
        Show-Notification (T 'app.name') (T 'img.done' $made.Count $suffix)
    } else {
        $reason = if ($results) { [string](@($results)[0].error) } else { (([string]$Job.Err.Result) -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 2) -join ' ' }
        if (-not $reason) { $reason = T 'img.noImage' }
        Show-Notification (T 'app.name') (Format-ImagenShort $reason 200)
    }
    try { $Job.Process.Dispose() } catch {}
    Start-ImagenQueued
}
function Step-ImagenJobs {
    foreach ($job in @($script:ImagenJobs)) {
        if (-not $job.Process) { continue }
        if (-not $job.Process.HasExited) {
            if (((Get-Date) - $job.Started).TotalMinutes -lt 70) { continue }
            try { $job.Process.Kill() } catch {}
        }
        if (-not $job.Out.IsCompleted -or -not $job.Err.IsCompleted) { continue }
        Complete-ImagenJob $job
    }
}
function Add-ImagenGeneration($Spec) {
    [void]$script:ImagenJobs.Add([pscustomobject]@{ Spec = $Spec; Process = $null; Out = $null; Err = $null; Started = $null })
    Start-ImagenQueued
}
function Stop-ImagenJobs {
    foreach ($job in @($script:ImagenJobs)) { try { if ($job.Process -and -not $job.Process.HasExited) { $job.Process.Kill() } } catch {} }
}

# --- Dialog -----------------------------------------------------------------
function Show-ImagenDialog {
    $settings = Get-ImagenSettings
    $form = New-Object System.Windows.Forms.Form
    $form.Text = T 'img.dlg.title'
    $form.ClientSize = New-Object System.Drawing.Size(520, 460)
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false; $form.MinimizeBox = $false
    $add = { param($control, $x, $y, $w, $h) $control.Location = New-Object System.Drawing.Point($x, $y); $control.Size = New-Object System.Drawing.Size($w, $h); $form.Controls.Add($control) }
    $label = { param($text, $x, $y) $l = New-Object System.Windows.Forms.Label; $l.Text = $text; $l.AutoSize = $true; & $add $l $x $y 300 18 }

    & $label (T 'img.dlg.desc') 12 10
    $prompt = New-Object System.Windows.Forms.TextBox
    $prompt.Multiline = $true; $prompt.ScrollBars = 'Vertical'; $prompt.AcceptsReturn = $true
    & $add $prompt 12 30 496 110

    & $label (T 'img.dlg.aspect') 12 152
    $aspect = New-Object System.Windows.Forms.ComboBox
    $aspect.DropDownStyle = 'DropDownList'
    foreach ($item in @('Auto', '1:1', '16:9', '9:16', '4:3', '3:4')) { [void]$aspect.Items.Add($item) }
    $aspect.SelectedItem = if ($aspect.Items.Contains([string]$settings.aspect)) { [string]$settings.aspect } else { 'Auto' }
    & $add $aspect 12 172 120 24

    & $label (T 'img.dlg.count') 160 152
    $count = New-Object System.Windows.Forms.NumericUpDown
    $count.Minimum = 1; $count.Maximum = 8
    $count.Value = [Math]::Min(8, [Math]::Max(1, [int]$settings.count))
    & $add $count 160 172 70 24

    & $label (T 'img.dlg.refs') 12 210
    $references = New-Object System.Windows.Forms.ListBox
    & $add $references 12 230 400 64
    $addReference = New-Object System.Windows.Forms.Button; $addReference.Text = T 'img.dlg.add'
    & $add $addReference 420 230 88 28
    $removeReference = New-Object System.Windows.Forms.Button; $removeReference.Text = T 'img.dlg.remove'
    & $add $removeReference 420 264 88 28
    $addReference.Add_Click({
        if ($references.Items.Count -ge 3) { return }
        $dialog = New-Object System.Windows.Forms.OpenFileDialog
        $dialog.Filter = 'Images|*.png;*.jpg;*.jpeg;*.webp'
        try { if ($dialog.ShowDialog() -eq 'OK') { [void]$references.Items.Add($dialog.FileName) } } finally { $dialog.Dispose() }
    }.GetNewClosure())
    $removeReference.Add_Click({ if ($references.SelectedIndex -ge 0) { $references.Items.RemoveAt($references.SelectedIndex) } }.GetNewClosure())

    & $label (T 'img.dlg.saveTo') 12 308
    $output = New-Object System.Windows.Forms.TextBox
    $output.Text = [string]$settings.outputDir
    & $add $output 12 328 400 24
    $browse = New-Object System.Windows.Forms.Button; $browse.Text = T 'img.dlg.browse'
    & $add $browse 420 326 88 28
    $browse.Add_Click({
        $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
        $dialog.SelectedPath = $output.Text
        try { if ($dialog.ShowDialog() -eq 'OK') { $output.Text = $dialog.SelectedPath } } finally { $dialog.Dispose() }
    }.GetNewClosure())

    $watermark = New-Object System.Windows.Forms.CheckBox
    $watermark.Text = T 'img.dlg.watermark'
    $watermark.Checked = [bool]$settings.removeWatermark
    & $add $watermark 12 366 400 22

    & $label (Get-ImagenPoolText) 12 392
    $ok = New-Object System.Windows.Forms.Button; $ok.Text = T 'img.dlg.go'; $ok.DialogResult = 'OK'
    & $add $ok 330 416 88 30
    $cancel = New-Object System.Windows.Forms.Button; $cancel.Text = T 'common.cancel'; $cancel.DialogResult = 'Cancel'
    & $add $cancel 424 416 84 30
    $form.CancelButton = $cancel
    $form.Add_FormClosing({
        param($sender, $e)
        if ($form.DialogResult -ne 'OK') { return }
        if (-not $prompt.Text.Trim()) { Show-ImagenMessage (T 'img.dlg.needPrompt'); $e.Cancel = $true; return }
        if (-not $output.Text.Trim()) { Show-ImagenMessage (T 'img.dlg.needFolder'); $e.Cancel = $true }
    }.GetNewClosure())
    try {
        if ($form.ShowDialog() -ne 'OK') { return $null }
        $settings.aspect = [string]$aspect.SelectedItem
        $settings.count = [int]$count.Value
        $settings.outputDir = $output.Text.Trim()
        $settings.removeWatermark = [bool]$watermark.Checked
        Save-ImagenSettings $settings
        return [pscustomobject]@{ Prompt = $prompt.Text.Trim(); Aspect = [string]$aspect.SelectedItem; Count = [int]$count.Value; References = @($references.Items | ForEach-Object { [string]$_ }); Output = $output.Text.Trim(); RemoveWatermark = [bool]$watermark.Checked }
    } finally { $form.Dispose() }
}
function Invoke-ImagenCreate {
    $spec = Show-ImagenDialog
    if ($spec) { Add-ImagenGeneration $spec }
}
function Open-ImagenPath([string]$Path) { if ($Path -and (Test-Path -LiteralPath $Path)) { Start-Process -FilePath $Path } }

# Menu section "Gemini Image": add its items to a ContextMenu.
function Add-ImagenMenuItems($Menu) {
    $Menu.MenuItems.Add((New-UnifiedSectionHeader (T 'img.section'))) | Out-Null
    $Menu.MenuItems.Add((New-NativeItem (T 'img.create') { try { Invoke-ImagenCreate } catch { Show-ImagenMessage $_.Exception.Message 'Error' } })) | Out-Null
    $script:ImagenStatusItem = New-NativeItem (Get-ImagenStatusText) $null
    $script:ImagenStatusItem.Enabled = $false
    $Menu.MenuItems.Add($script:ImagenStatusItem) | Out-Null
    $script:ImagenPoolItem = New-NativeItem (Get-ImagenPoolText) $null
    $Menu.MenuItems.Add($script:ImagenPoolItem) | Out-Null
    $script:ImagenPoolItem.Add_Popup({
        $script:ImagenPoolItem.MenuItems.Clear()
        foreach ($row in @((Get-ImagenPool).Rows)) {
            $line = New-NativeItem (Format-ImagenPoolRow $row) $null
            $line.Enabled = $false
            $script:ImagenPoolItem.MenuItems.Add($line) | Out-Null
        }
    })
    $script:ImagenPoolItem.MenuItems.Add((New-NativeItem '.' $null)) | Out-Null
    $recent = New-NativeItem (T 'img.recent') $null
    $recent.Add_Popup({
        $recent.MenuItems.Clear()
        $entries = @(Get-ImagenHistory | Select-Object -First 10)
        if ($entries.Count -eq 0) { $none = New-NativeItem (T 'img.none') $null; $none.Enabled = $false; $recent.MenuItems.Add($none) | Out-Null }
        foreach ($entry in $entries) {
            $file = [string]$entry.file
            $time = try { ([datetime]$entry.time).ToString('MM-dd HH:mm') } catch { '' }
            $item = New-NativeItem ("$time  " + (Format-ImagenShort ([string]$entry.prompt) 40)) { Open-ImagenPath $file }.GetNewClosure()
            $item.Enabled = Test-Path -LiteralPath $file
            $recent.MenuItems.Add($item) | Out-Null
        }
    })
    $Menu.MenuItems.Add($recent) | Out-Null
    $Menu.MenuItems.Add((New-NativeItem (T 'img.openOut') { $folder = [string](Get-ImagenSettings).outputDir; New-Item -ItemType Directory -Force -Path $folder | Out-Null; Open-ImagenPath $folder })) | Out-Null
    $Menu.MenuItems.Add('-') | Out-Null
}
function Update-ImagenStatus {
    if ($script:ImagenStatusItem) { $script:ImagenStatusItem.Text = Get-ImagenStatusText }
    if ($script:ImagenPoolItem) { $script:ImagenPoolItem.Text = Get-ImagenPoolText }
}
