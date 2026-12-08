param (
    [string]$RootDir = (Resolve-Path "$PSScriptRoot\..").Path
)

Add-Type -AssemblyName System.Drawing

$buildDir = Join-Path $RootDir "build"
$appxDir = Join-Path $buildDir "appx"

if (-not (Test-Path $buildDir)) { New-Item -ItemType Directory -Path $buildDir -Force | Out-Null }
if (-not (Test-Path $appxDir)) { New-Item -ItemType Directory -Path $appxDir -Force | Out-Null }

function Create-RoundedRectanglePath {
    param(
        [System.Drawing.RectangleF]$rect,
        [float]$radius
    )
    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $diameter = $radius * 2.0

    $arc = [System.Drawing.RectangleF]::new($rect.X, $rect.Y, $diameter, $diameter)
    $path.AddArc($arc, 180, 90)

    $arc.X = $rect.Right - $diameter
    $path.AddArc($arc, 270, 90)

    $arc.Y = $rect.Bottom - $diameter
    $path.AddArc($arc, 0, 90)

    $arc.X = $rect.Left
    $path.AddArc($arc, 90, 90)

    $path.CloseFigure()
    return $path
}

function Render-WinAtmoIcon {
    param (
        [int]$size
    )

    $bmp = [System.Drawing.Bitmap]::new($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    # Match in-app .brand-logo-icon: rounded square with 135deg sky (#38bdf8) -> emerald (#10b981) gradient
    $pad = [float]($size * 0.04)
    $boxSize = [float]($size - ($pad * 2.0))
    $rect = [System.Drawing.RectangleF]::new($pad, $pad, $boxSize, $boxSize)
    $radius = [float]($size * 0.21)
    $bgPath = Create-RoundedRectanglePath -rect $rect -radius $radius

    $pt1 = [System.Drawing.PointF]::new($pad, $pad)
    $pt2 = [System.Drawing.PointF]::new([float]($pad + $boxSize), [float]($pad + $boxSize))
    $gradBrush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
        $pt1,
        $pt2,
        [System.Drawing.Color]::FromArgb(255, 56, 189, 248),
        [System.Drawing.Color]::FromArgb(255, 16, 185, 129)
    )
    $g.FillPath($gradBrush, $bgPath)
    $gradBrush.Dispose()
    $bgPath.Dispose()

    # Exact Lucide CloudSun 24x24 geometry centered inside the rounded square
    $iconBox = [float]($size * 0.64)
    $u = [float]($iconBox / 24.0)
    $ox = [float](($size - $iconBox) / 2.0)
    $oy = [float](($size - $iconBox) / 2.0)

    $penWidth = [float][Math]::Max(1.35, 2.1 * $u)
    $pen = [System.Drawing.Pen]::new([System.Drawing.Color]::White, $penWidth)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

    # Sun rays
    $g.DrawLine($pen, [float]($ox + 12.0 * $u), [float]($oy + 2.0 * $u), [float]($ox + 12.0 * $u), [float]($oy + 4.0 * $u))
    $g.DrawLine($pen, [float]($ox + 4.93 * $u), [float]($oy + 4.93 * $u), [float]($ox + 6.34 * $u), [float]($oy + 6.34 * $u))
    $g.DrawLine($pen, [float]($ox + 20.0 * $u), [float]($oy + 12.0 * $u), [float]($ox + 22.0 * $u), [float]($oy + 12.0 * $u))
    $g.DrawLine($pen, [float]($ox + 19.07 * $u), [float]($oy + 4.93 * $u), [float]($ox + 17.66 * $u), [float]($oy + 6.34 * $u))

    # Sun arc: M15.947 12.65a4 4 0 0 0-5.925-4.128
    $sunRect = [System.Drawing.RectangleF]::new(
        [float]($ox + 8.0 * $u),
        [float]($oy + 8.0 * $u),
        [float](8.0 * $u),
        [float](8.0 * $u)
    )
    $g.DrawArc($pen, $sunRect, [float]240.38, [float]128.97)

    # Cloud outline: M13 22H7a5 5 0 1 1 4.9-6H13a3 3 0 0 1 0 6Z
    $cloudPath = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $leftArcRect = [System.Drawing.RectangleF]::new(
        [float]($ox + 2.0 * $u),
        [float]($oy + 12.0 * $u),
        [float](10.0 * $u),
        [float](10.0 * $u)
    )
    $cloudPath.AddArc($leftArcRect, [float]90.0, [float]258.47)
    $cloudPath.AddLine(
        [float]($ox + 11.9 * $u),
        [float]($oy + 16.0 * $u),
        [float]($ox + 13.0 * $u),
        [float]($oy + 16.0 * $u)
    )
    $rightArcRect = [System.Drawing.RectangleF]::new(
        [float]($ox + 10.0 * $u),
        [float]($oy + 16.0 * $u),
        [float](6.0 * $u),
        [float](6.0 * $u)
    )
    $cloudPath.AddArc($rightArcRect, [float]270.0, [float]180.0)
    $cloudPath.CloseFigure()
    $g.DrawPath($pen, $cloudPath)

    $cloudPath.Dispose()
    $pen.Dispose()
    $g.Dispose()
    return $bmp
}

