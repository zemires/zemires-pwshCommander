# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Renders the zemires mark (src/renderer/src/design-system/assets/zemires_icon.svg, cyan variant)
# into resources/icon.ico (16-256 px, PNG entries) and resources/icon.png (512 px).
# The shapes are simple, so they are drawn directly instead of needing an SVG rasterizer.
# Run after changing the mark:  pwsh scripts/make-icon.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$out = Join-Path $PSScriptRoot '..\resources'
New-Item -ItemType Directory -Force $out | Out-Null

function New-IconBitmap([int]$size) {
    $bmp = [System.Drawing.Bitmap]::new($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $g.PixelOffsetMode = 'HighQuality'
    $g.Clear([System.Drawing.Color]::Transparent)
    $k = $size / 58.0 # SVG viewBox is 58 x 58

    # Rounded square: x/y 2.23, 53.54 wide, radius 10.67, #e2e0df
    $x = 2.23 * $k; $w = 53.54 * $k; $d = 2 * 10.67 * $k
    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $path.AddArc($x, $x, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $x, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $x + $w - $d, $d, $d, 0, 90)
    $path.AddArc($x, $x + $w - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $g.FillPath([System.Drawing.SolidBrush]::new([System.Drawing.ColorTranslator]::FromHtml('#e2e0df')), $path)

    function Circle($cx, $cy, $r, $hex) {
        $g.FillEllipse([System.Drawing.SolidBrush]::new([System.Drawing.ColorTranslator]::FromHtml($hex)), ($cx - $r) * $k, ($cy - $r) * $k, 2 * $r * $k, 2 * $r * $k)
    }
    Circle 29 29 20.08 '#1d1714'
    Circle 33.69 29 9.48 '#00b6f1'
    $g.Dispose()
    $bmp
}

function Get-PngBytes([System.Drawing.Bitmap]$bmp) {
    $ms = [System.IO.MemoryStream]::new()
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $ms.ToArray()
}

# .ico container: ICONDIR, one ICONDIRENTRY per size, then the PNG images (Vista+ format).
$sizes = 16, 20, 24, 32, 40, 48, 64, 128, 256
$images = [System.Collections.Generic.List[byte[]]]::new()
foreach ($s in $sizes) { $images.Add((Get-PngBytes (New-IconBitmap $s))) }
$ms = [System.IO.MemoryStream]::new()
$bw = [System.IO.BinaryWriter]::new($ms)
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $s = $sizes[$i]
    $bw.Write([byte]($s % 256)); $bw.Write([byte]($s % 256)) # 256 is stored as 0
    $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([uint16]1); $bw.Write([uint16]32)
    $bw.Write([uint32]$images[$i].Length); $bw.Write([uint32]$offset)
    $offset += $images[$i].Length
}
foreach ($img in $images) { $bw.Write($img) }
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $out 'icon.ico'), $ms.ToArray())
[System.IO.File]::WriteAllBytes((Join-Path $out 'icon.png'), (Get-PngBytes (New-IconBitmap 512)))
"Wrote $(Join-Path $out 'icon.ico') and icon.png"
