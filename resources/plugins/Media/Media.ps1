# Media: facts about images, video and audio, and the ffmpeg the conversions use (epic #243; this part #232),
# shipped with pwshCommander.
#
#   Get-MediaInfo [-LiteralPath] <paths> [-Recurse]: one Media.Info object per media file (folders: the media files
#   in them). Images are read by Windows (WIC, WPF's BitmapDecoder: no dependency); video, audio, and images WIC
#   cannot read, by ffprobe. Without paths it takes $selPaths. A file it cannot read is an error; the rest go on.
#   Get-MediaTool [-Refresh]: ffmpeg and ffprobe (PATH, then winget's Links and Packages folders), their version
#   and encoders; cached for the session. ffmpeg is not shipped (size; GPL builds conflict with our licensing):
#   "Install ffmpeg (winget)" in the palette types the winget line.
#   Convert-MediaItem <paths> -Format jpg|png|tif|bmp|gif|heic|webp|avif [resize, quality…] (#233): images through the
#   bridge's Convert-PcImage (API 1.9: WIC, ffmpeg for WebP/AVIF), by default into the other panel's folder; a
#   summary line, or -PassThru / -WhatIf rows. Video and audio come later (#237).
#
#   "Media info" (media-info; palette, FileSystem) types `Get-MediaInfo $selPaths | Format-List`.

# Extensions by kind (the viewer's list in src/shared/media.ts, plus containers only ffmpeg reads).
$script:MediaImageExtensions = @('png', 'apng', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'avif', 'bmp', 'ico', 'heic', 'heif', 'hif', 'tif', 'tiff', 'jxr', 'wdp', 'dds', 'jxl')
$script:MediaVideoExtensions = @('mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv', 'avi', 'wmv', 'asf', 'flv', 'mpg', 'mpeg', 'm2ts', 'mts', 'ts', 'vob', '3gp', '3g2')
$script:MediaAudioExtensions = @('mp3', 'wav', 'ogg', 'oga', 'opus', 'flac', 'm4a', 'aac', 'weba', 'wma', 'aif', 'aiff', 'ac3', 'mka')
# The line "Install ffmpeg (winget)" types, and the hint errors give.
$script:MediaInstallLine = 'winget install --id Gyan.FFmpeg --exact --source winget'

# ---------------------------------------------------------------- helpers

# The kind of a file by its extension: image, video, audio, or $null.
function Get-MediaKind([string]$Path) {
    $ext = [IO.Path]::GetExtension($Path).TrimStart('.').ToLowerInvariant()
    if ($ext -in $script:MediaImageExtensions) { 'image' }
    elseif ($ext -in $script:MediaVideoExtensions) { 'video' }
    elseif ($ext -in $script:MediaAudioExtensions) { 'audio' }
}

# The text of the error when ffmpeg is needed and missing.
function Get-MediaToolHint {
    "ffmpeg (ffmpeg.exe and ffprobe.exe) is not installed. Install it with: $script:MediaInstallLine (command palette: Install ffmpeg (winget))."
}

# Runs a program with arguments (passed as they are, no quoting games), UTF-8 in and out; returns ExitCode, Output
# and Error.
function Invoke-MediaProcess([string]$FilePath, [string[]]$ArgumentList) {
    $info = [Diagnostics.ProcessStartInfo]::new($FilePath)
    foreach ($a in $ArgumentList) { $info.ArgumentList.Add($a) }
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $info.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
    $process = [Diagnostics.Process]::Start($info)
    try {
        $err = $process.StandardError.ReadToEndAsync()
        $out = $process.StandardOutput.ReadToEnd()
        $process.WaitForExit()
        [pscustomobject]@{ ExitCode = $process.ExitCode; Output = $out; Error = $err.GetAwaiter().GetResult().Trim() }
    } finally { $process.Dispose() }
}

# The full path of ffmpeg.exe or ffprobe.exe: PATH first, then where winget puts it (its Links folder, which a
# session started before the install does not have on PATH, then the package folder itself).
function Find-MediaExecutable([string]$Name) {
    $cmd = Get-Command "$Name.exe" -CommandType Application -ErrorAction Ignore | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    if (-not $env:LOCALAPPDATA) { return }
    $link = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\$Name.exe"
    if (Test-Path -LiteralPath $link -PathType Leaf) { return $link }
    $packages = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
    if (-not (Test-Path -LiteralPath $packages)) { return }
    Get-ChildItem -LiteralPath $packages -Directory -Filter '*FFmpeg*' -ErrorAction Ignore |
        Get-ChildItem -Directory -ErrorAction Ignore |
        ForEach-Object { Join-Path $_.FullName "bin\$Name.exe" } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
}