function Render-WideLogo {
    param (
        [int]$width = 310,
        [int]$height = 150
    )

    $bmp = [System.Drawing.Bitmap]::new($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.Clear([System.Drawing.Color]::Transparent)

    # Left tile icon: 130x130
    $icon130 = Render-WinAtmoIcon -size 130
    $g.DrawImage($icon130, 10, 10, 130, 130)
    $icon130.Dispose()

    # Text: winAtmo
    $titleFont = [System.Drawing.Font]::new("Segoe UI", 26, [System.Drawing.FontStyle]::Bold)
    $titleBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::White)
    $g.DrawString("winAtmo", $titleFont, $titleBrush, 148, 38)
    $titleFont.Dispose()
    $titleBrush.Dispose()

    # Subtitle: Weather Station
    $subFont = [System.Drawing.Font]::new("Segoe UI", 12, [System.Drawing.FontStyle]::Regular)
    $subBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(200, 224, 242, 254))
    $g.DrawString("Weather Station", $subFont, $subBrush, 150, 78)
    $subFont.Dispose()
    $subBrush.Dispose()

    $g.Dispose()
    return $bmp
}

function Write-IcoFile {
    param (
        [string]$outputPath,
        [System.Drawing.Bitmap[]]$bitmaps
    )

    $msList = [System.Collections.Generic.List[System.IO.MemoryStream]]::new()
    foreach ($b in $bitmaps) {
        $ms = [System.IO.MemoryStream]::new()
        $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $msList.Add($ms)
    }

    $count = $bitmaps.Count
    $headerSize = 6
    $dirEntrySize = 16
    $dataOffset = $headerSize + ($dirEntrySize * $count)

    $fs = [System.IO.File]::Create($outputPath)
    $bw = [System.IO.BinaryWriter]::new($fs)

    # Header
    $bw.Write([uint16]0) # Reserved
    $bw.Write([uint16]1) # Type (1 = ICO)
    $bw.Write([uint16]$count) # Count

    # Directory Entries
    for ($i = 0; $i -lt $count; $i++) {
        $b = $bitmaps[$i]
        $ms = $msList[$i]
        $w = if ($b.Width -ge 256) { [byte]0 } else { [byte]$b.Width }
        $h = if ($b.Height -ge 256) { [byte]0 } else { [byte]$b.Height }

        $bw.Write([byte]$w)
        $bw.Write([byte]$h)
        $bw.Write([byte]0)   # Color count
        $bw.Write([byte]0)   # Reserved
        $bw.Write([uint16]1) # Color planes
        $bw.Write([uint16]32)# Bits per pixel
        $bw.Write([uint32]$ms.Length) # Size of image data
        $bw.Write([uint32]$dataOffset) # Offset

        $dataOffset += $ms.Length
    }

    # Image byte data
    for ($i = 0; $i -lt $count; $i++) {
        $ms = $msList[$i]
        $bytes = $ms.ToArray()
        $bw.Write($bytes, 0, $bytes.Length)
        $ms.Dispose()
    }

    $bw.Flush()
    $bw.Close()
    $fs.Close()
}

Write-Host "Rendering Master Icon (512x512)..."
$icon512 = Render-WinAtmoIcon -size 512
$icon512.Save((Join-Path $buildDir "icon.png"), [System.Drawing.Imaging.ImageFormat]::Png)

Write-Host "Rendering Store Listing App Tiles (300x300, 71x71, 358x358)..."
$tile300 = Render-WinAtmoIcon -size 300
$tile300.Save((Join-Path $buildDir "StoreTile300x300.png"), [System.Drawing.Imaging.ImageFormat]::Png)

$tile71 = Render-WinAtmoIcon -size 71
$tile71.Save((Join-Path $buildDir "StoreTile71x71.png"), [System.Drawing.Imaging.ImageFormat]::Png)

$tile358 = Render-WinAtmoIcon -size 358
$tile358.Save((Join-Path $buildDir "StoreTile358x358.png"), [System.Drawing.Imaging.ImageFormat]::Png)

Write-Host "Rendering Windows Store Assets in build/appx/..."
$storeLogo = Render-WinAtmoIcon -size 50
$storeLogo.Save((Join-Path $appxDir "StoreLogo.png"), [System.Drawing.Imaging.ImageFormat]::Png)

$square44 = Render-WinAtmoIcon -size 44
$square44.Save((Join-Path $appxDir "Square44x44Logo.png"), [System.Drawing.Imaging.ImageFormat]::Png)

$square150 = Render-WinAtmoIcon -size 150
$square150.Save((Join-Path $appxDir "Square150x150Logo.png"), [System.Drawing.Imaging.ImageFormat]::Png)

$wide = Render-WideLogo -width 310 -height 150
$wide.Save((Join-Path $appxDir "Wide310x150Logo.png"), [System.Drawing.Imaging.ImageFormat]::Png)

Write-Host "Rendering Multi-Resolution icon.ico..."
$icon256 = Render-WinAtmoIcon -size 256
$icon64 = Render-WinAtmoIcon -size 64
$icon48 = Render-WinAtmoIcon -size 48
$icon32 = Render-WinAtmoIcon -size 32
$icon24 = Render-WinAtmoIcon -size 24
$icon16 = Render-WinAtmoIcon -size 16
Write-IcoFile -outputPath (Join-Path $buildDir "icon.ico") -bitmaps @($icon256, $icon64, $icon48, $icon32, $icon24, $icon16)

$icon512.Dispose()
$tile300.Dispose()
$tile71.Dispose()
$tile358.Dispose()
$storeLogo.Dispose()
$square44.Dispose()
$square150.Dispose()
$wide.Dispose()
$icon256.Dispose()
$icon64.Dispose()
$icon48.Dispose()
$icon32.Dispose()
$icon24.Dispose()
$icon16.Dispose()

Write-Host "All Microsoft Store & Windows icon assets generated successfully!" -ForegroundColor Green
