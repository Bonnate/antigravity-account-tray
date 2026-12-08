# Generate the Antigravity account switcher tray icon from the Google G logo
# Input: google-logo.webp (or Google__G__logo.svg.webp on the Desktop)
# The ICO is built from Vista+ style embedded PNG entries (multi-resolution 16-256px)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$out = Join-Path $here 'app-icon.ico'

$webpSources = @(
    (Join-Path $here 'google-logo.webp'),
    (Join-Path $env:USERPROFILE 'Desktop\Google__G__logo.svg.webp')
)

$srcWebp = $null
foreach ($p in $webpSources) {
    if (Test-Path $p) { $srcWebp = $p; break }
}

if (-not $srcWebp) { throw "Google G logo WebP file not found." }

# Render a transparent-background PNG with headless Edge
$tmpHtml = Join-Path $here '_temp_logo.html'
$tmpPng  = Join-Path $here '_temp_logo.png'

$html = @"
<!DOCTYPE html>
<html>
<head>
<style>
* { margin: 0; padding: 0; }
html, body { background: rgba(0,0,0,0); width: 256px; height: 256px; overflow: hidden; }
img { width: 256px; height: 256px; display: block; }
</style>
</head>
<body>
<img src="$([System.Uri]::new($srcWebp).AbsoluteUri)" />
</body>
</html>
"@
$html | Set-Content $tmpHtml -Encoding UTF8

$edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
if (-not (Test-Path $edge)) {
    $edge = "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
}
if (-not (Test-Path $edge)) { throw "Microsoft Edge executable not found." }

& $edge --headless --disable-gpu --default-background-color=00000000 --hide-scrollbars --window-size=256,256 "--screenshot=$tmpPng" "$([System.Uri]::new($tmpHtml).AbsoluteUri)" | Out-Null

if (-not (Test-Path $tmpPng)) { throw "PNG rendering failed." }

$srcImg = [System.Drawing.Bitmap]::FromFile($tmpPng)

# Assemble the ICO: ICONDIR + embedded PNG entries (16, 20, 24, 32, 40, 48, 64, 128, 256)
$sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
$pngs = @()

foreach ($s in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.DrawImage($srcImg, 0, 0, $s, $s)
    $g.Dispose()

    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngs += @(, $ms.ToArray())
    $ms.Dispose()
    $bmp.Dispose()
}
$srcImg.Dispose()
Remove-Item $tmpHtml, $tmpPng -Force -ErrorAction SilentlyContinue

$fs = [System.IO.File]::Create($out)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([uint16]0)
$bw.Write([uint16]1)
$bw.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count

for ($i = 0; $i -lt $sizes.Count; $i++) {
    $s = $sizes[$i]
    $len = $pngs[$i].Length
    $wByte = if ($s -ge 256) { [byte]0 } else { [byte]$s }
    $hByte = if ($s -ge 256) { [byte]0 } else { [byte]$s }
    $bw.Write($wByte)
    $bw.Write($hByte)
    $bw.Write([byte]0)
    $bw.Write([byte]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]32)
    $bw.Write([uint32]$len)
    $bw.Write([uint32]$offset)
    $offset += $len
}

foreach ($p in $pngs) {
    $bw.Write($p)
}
$bw.Close()
$fs.Close()
Write-Host "Icon created: $out"