# Default display sets of the objects, set once per session.
function Initialize-MediaTypeData {
    if ($script:MediaTypeDataReady) { return }
    Update-TypeData -TypeName Media.Info -DefaultDisplayPropertySet Name, Kind, Format, Width, Height, Duration, VideoCodec, AudioCodec -Force
    Update-TypeData -TypeName Media.Tool -DefaultDisplayPropertySet Available, Version, FfmpegPath, FfprobePath -Force
    $script:MediaTypeDataReady = $true
}

# A path as a full path on disk (also from a PSPath such as Microsoft.PowerShell.Core\FileSystem::C:\x).
function Resolve-MediaPath([string]$Path) {
    $provider = $null
    $drive = $null
    $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path, [ref]$provider, [ref]$drive)
    if ($provider.Name -ne 'FileSystem') { throw "Media commands work on files on disk: $Path" }
    $full
}

# A double from ffprobe's text ("25.040000"), or $null.
function ConvertFrom-MediaNumber($Text) {
    $value = 0.0
    if ($null -ne $Text -and [double]::TryParse("$Text", [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$value)) { $value }
}

# A frame rate from ffprobe's "30000/1001", rounded to 3 decimals; $null for "0/0".
function ConvertFrom-MediaRate($Text) {
    if ("$Text" -notmatch '^(\d+)/(\d+)$' -or [long]$Matches[2] -eq 0 -or [long]$Matches[1] -eq 0) { return }
    [math]::Round([double]$Matches[1] / [double]$Matches[2], 3)
}

# A new Media.Info with every property, filled from a hashtable.
function New-MediaInfo([string]$Path, [hashtable]$Values) {
    $item = [ordered]@{
        PSTypeName = 'Media.Info'
        Name = [IO.Path]::GetFileName($Path); Kind = $null; Format = $null
        Width = $null; Height = $null; Duration = $null; FrameRate = $null
        VideoCodec = $null; AudioCodec = $null; Bitrate = $null; Length = ([IO.FileInfo]::new($Path)).Length
        Rotation = 0; Hdr = $false; HasAlpha = $false; PixelFormat = $null; BitsPerPixel = $null; Frames = $null
        AudioChannels = $null; SampleRate = $null; AudioStreams = 0; SubtitleStreams = 0
        HasExif = $null; HasGps = $null; Orientation = $null; ColorTransfer = $null
        Container = $null; Engine = $null; Path = $Path
    }
    foreach ($key in $Values.Keys) { $item[$key] = $Values[$key] }
    [pscustomobject]$item
}

# The first value of WIC metadata queries that is there, or $null.
function Get-MediaQuery($Metadata, [string[]]$Query) {
    if ($Metadata -isnot [Windows.Media.Imaging.BitmapMetadata]) { return }
    foreach ($q in $Query) {
        try {
            $value = $Metadata.GetQuery($q)
            if ($null -ne $value) { return $value }
        } catch { }
    }
}

# Facts about an image, read by Windows (WIC) without decoding its pixels.
function Read-MediaImage([string]$Path) {
    Add-Type -AssemblyName PresentationCore, WindowsBase
    $stream = [IO.File]::OpenRead($Path)
    try {
        $options = [Windows.Media.Imaging.BitmapCreateOptions]'DelayCreation, IgnoreColorProfile, PreservePixelFormat'
        $decoder = [Windows.Media.Imaging.BitmapDecoder]::Create($stream, $options, [Windows.Media.Imaging.BitmapCacheOption]::None)
        $frame = $decoder.Frames[0]
        $format = $frame.Format
        $metadata = $null
        try { $metadata = $frame.Metadata } catch { }
        $alpha = "$format" -in 'Bgra32', 'Pbgra32', 'Rgba64', 'Prgba64', 'Rgba128Float', 'Prgba128Float'
        if (-not $alpha -and $frame.Palette) { $alpha = [bool]($frame.Palette.Colors | Where-Object { $_.A -lt 255 } | Select-Object -First 1) }
        $orientation = Get-MediaQuery $metadata '/app1/ifd/{ushort=274}', '/ifd/{ushort=274}'
        $rotation = if ($orientation) { @{ 3 = 180; 4 = 180; 5 = 90; 6 = 90; 7 = 270; 8 = 270 }[[int]$orientation] }
        New-MediaInfo $Path @{
            Kind = 'image'
            Format = ($decoder.CodecInfo.FriendlyName -replace '\s*Decoder$', '').ToUpperInvariant()
            Width = $frame.PixelWidth; Height = $frame.PixelHeight
            Rotation = [int]$rotation; HasAlpha = $alpha
            PixelFormat = "$format"; BitsPerPixel = $format.BitsPerPixel; Frames = $decoder.Frames.Count
            HasExif = $null -ne (Get-MediaQuery $metadata '/app1/ifd', '/ifd')
            HasGps = $null -ne (Get-MediaQuery $metadata '/app1/ifd/gps', '/ifd/gps')
            Orientation = if ($orientation) { [int]$orientation }
            Container = $decoder.CodecInfo.FriendlyName; Engine = 'WIC'
        }
    } finally { $stream.Dispose() }
}

# Facts about any media file, read by ffprobe. $Kind is what the extension says.
function Read-MediaProbe([string]$Path, [string]$Kind, $Tool) {
    $result = Invoke-MediaProcess $Tool.FfprobePath @('-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-i', $Path)
    if ($result.ExitCode -ne 0) { throw "ffprobe cannot read it: $(($result.Error -split "`r?`n")[-1])" }
    # As a hashtable: tags may hold keys that differ only in case.
    $json = $result.Output | ConvertFrom-Json -AsHashtable
    $format = $json['format']
    $streams = @($json['streams'])
    $video = $streams | Where-Object { $_['codec_type'] -eq 'video' -and -not ($_['disposition'] -and $_['disposition']['attached_pic'] -eq 1) } | Select-Object -First 1
    $audio = @($streams | Where-Object { $_['codec_type'] -eq 'audio' })
    if ($Kind -eq 'video' -and -not $video -and $audio) { $Kind = 'audio' }
    $values = @{
        Kind = $Kind
        Format = [IO.Path]::GetExtension($Path).TrimStart('.').ToUpperInvariant()
        AudioStreams = $audio.Count
        SubtitleStreams = @($streams | Where-Object { $_['codec_type'] -eq 'subtitle' }).Count
        Container = $format['format_name']; Engine = 'ffprobe'
    }
    $bitrate = ConvertFrom-MediaNumber $format['bit_rate']
    if ($null -ne $bitrate) { $values.Bitrate = [long]$bitrate }
    if ($Kind -ne 'image') {
        $seconds = ConvertFrom-MediaNumber $format['duration']
        if ($null -ne $seconds) { $values.Duration = [TimeSpan]::FromMilliseconds([math]::Round($seconds * 1000)) }
    }
    $tags = $format['tags']
    if ($tags) { $values.HasGps = [bool]($tags.Keys | Where-Object { $_ -match '(^|\.)location' } | Select-Object -First 1) }
    if ($video) {
        $values.Width = $video['width']; $values.Height = $video['height']
        $values.VideoCodec = $video['codec_name']; $values.PixelFormat = $video['pix_fmt']
        $values.ColorTransfer = $video['color_transfer']
        $values.Hdr = $video['color_transfer'] -in 'smpte2084', 'arib-std-b67'
        $values.HasAlpha = "$($video['pix_fmt'])" -match '^(yuva|rgba|bgra|argb|abgr|ya\d|gbrap)'
        if ($Kind -eq 'video') {
            $rate = ConvertFrom-MediaRate $video['avg_frame_rate']
            if ($null -eq $rate) { $rate = ConvertFrom-MediaRate $video['r_frame_rate'] }
            $values.FrameRate = $rate
            if ($video['nb_frames']) { $values.Frames = [long]$video['nb_frames'] }
        }
        # ffprobe's rotation is counter-clockwise (display matrix); Rotation is clockwise, as EXIF's.
        $matrix = @($video['side_data_list']) | Where-Object { $_ -and $null -ne $_['rotation'] } | Select-Object -First 1
        if ($matrix) { $values.Rotation = ((-[int]$matrix['rotation']) % 360 + 360) % 360 }
        elseif ($video['tags'] -and $video['tags']['rotate']) { $values.Rotation = ([int]$video['tags']['rotate'] % 360 + 360) % 360 }
    }
    if ($audio) {
        $values.AudioCodec = $audio[0]['codec_name']
        $values.AudioChannels = $audio[0]['channels']
        if ($audio[0]['sample_rate']) { $values.SampleRate = [int]$audio[0]['sample_rate'] }
    }
    New-MediaInfo $Path $values
}

# The media files a path names: the file itself, or a folder's media files (with -Recurse, also below it).
function Get-MediaFile([string]$Path, [switch]$Recurse) {
    $full = Resolve-MediaPath $Path
    if (Test-Path -LiteralPath $full -PathType Container) {
        Get-ChildItem -LiteralPath $full -File -Recurse:$Recurse | Where-Object { Get-MediaKind $_.Name } | ForEach-Object FullName
    } elseif (Test-Path -LiteralPath $full -PathType Leaf) {
        if (-not (Get-MediaKind $full)) { throw "Not a media file: $full" }
        $full
    } else { throw "Not found: $full" }
}

# ---------------------------------------------------------------- commands

<#
.SYNOPSIS
ffmpeg and ffprobe: where they are, their version and encoders.
.DESCRIPTION
Looks on PATH, then in winget's Links and Packages folders. The result is cached for the session; -Refresh looks
again (after installing ffmpeg). Available is false when either is missing; Install is the line that installs it.
HardwareEncoders are the ones this build has (NVENC, QSV, AMF, Media Foundation), not tested against the hardware.
#>
function Get-MediaTool {
    [CmdletBinding()]
    param([switch]$Refresh)
    Initialize-MediaTypeData
    if ($Refresh -or -not $script:MediaTool) {
        $ffmpeg = Find-MediaExecutable ffmpeg
        $ffprobe = Find-MediaExecutable ffprobe
        $version = $null
        $encoders = @()
        if ($ffmpeg) {
            $result = Invoke-MediaProcess $ffmpeg @('-hide_banner', '-version')
            if ($result.Output -match '(?m)^ffmpeg version (\S+)') { $version = $Matches[1] }
            $result = Invoke-MediaProcess $ffmpeg @('-hide_banner', '-encoders')
            $encoders = @(foreach ($line in $result.Output -split "`r?`n") {
                    if ($line -match '^\s[VAS][.A-Z]{5}\s+(\S+)' -and $Matches[1] -ne '=') { $Matches[1] }
                })
        }
        $script:MediaTool = [pscustomobject]@{
            PSTypeName = 'Media.Tool'
            Available = [bool]($ffmpeg -and $ffprobe)
            Version = $version
            FfmpegPath = $ffmpeg
            FfprobePath = $ffprobe
            Encoders = $encoders
            HardwareEncoders = @($encoders -match '_(nvenc|qsv|amf|mf)$')
            Install = $script:MediaInstallLine
        }
    }
    $script:MediaTool
}

# ffmpeg when it is there (looking again once if the cached answer is "missing"), else an error with the hint.
function Confirm-MediaTool {
    $tool = Get-MediaTool
    if (-not $tool.Available) { $tool = Get-MediaTool -Refresh }
    if (-not $tool.Available) { throw (Get-MediaToolHint) }
    $tool
}

<#
.SYNOPSIS
Facts about images, video and audio files.
.DESCRIPTION
One object per media file: Kind (image, video, audio), Format, Width, Height, Duration, FrameRate, VideoCodec,
AudioCodec, Bitrate (bits/s), Length (bytes), Rotation (clockwise degrees to show it upright), Hdr, HasAlpha,
PixelFormat, BitsPerPixel, Frames, AudioChannels, SampleRate, AudioStreams, SubtitleStreams, HasExif, HasGps,
Orientation (EXIF), ColorTransfer, Container, Engine (WIC or ffprobe) and Path. Images are read by Windows; video,
audio and images Windows cannot read need ffmpeg. Folders give their media files (-Recurse: also below them).
Without paths, the selection ($selPaths).
#>
function Get-MediaInfo {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
        [switch]$Recurse
    )
    begin {
        Initialize-MediaTypeData
        $given = $false
    }
    process {
        if ($null -eq $LiteralPath) { return }
        $given = $true
        foreach ($path in $LiteralPath) {
            try { $files = @(Get-MediaFile $path -Recurse:$Recurse) }
            catch { Write-Error -Message $_.Exception.Message -TargetObject $path; continue }
            foreach ($file in $files) {
                $kind = Get-MediaKind $file
                try {
                    $info = $null
                    if ($kind -eq 'image') {
                        try { $info = Read-MediaImage $file }
                        catch {
                            $tool = Get-MediaTool
                            if (-not $tool.Available) { $tool = Get-MediaTool -Refresh }
                            if (-not $tool.Available) { throw "Windows cannot read this image ($($_.Exception.InnerException.Message ?? $_.Exception.Message)), ffmpeg could. $(Get-MediaToolHint)" }
                        }
                    }
                    if (-not $info) { $info = Read-MediaProbe $file $kind (Confirm-MediaTool) }
                    $info
                } catch {
                    Write-Error -Message "$([IO.Path]::GetFileName($file)): $($_.Exception.Message)" -TargetObject $file
                }
            }
        }
    }
    end {
        if ($given) { return }
        $selection = Get-Variable -Name selPaths -Scope Global -ValueOnly -ErrorAction Ignore
        if (-not $selection) { throw 'Get-MediaInfo: give the files (or select them in the panel).' }
        Get-MediaInfo -LiteralPath $selection -Recurse:$Recurse
    }
}

