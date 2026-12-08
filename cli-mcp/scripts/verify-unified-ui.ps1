param([string]$Root=(Join-Path $PSScriptRoot '..\..'),[switch]$LiveQuota)
$ErrorActionPreference='Stop'
. (Join-Path $Root 'tray.ps1') -NoRun
Refresh-UnifiedSnapshot
if ($script:UnifiedCliError) { throw $script:UnifiedCliError }
$menu=Build-UnifiedNativeMenu
try {
    $ideOrder=@($script:SwitchMenu.MenuItems | Where-Object Tag | ForEach-Object { $_.Tag })
    $cliOrder=@($script:CliSwitchMenu.MenuItems | Where-Object Tag | ForEach-Object { $id=$_.Tag; ($script:UnifiedSnapshot.accounts | Where-Object cliAccountId -eq $id | Select-Object -First 1).ideProfileName } | Where-Object { $_ })
    $sharedIdeOrder=@($ideOrder | Where-Object { $name=$_; ($script:UnifiedSnapshot.accounts | Where-Object ideProfileName -eq $name | Select-Object -First 1).cliAccountId })
    if (($sharedIdeOrder -join ',') -ne ($cliOrder -join ',')) { throw 'IDE and CLI routing menu order differs.' }
    $liveResult=$null
    if ($LiveQuota) {
        # Exercise the production async bridge/timer without displaying dialogs.
        function Show-Notification([string]$Title,[string]$Message) {}
        function Show-UnifiedError($Record) { $script:VerificationError=$Record.Exception.Message }
        $script:VerifiedQuota=$null
        $script:VerificationError=''
        $deadline=(Get-Date).AddSeconds(45)
        Start-UnifiedOperation @('quota',$script:UnifiedSnapshot.cliActiveAccountId) 'Verification' { param($result) $script:VerifiedQuota=$result }
        while ($script:CliPending -and (Get-Date) -lt $deadline) {
            [Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 30
        }
        if ($script:CliPending) { throw 'Async quota verification timed out.' }
        if ($script:VerificationError) { throw $script:VerificationError }
        if ($script:VerifiedQuota.refresh -ne 'live') { throw 'Quota was not refreshed live.' }
        $liveResult=[pscustomobject]@{Refresh=$script:VerifiedQuota.refresh;Status=$script:VerifiedQuota.quota.status;CheckedAt=$script:VerifiedQuota.quota.checkedAt}
    }
    [pscustomobject]@{
        AccountRows=@($script:UnifiedSnapshot.accounts).Count
        IDEProfiles=$script:UnifiedSnapshot.desktopProfileCount
        ReadyCLIAccounts=$script:UnifiedSnapshot.readyCLICount
        MainMenu=@($menu.MenuItems|ForEach-Object {$_.Text})
        CLIMenuEntries=$script:CliSwitchMenu.MenuItems.Count
        IDERoutingOrder=$ideOrder
        CLIRoutingOrder=$cliOrder
        SharedRoutingOrderVerified=$true
        AutomaticResumeChecked=$script:CliRotationItem.Checked
        ActiveJobs=@($script:UnifiedSnapshot.activeJobs).Count
        SelectedQuota=(Format-UnifiedQuota ($script:UnifiedSnapshot.accounts|Where-Object cliSelected|Select-Object -First 1))
        AsyncLiveQuota=$liveResult
    } | ConvertTo-Json -Depth 4
} finally { $menu.Dispose() }
