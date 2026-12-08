param([string]$Cwd = (Join-Path $PSScriptRoot '..'))

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
try { $Host.UI.RawUI.WindowTitle = 'Antigravity - Add Account (Incognito Sign-in)' } catch {}

$node = (Get-Command node.exe -ErrorAction Stop).Source
$worker = Join-Path $PSScriptRoot 'incognito-login-worker.mjs'
$tempHome = Join-Path ([IO.Path]::GetTempPath()) ("agy-incognito-" + [Guid]::NewGuid().ToString('N').Substring(0, 10))
New-Item -ItemType Directory -Path $tempHome -Force | Out-Null

# Background watcher: detects the OAuth sign-in URL printed by agy in the console screen buffer and opens it in a Chrome Incognito window
$watcherStop = [System.Threading.ManualResetEventSlim]::new($false)
$rs = [runspacefactory]::CreateRunspace()
$rs.Open()
$psWatcher = [powershell]::Create()
$psWatcher.Runspace = $rs
[void]$psWatcher.AddScript({
    param($StopEvent)
    try {
        if (-not ('AgyConsoleReader' -as [type])) {
            Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AgyConsoleReader {
    [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }
    [StructLayout(LayoutKind.Sequential)] public struct SMALL_RECT { public short Left; public short Top; public short Right; public short Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct CONSOLE_SCREEN_BUFFER_INFO {
        public COORD dwSize;
        public COORD dwCursorPosition;
        public ushort wAttributes;
        public SMALL_RECT srWindow;
        public COORD dwMaximumWindowSize;
    }
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GetStdHandle(int nStdHandle);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetConsoleScreenBufferInfo(IntPtr hConsoleOutput, out CONSOLE_SCREEN_BUFFER_INFO lpConsoleScreenBufferInfo);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool ReadConsoleOutputCharacter(IntPtr hConsoleOutput, [Out] StringBuilder lpCharacter, uint nLength, COORD dwReadCoord, out uint lpNumberOfCharsRead);
    public static string[] ReadVisibleLines() {
        IntPtr h = GetStdHandle(-11);
        if (h == IntPtr.Zero || h == new IntPtr(-1)) return new string[0];
        CONSOLE_SCREEN_BUFFER_INFO info;
        if (!GetConsoleScreenBufferInfo(h, out info)) return new string[0];
        int width = info.dwSize.X;
        int top = Math.Max(0, info.srWindow.Top);
        int bottom = Math.Min(info.dwSize.Y - 1, info.srWindow.Bottom);
        if (width <= 0 || bottom < top) return new string[0];
        var lines = new string[bottom - top + 1];
        for (int y = top; y <= bottom; y++) {
            var sb = new StringBuilder(width);
            uint read = 0;
            COORD c = new COORD { X = 0, Y = (short)y };
            if (ReadConsoleOutputCharacter(h, sb, (uint)width, c, out read)) {
                lines[y - top] = sb.ToString(0, (int)Math.Min(read, (uint)sb.Length));
            } else {
                lines[y - top] = "";
            }
        }
        return lines;
    }
}
"@
        }
        $findBrowser = {
            $chromePaths = @()
            foreach ($regPath in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe')) {
                try { $v = (Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue).'(default)'; if ($v) { $chromePaths += [string]$v } } catch {}
            }
            if ($env:ProgramFiles) { $chromePaths += (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe') }
            if (${env:ProgramFiles(x86)}) { $chromePaths += (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe') }
            if ($env:LOCALAPPDATA) { $chromePaths += (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe') }
            foreach ($p in ($chromePaths | Select-Object -Unique)) {
                if ($p -and (Test-Path -LiteralPath $p)) { return @{ Exe = $p; Args = @('--incognito', '--new-window') } }
            }
            $edgePaths = @()
            if (${env:ProgramFiles(x86)}) { $edgePaths += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') }
            if ($env:ProgramFiles) { $edgePaths += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') }
            foreach ($p in ($edgePaths | Select-Object -Unique)) {
                if ($p -and (Test-Path -LiteralPath $p)) { return @{ Exe = $p; Args = @('--inprivate', '--new-window') } }
            }
            return $null
        }
        $openedUrls = New-Object 'System.Collections.Generic.HashSet[string]'
        $boxEdge = '^[\s│┃┆┇┊┋║┌┐└┘├┤┬┴┼─━═╭╮╰╯|]+|[\s│┃┆┇┊┋║┌┐└┘├┤┬┴┼─━═╭╮╰╯|]+$'
        while (-not $StopEvent.Wait(450)) {
            $lines = [AgyConsoleReader]::ReadVisibleLines()
            if (-not $lines -or $lines.Length -eq 0) { continue }
            for ($i = 0; $i -lt $lines.Length; $i++) {
                $clean = ($lines[$i] -replace $boxEdge, '').Trim()
                $m = [regex]::Match($clean, 'https://accounts\.google\.com/o/oauth2/auth\?[^\s"''<>]+')
                if (-not $m.Success) { continue }
                $url = $m.Value
                for ($j = $i + 1; $j -lt [Math]::Min($lines.Length, $i + 12); $j++) {
                    $next = ($lines[$j] -replace $boxEdge, '').Trim()
                    if ([string]::IsNullOrWhiteSpace($next)) { break }
                    if ($next -match '^(?:waiting|or,|press|paste|enter|ctrl|esc|http://|https://)') { break }
                    if ($next -notmatch '^[A-Za-z0-9\-._~:/?#\[\]@!$&''()*+,;=%]+$') { break }
                    $url += $next
                }
                if ($url.Length -ge 80 -and $openedUrls.Add($url)) {
                    $b = & $findBrowser
                    if ($b) {
                        $argLine = (@($b.Args) + @($url) | ForEach-Object { '"' + ([string]$_).Replace('"', '\"') + '"' }) -join ' '
                        Start-Process -FilePath $b.Exe -ArgumentList $argLine | Out-Null
                    } else {
                        Start-Process -FilePath $url | Out-Null
                    }
                    break
                }
            }
        }
    } catch {}
}).AddArgument($watcherStop)
$watchHandle = $psWatcher.BeginInvoke()

$exitCode = 0
Push-Location -LiteralPath $Cwd
try {
    & $node --no-warnings $worker --temp-home $tempHome
    $exitCode = $LASTEXITCODE
} finally {
    Pop-Location
    $watcherStop.Set()
    try { [void]$psWatcher.EndInvoke($watchHandle) } catch {}
    try { $psWatcher.Dispose(); $rs.Close(); $rs.Dispose(); $watcherStop.Dispose() } catch {}
    try { if (Test-Path -LiteralPath $tempHome) { Remove-Item -LiteralPath $tempHome -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
}

Write-Host ''
Read-Host 'Press Enter to close this window' | Out-Null
exit $exitCode