# "1.2 MB" for a byte count.
function Format-MediaSize([long]$Bytes) {
    if ($Bytes -lt 1KB) { return "$Bytes B" }
    if ($Bytes -lt 1MB) { return '{0:0.#} KB' -f ($Bytes / 1KB) }
    if ($Bytes -lt 1GB) { return '{0:0.#} MB' -f ($Bytes / 1MB) }
    '{0:0.##} GB' -f ($Bytes / 1GB)
}

# The folder Convert-MediaItem writes to by default: the other panel's ($target) when it is a folder on disk, else
# $null (next to each source).
function Get-MediaDestination {
    # (Not named $other or $target: the selection variables are AllScope, so a local of that name would be theirs.)
    $panelDir = Get-Variable -Name target -Scope Global -ValueOnly -ErrorAction Ignore
    if (-not $panelDir) { return }
    try { $full = Resolve-MediaPath "$panelDir" } catch { return }
    if (Test-Path -LiteralPath $full -PathType Container) { $full }
}

<#
.SYNOPSIS
Converts images to another format, resized or not.
.DESCRIPTION
Images are turned upright by their EXIF orientation, resized (-Scale 50%, -MaxSide, or -Width/-Height with -Fit
Contain|Cover|Stretch; never larger than they are unless -Upscale), drawn on -Background where the format has no
transparency, and written by Windows (JPEG, PNG, TIFF, BMP, GIF, HEIC) or ffmpeg (WebP, AVIF). EXIF (with GPS), XMP
and the colour profile are kept in JPEG and TIFF unless -StripMetadata; the file's dates are kept. They go to
-Destination, by default the other panel's folder (else next to each image), named by -NamePattern ([N] is the
image's name). A source is never overwritten; an existing target is asked about (-Force: overwritten). Several
images are converted in parallel. -WhatIf lists what would be written, with the sizes. -PassThru returns one object
per image instead of the summary. Without paths, the selection; folders give their images (-Recurse: also below).
#>
function Convert-MediaItem {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
        [Parameter(Mandatory)]
        [ValidateSet('jpg', 'jpeg', 'png', 'tif', 'tiff', 'bmp', 'gif', 'heic', 'webp', 'avif')]
        [string]$Format,
        [ValidateRange(1, 100)]
        [int]$Quality,
        # Percent of the size: 50, or '50%'.
        [string]$Scale,
        [ValidateRange(1, 65535)]
        [int]$MaxSide,
        [ValidateRange(1, 65535)]
        [int]$Width,
        [ValidateRange(1, 65535)]
        [int]$Height,
        [ValidateSet('Contain', 'Cover', 'Stretch')]
        [string]$Fit = 'Contain',
        [switch]$Upscale,
        [string]$Background = '#FFFFFF',
        [switch]$StripMetadata,
        [string]$Destination,
        [string]$NamePattern = '[N]',
        [switch]$Recurse,
        [switch]$Force,
        [switch]$PassThru
    )
    begin {
        $files = [Collections.Generic.List[string]]::new()
        $given = $false
    }
    process {
        if ($null -eq $LiteralPath) { return }
        $given = $true
        foreach ($path in $LiteralPath) {
            try { foreach ($f in Get-MediaFile $path -Recurse:$Recurse) { $files.Add($f) } }
            catch { Write-Error -Message $_.Exception.Message -TargetObject $path }
        }
    }
    end {
        if (-not $given) {
            $selection = Get-Variable -Name selPaths -Scope Global -ValueOnly -ErrorAction Ignore
            if (-not $selection) { throw 'Convert-MediaItem: give the images (or select them in the panel).' }
            foreach ($path in $selection) {
                try { foreach ($f in Get-MediaFile $path -Recurse:$Recurse) { $files.Add($f) } }
                catch { Write-Error -Message $_.Exception.Message -TargetObject $path }
            }
        }
        $images = @($files | Where-Object { (Get-MediaKind $_) -eq 'image' })
        foreach ($notImage in $files | Where-Object { (Get-MediaKind $_) -ne 'image' }) {
            Write-Error -Message "Video and audio are not converted yet: $([IO.Path]::GetFileName($notImage))" -TargetObject $notImage
        }
        if (-not $images) { return }

        $format = @{ jpg = 'Jpeg'; jpeg = 'Jpeg'; png = 'Png'; tif = 'Tiff'; tiff = 'Tiff'; bmp = 'Bmp'; gif = 'Gif'; heic = 'Heic'; webp = 'Webp'; avif = 'Avif' }[$Format.ToLowerInvariant()]
        $tool = if ($format -in 'Webp', 'Avif') { Confirm-MediaTool } else { Get-MediaTool }
        $arguments = @{ LiteralPath = $images; Format = $format; Fit = $Fit; Background = $Background; NamePattern = $NamePattern }
        if ($tool.Available) { $arguments.FfmpegPath = $tool.FfmpegPath }
        if ($Quality) { $arguments.Quality = $Quality }
        if ($Scale) {
            $percent = 0.0
            if (-not [double]::TryParse($Scale.Trim().TrimEnd('%'), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$percent) -or $percent -le 0) {
                throw "Not a scale: $Scale (a percent such as 50 or 50%)."
            }
            $arguments.Scale = $percent
        }
        if ($MaxSide) { $arguments.MaxSide = $MaxSide }
        if ($Width) { $arguments.Width = $Width }
        if ($Height) { $arguments.Height = $Height }
        if ($Upscale) { $arguments.Upscale = $true }
        if ($StripMetadata) { $arguments.StripMetadata = $true }
        if ($Force) { $arguments.Force = $true }
        $folder = if ($Destination) { Resolve-MediaPath $Destination } else { Get-MediaDestination }
        if ($folder) { $arguments.Destination = $folder }

        $results = @(Convert-PcImage @arguments)
        if ($PassThru -or $WhatIfPreference) { return $results }
        $converted = @($results | Where-Object Status -eq 'Converted')
        $skipped = @($results | Where-Object Status -eq 'Skipped')
        if ($converted) {
            $before = ($converted | Measure-Object SourceLength -Sum).Sum
            $after = ($converted | Measure-Object Length -Sum).Sum
            $where = if ($folder) { " in $folder" } else { '' }
            $noun = if ($converted.Count -eq 1) { 'image' } else { 'images' }
            Write-Host "Converted $($converted.Count) $noun to $($format.ToUpperInvariant())$where ($(Format-MediaSize $before) -> $(Format-MediaSize $after))."
        }
        if ($skipped) { Write-Host "Skipped $($skipped.Count) (already there)." }
        foreach ($group in $converted | Where-Object Note | ForEach-Object { $_.Note -split '; ' } | Group-Object) {
            $count = if ($group.Count -gt 1) { " ($($group.Count) images)" } else { '' }
            Write-Host "  $($group.Name)$count"
        }
    }
}

Add-PcCommand media-info { Get-MediaInfo $selPaths | Format-List } -Title 'Media info' -Provider FileSystem
Add-PcCommand media-install-ffmpeg { winget install --id Gyan.FFmpeg --exact --source winget; Get-MediaTool -Refresh } -Title 'Install ffmpeg (winget)'
