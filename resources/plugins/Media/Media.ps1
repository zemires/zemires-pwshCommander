# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Media: facts about images, video and audio, and the ffmpeg the conversions use (epic #243; this part #232),
# shipped with pwshCommander.
#
#   Get-MediaInfo [-LiteralPath] <paths> [-Recurse] [-Force]: one Media.Info object per media file (folders: the media files
#   in them). Images are read by Windows (WIC, WPF's BitmapDecoder: no dependency); video, audio, and images WIC
#   cannot read, by ffprobe. Without paths it takes $selPaths. A file it cannot read is an error; the rest go on.
#   Online-only cloud files are skipped with a warning; -Force downloads them (#268: the readers Read-MediaImage and
#   Get-MediaProbe refuse them without -Force; the columns never pass it, commands that need the content always do).
#   Get-MediaTool [-Refresh]: ffmpeg and ffprobe (PATH, then winget's Links and Packages folders), their version
#   and encoders; cached for the session. ffmpeg is not shipped (size; GPL builds conflict with our licensing):
#   "Install ffmpeg (winget)" in the palette types the winget line.
#   Convert-MediaItem <paths> -Format jpg|png|tif|bmp|gif|heic|webp|avif [resize, quality…] (#233): images through the
#   bridge's Convert-PcImage (API 1.9: WIC, ffmpeg for WebP/AVIF), by default next to each source; a
#   summary line, or -PassThru / -WhatIf rows.
#   Convert-MediaItem <paths> -Format mp4|mkv|webm|mov|mp3|m4a|opus|flac|wav [-VideoCodec, -Crf, -Fps, cuts…] (#237):
#   New-MediaPlan probes each file and chooses ffmpeg's options (copy what the container takes, else encode; HDR,
#   subtitles, cover art), the bridge's Invoke-PcFfmpeg (API 1.10) runs them one after another with progress.
#   Resize-MediaItem <paths> -Scale|-MaxSide|-Width/-Height and Compress-MediaItem <paths> [-Quality|-TargetSize|
#   -Palette] (#234): images in their own format (Convert-PcImage once per format; API 1.11: -TargetSize,
#   -Optimize, -Palette, -SkipLarger), named name_1920.jpg, name_q75.jpg…
#   -ReplaceOriginal on all three (#235): the result takes the original's place, the original goes to the Recycle
#   Bin (the bridge's -ReplaceOriginal, API 1.12: verified, smaller, never on drives without a Recycle Bin).
#   -AsJob on all three (#236): the same command in a thread job, which loads this file again (Start-MediaJob).
#   Resize-MediaItem and Compress-MediaItem take videos too (#238): the same container and codec, Light/Medium/Strong as a
#   CRF per codec, -Fps, -MaxBitrate, -TargetSize (Get-MediaTargetKbps; two passes for h264 and vp9 through the
#   bridge's Invoke-PcFfmpeg -FirstPass, API 1.13), nothing written that is not smaller (-SkipLarger).
#   Presets (#239): -Preset 'Name' on all three applies a named preset's values to the parameters not given (shipped:
#   $MediaShippedPresets; the user's: media-presets.psd1, Get-MediaPresetFile); Get-MediaPreset, Save-MediaPreset,
#   Remove-MediaPreset. The encoder's speed is -Speed. A video to gif or webp is an animation (New-MediaAnimationPlan).
#   Columns (#240): Resolution, Duration, Codec and FPS (Register-PcColumn -Folder, up to 6 of them since API 1.14) in
#   folders that folder tests tag media-visual, media-av or media-video; facts cached for the process (Get-MediaColumnInfo,
#   ffprobe 6 at a time). The describer media-ffprobe gives the explain viewer ffprobe's facts (Get-MediaExplainFacts,
#   explain-media.md).
#   The agent (#241): agent.md (plugin API 1.15) gives it these commands and how to choose ("Ask the agent…" in the
#   item menu sends the selection).
#   Extras (#242): Remove-MediaMetadata (JPEG, PNG, WebP through the bridge's Edit-PcImageMetadata, API 1.16: no
#   re-encode; video and audio: streams copied without tags and data tracks), Set-MediaOrientation (JPEG by its EXIF
#   orientation flag, video by its rotation flag, other images through Convert-PcImage -Rotate -Flip; mirrored video
#   encoded again), Export-MediaAudio (a video's first audio track into the format that takes it as it is). Item menu:
#   Rotate ▸ (in place), Remove metadata, Extract audio.
#   New files go next to the originals unless -Destination says otherwise; the dialogs offer the same folder, a
#   subfolder or the other panel, and remember the choice for the session.
#
#   "Media info" (media-info; palette, FileSystem) types `Get-MediaInfo $selPaths | Format-List`.
#   Resize ▸ and Reduce size ▸ in the item menu of images (Add-PcMenuItem -Menu, API 1.11), and the same in the
#   palette (media-resize-*, media-reduce-*), type the command with no dialog.
#   Convert…, Resize ▸ Custom… and Reduce size ▸ Custom… (#236) open Show-PcDialog forms (Show-MediaDialog) whose
#   preview runs the command with -WhatIf (the first image really encoded, to a temporary folder) and whose OK types
#   it; Shift+Enter types it with -AsJob.

# The plugin's folder, for the jobs (which load this file again, where there is no $PcPlugin).
if ($PcPlugin) { $script:MediaDir = $PcPlugin.Dir }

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
    Update-TypeData -TypeName Media.Info -DefaultDisplayPropertySet Name, Kind, Format, Width, Height, Duration, VideoCodec, AudioCodec -Force -WhatIf:$false
    Update-TypeData -TypeName Media.Tool -DefaultDisplayPropertySet Available, Version, FfmpegPath, FfprobePath -Force -WhatIf:$false
    Update-TypeData -TypeName Media.Preset -DefaultDisplayPropertySet Name, Source, For, Settings -Force -WhatIf:$false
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

# Whether reading a file would download it: an online-only file of a cloud folder (OneDrive…), by its attributes.
function Test-MediaOnlineOnly([IO.FileInfo]$File) {
    $File.Exists -and [PwshCommander.Bridge.CloudFiles]::NeedsDownload([int]$File.Attributes)
}

# Throws for an online-only file: what every reader of content does first without -Force (#268).
function Assert-MediaLocal([string]$Path) {
    if (Test-MediaOnlineOnly $Path) { throw 'It is online-only: reading it would download it (-Force does).' }
}

# Facts about an image, read by Windows (WIC) without decoding its pixels. -Force: also an online-only file.
function Read-MediaImage([string]$Path, [switch]$Force) {
    if (-not $Force) { Assert-MediaLocal $Path }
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

# ffprobe's view of a file (format and streams) as a hashtable: tags may hold keys that differ only in case.
# -Force: also of an online-only file.
function Get-MediaProbe([string]$Path, $Tool, [switch]$Force) {
    if (-not $Force) { Assert-MediaLocal $Path }
    $result = Invoke-MediaProcess $Tool.FfprobePath @('-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-i', $Path)
    if ($result.ExitCode -ne 0) { throw "ffprobe cannot read it: $(($result.Error -split "`r?`n")[-1])" }
    $result.Output | ConvertFrom-Json -AsHashtable
}

# The main video stream of a probe (not a cover picture), or $null.
function Get-MediaVideoStream($Json) {
    @($Json['streams']) | Where-Object { $_['codec_type'] -eq 'video' -and -not ($_['disposition'] -and $_['disposition']['attached_pic'] -eq 1) } | Select-Object -First 1
}

# Facts about any media file, read by ffprobe. $Kind is what the extension says; $Json a probe already read.
# -Force: also about an online-only file.
function Read-MediaProbe([string]$Path, [string]$Kind, $Tool, $Json, [switch]$Force) {
    $json = if ($Json) { $Json } else { Get-MediaProbe $Path $Tool -Force:$Force }
    $format = $json['format']
    $streams = @($json['streams'])
    $video = Get-MediaVideoStream $json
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
Files of a cloud folder (OneDrive…) that are online-only are skipped, and a warning says how many: reading one
downloads it. -Force reads them too.
.EXAMPLE
Get-MediaInfo D:\OneDrive\Photos -Recurse -Force
Also the online-only files, which are downloaded.
#>
function Get-MediaInfo {
    [CmdletBinding()]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
        [switch]$Recurse,
        # Also reads online-only files of a cloud folder, which downloads them.
        [switch]$Force
    )
    begin {
        Initialize-MediaTypeData
        $given = $false
        $skipped = 0
    }
    process {
        if ($null -eq $LiteralPath) { return }
        $given = $true
        foreach ($path in $LiteralPath) {
            try { $files = @(Get-MediaFile $path -Recurse:$Recurse) }
            catch { Write-Error -Message $_.Exception.Message -TargetObject $path; continue }
            foreach ($file in $files) {
                if (-not $Force -and (Test-MediaOnlineOnly $file)) { $skipped++; continue }
                $kind = Get-MediaKind $file
                try {
                    $info = $null
                    if ($kind -eq 'image') {
                        try { $info = Read-MediaImage $file -Force:$Force }
                        catch {
                            $tool = Get-MediaTool
                            if (-not $tool.Available) { $tool = Get-MediaTool -Refresh }
                            if (-not $tool.Available) { throw "Windows cannot read this image ($($_.Exception.InnerException.Message ?? $_.Exception.Message)), ffmpeg could. $(Get-MediaToolHint)" }
                        }
                    }
                    if (-not $info) { $info = Read-MediaProbe $file $kind (Confirm-MediaTool) -Force:$Force }
                    # Read on purpose: the columns show it too, without reading it again.
                    if ($Force) { (Get-MediaColumnCache)[(Get-MediaColumnKey $file)] = $info }
                    $info
                } catch {
                    Write-Error -Message "$([IO.Path]::GetFileName($file)): $($_.Exception.Message)" -TargetObject $file
                }
            }
        }
    }
    end {
        if ($skipped) { Write-Warning "Skipped $skipped online-only $(if ($skipped -eq 1) { 'file (use -Force to download it)' } else { 'files (use -Force to download them)' })." }
        if ($given) { return }
        $selection = Get-Variable -Name selPaths -Scope Global -ValueOnly -ErrorAction Ignore
        if (-not $selection) { throw 'Get-MediaInfo: give the files (or select them in the panel).' }
        Get-MediaInfo -LiteralPath $selection -Recurse:$Recurse -Force:$Force
    }
}

# "1.2 MB" for a byte count.
function Format-MediaSize([long]$Bytes) {
    if ($Bytes -lt 1KB) { return "$Bytes B" }
    if ($Bytes -lt 1MB) { return '{0:0.#} KB' -f ($Bytes / 1KB) }
    if ($Bytes -lt 1GB) { return '{0:0.#} MB' -f ($Bytes / 1MB) }
    '{0:0.##} GB' -f ($Bytes / 1GB)
}

# The other panel's folder ($target) when it is a folder on disk, else $null: the dialogs' "Other panel".
function Get-MediaDestination {
    # (Not named $other or $target: the selection variables are AllScope, so a local of that name would be theirs.)
    $panelDir = Get-Variable -Name target -Scope Global -ValueOnly -ErrorAction Ignore
    if (-not $panelDir) { return }
    try { $full = Resolve-MediaPath "$panelDir" } catch { return }
    if (Test-Path -LiteralPath $full -PathType Container) { $full }
}

# ---------------------------------------------------------------- video and audio (#237)

# What each target container holds ('*': anything), its default codecs, how text subtitles go in (picture subtitles
# only into mkv), and whether it keeps cover art.
$script:MediaContainers = @{
    mp4  = @{ Kind = 'video'; Video = @('h264', 'hevc', 'av1', 'mpeg4'); Audio = @('aac', 'mp3', 'ac3', 'eac3', 'alac'); Subtitles = 'mov_text'; VideoCodec = 'h264'; AudioCodec = 'aac' }
    mov  = @{ Kind = 'video'; Video = @('h264', 'hevc', 'mpeg4', 'prores', 'mjpeg'); Audio = @('aac', 'alac', 'mp3', 'pcm_s16le', 'pcm_s24le'); Subtitles = 'mov_text'; VideoCodec = 'h264'; AudioCodec = 'aac' }
    mkv  = @{ Kind = 'video'; Video = '*'; Audio = '*'; Subtitles = 'copy'; VideoCodec = 'h264'; AudioCodec = 'aac' }
    webm = @{ Kind = 'video'; Video = @('vp8', 'vp9', 'av1'); Audio = @('opus', 'vorbis'); Subtitles = 'webvtt'; VideoCodec = 'vp9'; AudioCodec = 'opus' }
    mp3  = @{ Kind = 'audio'; Audio = @('mp3'); AudioCodec = 'mp3'; Cover = $true }
    m4a  = @{ Kind = 'audio'; Audio = @('aac', 'alac'); AudioCodec = 'aac'; Cover = $true }
    opus = @{ Kind = 'audio'; Audio = @('opus'); AudioCodec = 'opus'; Cover = $false }
    flac = @{ Kind = 'audio'; Audio = @('flac'); AudioCodec = 'flac'; Cover = $true }
    wav  = @{ Kind = 'audio'; Audio = @('pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_u8'); AudioCodec = 'pcm'; Cover = $false }
}
$script:MediaTextSubtitles = @('subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text')
# Hardware encoders tried once per session (encoder name → works).
$script:MediaHardwareTested = @{}

# A time from -Start/-End: seconds (90, 12.5), m:ss or h:mm:ss(.fff).
function ConvertTo-MediaTime([string]$Text, [string]$Name) {
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $seconds = 0.0
    if ([double]::TryParse($Text.Trim(), [Globalization.NumberStyles]::Float, $culture, [ref]$seconds) -and $seconds -ge 0) {
        return [TimeSpan]::FromSeconds($seconds)
    }
    $parts = $Text.Trim() -split ':'
    if ($parts.Count -in 2, 3) {
        $total = 0.0
        foreach ($part in $parts) {
            $value = 0.0
            if (-not [double]::TryParse($part, [Globalization.NumberStyles]::Float, $culture, [ref]$value) -or $value -lt 0) { $total = -1; break }
            $total = $total * 60 + $value
        }
        if ($total -ge 0) { return [TimeSpan]::FromSeconds($total) }
    }
    throw "Not a time for -${Name}: $Text (seconds, m:ss or h:mm:ss)."
}

# Seconds as ffmpeg reads them, whatever the culture.
function Format-MediaSeconds([TimeSpan]$Time) { $Time.TotalSeconds.ToString('0.###', [Globalization.CultureInfo]::InvariantCulture) }

# Whether this ffmpeg has a filter (zscale for HDR tone mapping); the list is read once per session.
function Test-MediaFilter($Tool, [string]$Name) {
    if (-not $script:MediaFilters -or $script:MediaFiltersOf -ne $Tool.FfmpegPath) {
        $result = Invoke-MediaProcess $Tool.FfmpegPath @('-hide_banner', '-filters')
        $script:MediaFilters = @(foreach ($line in $result.Output -split "`r?`n") { if ($line -match '^\s\S{3}\s+(\S+)\s+\S+->\S+') { $Matches[1] } })
        $script:MediaFiltersOf = $Tool.FfmpegPath
    }
    $Name -in $script:MediaFilters
}

# The hardware family (nvenc, qsv, amf) that encodes $Codec here, or $null for software. A family counts only when
# ffmpeg has its encoder and a short test encode works (drivers, GPU), once per session. -Hardware nvenc|qsv|amf that
# does not work is an error; auto falls back to software.
function Find-MediaHardware($Tool, [string]$Codec, [string]$Hardware) {
    if (-not $Hardware -or $Hardware -eq 'none') { return }
    $families = if ($Hardware -eq 'auto') { 'nvenc', 'qsv', 'amf' } else { @($Hardware) }
    foreach ($family in $families) {
        $encoder = "${Codec}_$family"
        if ($encoder -notin $Tool.Encoders) { continue }
        if (-not $script:MediaHardwareTested.ContainsKey($encoder)) {
            $test = Invoke-MediaProcess $Tool.FfmpegPath @('-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x240:r=25:d=0.2', '-c:v', $encoder, '-f', 'null', '-')
            $script:MediaHardwareTested[$encoder] = $test.ExitCode -eq 0
        }
        if ($script:MediaHardwareTested[$encoder]) { return $family }
    }
    if ($Hardware -ne 'auto') { throw "No working $Hardware encoder for $Codec on this computer (driver, GPU, or ffmpeg build)." }
}

# The output options and a label for encoding video stream 0 as $Codec. $TenBit keeps 10 bits (HDR).
# -Speed slow|medium|fast is the encoder's preset. -Kbps encodes to that average bitrate instead of a quality (-TargetSize); with -Pass 1|2 and -PassLog as one of two
# passes (libx264, libvpx-vp9). -MaxKbps caps the bitrate of a quality encode (-MaxBitrate).
function Get-MediaVideoEncoder($Tool, [string]$Codec, [string]$Family, [int]$Crf, [string]$Speed, [bool]$TenBit, [int]$Kbps, [int]$Pass, [string]$PassLog, [int]$MaxKbps) {
    if (-not $Speed) { $Speed = 'medium' }
    $quality = if ($Crf) { $Crf } else { @{ h264 = 23; hevc = 28; av1 = 35; vp9 = 32 }[$Codec] }
    $rate = "${Kbps}k"
    $cap = @(if ($MaxKbps) { '-maxrate', "${MaxKbps}k", '-bufsize', "$(2 * $MaxKbps)k" })
    if ($Family) {
        $encoder = "${Codec}_$Family"
        $pixels = if ($TenBit -and $Codec -ne 'h264') { 'p010le' } elseif ($Family -eq 'nvenc') { 'yuv420p' } else { 'nv12' }
        $levels = @{ nvenc = @{ slow = 'p7'; medium = 'p5'; fast = 'p2' }[$Speed]; amf = @{ slow = 'quality'; medium = 'balanced'; fast = 'speed' }[$Speed] }
        $options = if ($Kbps) {
            switch ($Family) {
                'nvenc' { '-preset', $levels.nvenc, '-rc', 'vbr', '-b:v', $rate }
                'qsv' { '-preset', $Speed, '-b:v', $rate }
                'amf' { '-quality', $levels.amf, '-rc', 'vbr_peak', '-b:v', $rate }
            }
        } else {
            switch ($Family) {
                'nvenc' { '-preset', $levels.nvenc, '-rc', 'vbr', '-cq', "$quality", '-b:v', '0' }
                'qsv' { '-preset', $Speed, '-global_quality', "$quality" }
                'amf' { '-quality', $levels.amf, '-rc', 'cqp', '-qp_i', "$quality", '-qp_p', "$quality" }
            }
        }
        $label = if ($Kbps) { "$Codec ($encoder $rate)" } else { "$Codec ($encoder q $quality)" }
        return @{ Arguments = @('-c:v', $encoder) + @($options) + $cap + @('-pix_fmt', $pixels); Label = $label }
    }
    $pixels = if ($TenBit -and $Codec -ne 'h264') { 'yuv420p10le' } else { 'yuv420p' }
    $passes = @(if ($Kbps -and $Pass) { '-pass', "$Pass", '-passlogfile', $PassLog })
    # The bitrate of a quality encode: none (0), or -MaxBitrate as the ceiling (libvpx and libaom take it as -b:v).
    $ceiling = if ($MaxKbps) { "${MaxKbps}k" } else { '0' }
    $svt = 'libsvtav1' -in $Tool.Encoders
    $encoder, $options = switch ($Codec) {
        'h264' { 'libx264', $(if ($Kbps) { @('-b:v', $rate, '-preset', $Speed) + $passes } else { @('-crf', "$quality", '-preset', $Speed) + $cap }) }
        'hevc' { 'libx265', $(if ($Kbps) { @('-b:v', $rate, '-preset', $Speed, '-x265-params', 'log-level=error') } else { @('-crf', "$quality", '-preset', $Speed, '-x265-params', 'log-level=error') + $cap }) }
        'vp9' {
            $common = @('-row-mt', '1', '-deadline', 'good', '-cpu-used', @{ slow = '1'; medium = '4'; fast = '6' }[$Speed])
            'libvpx-vp9', $(if ($Kbps) { @('-b:v', $rate) + $common + $passes } else { @('-crf', "$quality", '-b:v', $ceiling) + $common })
        }
        'av1' {
            if ($svt) { 'libsvtav1', (@(if ($Kbps) { @('-b:v', $rate) } else { @('-crf', "$quality") + $cap }) + @('-preset', @{ slow = '4'; medium = '8'; fast = '10' }[$Speed])) }
            else { 'libaom-av1', (@(if ($Kbps) { @('-b:v', $rate) } else { @('-crf', "$quality", '-b:v', $ceiling) }) + @('-row-mt', '1', '-cpu-used', @{ slow = '3'; medium = '6'; fast = '8' }[$Speed])) }
        }
    }
    if ($encoder -notin $Tool.Encoders) { throw "This ffmpeg has no $Codec encoder ($encoder)." }
    $label = if ($Kbps -and $passes) { "$Codec ($encoder $rate, two-pass)" } elseif ($Kbps) { "$Codec ($encoder $rate)" } else { "$Codec ($encoder crf $quality)" }
    if ($MaxKbps -and -not $Kbps) { $label = $label.TrimEnd(')') + ", max ${MaxKbps}k)" }
    @{ Arguments = @('-c:v', $encoder) + @($options) + @('-pix_fmt', $pixels); Label = $label }
}

# Codecs that encode with two passes for -TargetSize (the others: one pass at the average bitrate).
$script:MediaTwoPass = @('h264', 'vp9')
# The CRF of -Quality's levels for video (Compress-MediaItem): light (85 and up), medium (65 to 84), strong (below).
$script:MediaCrfLevels = @{
    h264 = @{ Light = 24; Medium = 27; Strong = 30 }
    hevc = @{ Light = 27; Medium = 30; Strong = 33 }
    av1  = @{ Light = 34; Medium = 38; Strong = 42 }
    vp9  = @{ Light = 34; Medium = 37; Strong = 41 }
}
# The container a video keeps when resized or reduced, by extension (others: Convert-MediaItem first).
$script:MediaKeepContainer = @{ mp4 = 'mp4'; m4v = 'mp4'; mov = 'mov'; mkv = 'mkv'; webm = 'webm' }
# What audio adds when nothing says (kb/s), for -TargetSize.
$script:MediaAudioKbps = @{ aac = 160; opus = 128; mp3 = 190; flac = 800; pcm = 1411 }

# A bitrate as typed: 4M, 2500k, 800000 (bits per second): kb/s.
function ConvertFrom-MediaBitrate([string]$Text) {
    if ("$Text".Trim() -notmatch '^(\d+(?:\.\d+)?)\s*([km])?$') { throw "Not a bitrate: $Text (4M, 2500k)." }
    $value = [double]::Parse($Matches[1], [Globalization.CultureInfo]::InvariantCulture)
    [int][math]::Round($(switch ($Matches[2]) { 'm' { $value * 1000 } 'k' { $value } default { $value / 1000 } }))
}

# The output options and a label for encoding audio stream $N as $Codec (aac, opus, mp3, flac, pcm).
function Get-MediaAudioEncoder([int]$N, [string]$Codec, [string]$Bitrate, $Stream) {
    switch ($Codec) {
        'aac' { $rate = if ($Bitrate) { $Bitrate } else { '160k' }; @{ Arguments = @("-c:a:$N", 'aac', "-b:a:$N", $rate); Label = "aac $rate" } }
        'opus' { $rate = if ($Bitrate) { $Bitrate } else { '128k' }; @{ Arguments = @("-c:a:$N", 'libopus', "-b:a:$N", $rate); Label = "opus $rate" } }
        'mp3' {
            if ($Bitrate) { @{ Arguments = @("-c:a:$N", 'libmp3lame', "-b:a:$N", $Bitrate); Label = "mp3 $Bitrate" } }
            else { @{ Arguments = @("-c:a:$N", 'libmp3lame', "-q:a:$N", '2'); Label = 'mp3 VBR ~190k' } }
        }
        'flac' { @{ Arguments = @("-c:a:$N", 'flac'); Label = 'flac' } }
        'pcm' {
            $deep = [int]("$($Stream['bits_per_raw_sample'])" -as [int]) -gt 16 -or "$($Stream['sample_fmt'])" -match '^(s32|flt|dbl)'
            $pcm = if ($deep) { 'pcm_s24le' } else { 'pcm_s16le' }
            @{ Arguments = @("-c:a:$N", $pcm); Label = $pcm }
        }
    }
}

# HDR to SDR (BT.709, 8 bit): for h264 and for animations.
$script:MediaToneMap = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p'

# The cut of -Start and -End: -ss before the input (fast and, when encoding, exact) as In, -t for the length as Out,
# the length written and whether it cuts at all.
function Get-MediaCut($Info, $Options) {
    $start = if ($Options.Start) { ConvertTo-MediaTime $Options.Start 'Start' } else { [TimeSpan]::Zero }
    $end = if ($Options.End) { ConvertTo-MediaTime $Options.End 'End' }
    if ($Info.Duration -and $start -ge $Info.Duration) { throw "It is only $($Info.Duration) long (-Start $($Options.Start))." }
    if ($end -and $end -le $start) { throw '-End must come after -Start.' }
    if ($Info.Duration -and $end -and $end -gt $Info.Duration) { $end = $Info.Duration }
    @{
        In = @(if ($start -gt [TimeSpan]::Zero) { '-ss', (Format-MediaSeconds $start) })
        Out = @(if ($end) { '-t', (Format-MediaSeconds ($end - $start)) })
        Length = $(if ($end) { $end - $start } elseif ($Info.Duration) { $Info.Duration - $start })
        Cut = [bool]($start -gt [TimeSpan]::Zero -or $end)
    }
}

# How a video or audio file becomes $Format: ffmpeg's input and output options, the length written (for progress)
# and a note (remux, codecs, size, what was dropped). Streams are copied when the container takes them and nothing
# asks for a change; the rest is encoded. Throws when it cannot be done (no video for a video format…).
function New-MediaPlan([string]$Path, [string]$Format, [hashtable]$Options, $Tool) {
    $name = [IO.Path]::GetFileName($Path)
    $container = $script:MediaContainers[$Format]
    $json = Get-MediaProbe $Path $Tool -Force
    $info = Read-MediaProbe $Path (Get-MediaKind $Path) $Tool $json
    $streams = @($json['streams'])
    $video = Get-MediaVideoStream $json
    $audio = @($streams | Where-Object { $_['codec_type'] -eq 'audio' })
    $pictures = @($streams | Where-Object { $_['codec_type'] -eq 'video' -and $_['disposition'] -and $_['disposition']['attached_pic'] -eq 1 })
    $subtitles = @($streams | Where-Object { $_['codec_type'] -eq 'subtitle' })
    $in = [Collections.Generic.List[string]]::new()
    $out = [Collections.Generic.List[string]]::new()
    $notes = [Collections.Generic.List[string]]::new()

    $span = Get-MediaCut $info $Options
    $in.AddRange([string[]]$span.In)
    $out.AddRange([string[]]$span.Out)
    $length = $span.Length
    $cut = $span.Cut
    $cutArguments = $out.ToArray()
    $firstPass = @()

    $copied = $true
    $audioWanted = $Options.AudioCodec -or $Options.AudioBitrate
    if ($container.Kind -eq 'video') {
        if (-not $video) { throw 'No video (an audio format takes it: mp3, m4a, opus, flac, wav).' }
        $out.AddRange([string[]]@('-map', "0:$($video['index'])"))
        # Size, frame rate and HDR as filters, on the upright picture (ffmpeg turns it while decoding); first a turn or
        # mirror (Set-MediaOrientation, #242).
        $filters = [Collections.Generic.List[string]]::new()
        if ($Options.Transform) {
            $filters.Add($Options.Transform)
            $notes.Add('encoded again to turn or mirror it')
        }
        $sourceWidth, $sourceHeight = [int]$video['width'], [int]$video['height']
        if ($info.Rotation -in 90, 270) { $sourceWidth, $sourceHeight = $sourceHeight, $sourceWidth }
        $size = $null
        if ($Options.Scale -or $Options.MaxSide -or $Options.Width -or $Options.Height) {
            $plan = [PwshCommander.Bridge.ImageGeometry]::Plan($sourceWidth, $sourceHeight, [double]$Options.Scale, [int]$Options.MaxSide, [int]$Options.Width, [int]$Options.Height, $Options.Fit, [bool]$Options.Upscale)
            # Even sizes: 4:2:0 video needs them.
            $even = { param($v) [math]::Max(2, [int]$v - [int]$v % 2) }
            $scaledWidth, $scaledHeight, $finalWidth, $finalHeight = (& $even $plan.Item1), (& $even $plan.Item2), (& $even $plan.Item3), (& $even $plan.Item4)
            if ($scaledWidth -ne $sourceWidth -or $scaledHeight -ne $sourceHeight -or $finalWidth -ne $scaledWidth -or $finalHeight -ne $scaledHeight) {
                $filters.Add("scale=${scaledWidth}:${scaledHeight}:flags=lanczos")
                if ($finalWidth -ne $scaledWidth -or $finalHeight -ne $scaledHeight) { $filters.Add("crop=${finalWidth}:${finalHeight}") }
                $filters.Add('setsar=1')
                $size = "${finalWidth}x$finalHeight"
            }
        }
        if ($Options.Fps) {
            $fps = [double]$Options.Fps
            $filters.Add('fps=' + $fps.ToString('0.###', [Globalization.CultureInfo]::InvariantCulture))
            if ($info.FrameRate -and [math]::Abs($info.FrameRate - $fps) -gt 0.01) {
                $ratio = [math]::Max($info.FrameRate, $fps) / [math]::Min($info.FrameRate, $fps)
                if ([math]::Abs($ratio - [math]::Round($ratio)) -gt 0.02) {
                    $how = if ($fps -lt $info.FrameRate) { 'dropped' } else { 'repeated' }
                    Write-Warning "${name}: $($info.FrameRate) to $fps fps is not an even ratio; frames are $how unevenly, motion may judder."
                }
            }
        }
        $fits = $container.Video -eq '*' -or $video['codec_name'] -in $container.Video
        $codec = $Options.VideoCodec
        if ($codec -eq 'copy') {
            if ($filters.Count) { throw '-VideoCodec copy cannot resize or change the frame rate.' }
            if (-not $fits) { throw "$($video['codec_name']) video does not go into $Format (choose a -VideoCodec, or mkv)." }
        } elseif (-not $codec -and -not $Options.Crf -and -not $Options.CrfLevel -and -not $Options.TargetSize -and -not $Options.MaxBitrate -and -not $Options.Speed -and -not $filters.Count -and $fits -and $Options.Hardware -in $null, '', 'none') {
            $codec = 'copy'
        }
        if ($codec -eq 'copy') {
            $out.AddRange([string[]]@('-c:v', 'copy'))
            if ($cut) { $notes.Add('cut at key frames (video copied)') }
            $videoLabel = $null
        } else {
            $copied = $false
            # Resize and reduce keep the source's codec where the container takes it.
            $own = "$($video['codec_name'])"
            if (-not $codec -and $Options.KeepCodec -and $own -in 'h264', 'hevc', 'av1', 'vp9' -and ($container.Video -eq '*' -or $own -in $container.Video)) { $codec = $own }
            if (-not $codec) { $codec = if ($info.Hdr -and $Format -ne 'webm') { 'hevc' } else { $container.VideoCodec } }
            if ($container.Video -ne '*' -and $codec -notin $container.Video) { throw "$codec video does not go into $Format (mkv takes any)." }
            $tenBit = $false
            if ($info.Hdr) {
                if ($codec -eq 'h264') {
                    if (Test-MediaFilter $Tool 'zscale') {
                        $filters.Add($script:MediaToneMap)
                        $notes.Add('HDR tone-mapped to SDR (h264)')
                    } else {
                        Write-Warning "${name}: HDR video into 8-bit h264 without tone mapping (this ffmpeg has no zscale): colours will look washed out. -VideoCodec hevc keeps HDR."
                    }
                } else {
                    $tenBit = $true
                    foreach ($pair in @(@('-color_primaries', 'color_primaries'), @('-color_trc', 'color_transfer'), @('-colorspace', 'color_space'))) {
                        if ($video[$pair[1]]) { $out.AddRange([string[]]@($pair[0], $video[$pair[1]])) }
                    }
                    $notes.Add('HDR kept (10 bit)')
                }
            }
            $family = Find-MediaHardware $Tool $codec $Options.Hardware
            if ($Options.Hardware -eq 'auto' -and -not $family) { $notes.Add('no hardware encoder: software') }
            $crf = if ($Options.Crf) { [int]$Options.Crf } elseif ($Options.CrfLevel) { $script:MediaCrfLevels[$codec][$Options.CrfLevel] } else { 0 }
            $maxKbps = if ($Options.MaxBitrate) { ConvertFrom-MediaBitrate $Options.MaxBitrate } else { 0 }
            $kbps = 0
            if ($Options.TargetSize) {
                if (-not $length -or $length.TotalSeconds -le 0) { throw 'Its length is not known, so no bitrate fits -TargetSize.' }
                $kbps = Get-MediaTargetKbps $name ([long]$Options.TargetSize) $length $audio $Options $container `
                    $(if ($size) { $finalWidth * $finalHeight } else { $sourceWidth * $sourceHeight }) `
                    $(if ($Options.Fps) { [double]$Options.Fps } else { $info.FrameRate })
                if ($maxKbps -and $maxKbps -lt $kbps) { $kbps = $maxKbps }
            }
            $vf = @(if ($filters.Count) { '-vf'; $filters -join ',' })
            if ($kbps -and -not $family -and $codec -in $script:MediaTwoPass) {
                $log = Join-Path ([IO.Path]::GetTempPath()) "pc-ffmpeg-$([guid]::NewGuid().ToString('N'))"
                $first = Get-MediaVideoEncoder $Tool $codec $family 0 $Options.Speed $tenBit -Kbps $kbps -Pass 1 -PassLog $log
                $firstPass = @($cutArguments) + @('-map', "0:$($video['index'])") + @($first.Arguments) + $vf + @('-an', '-sn', '-dn', '-f', 'null')
                $encoder = Get-MediaVideoEncoder $Tool $codec $family 0 $Options.Speed $tenBit -Kbps $kbps -Pass 2 -PassLog $log
            } else {
                $encoder = Get-MediaVideoEncoder $Tool $codec $family $crf $Options.Speed $tenBit -Kbps $kbps -MaxKbps $maxKbps
            }
            $out.AddRange([string[]]$encoder.Arguments)
            $out.AddRange([string[]]$vf)
            $videoLabel = $encoder.Label
            if ($size) { $videoLabel += ", $size" }
            if ($Options.Fps) { $videoLabel += ", $($Options.Fps) fps" }
        }
        if ($codec -eq 'hevc' -or ($codec -eq 'copy' -and $video['codec_name'] -eq 'hevc')) {
            if ($Format -in 'mp4', 'mov') { $out.AddRange([string[]]@('-tag:v', 'hvc1')) }
        }

        $audioLabels = [Collections.Generic.List[string]]::new()
        for ($n = 0; $n -lt $audio.Count; $n++) {
            $stream = $audio[$n]
            $out.AddRange([string[]]@('-map', "0:$($stream['index'])"))
            $fitsAudio = $container.Audio -eq '*' -or $stream['codec_name'] -in $container.Audio
            if ($Options.AudioCodec -eq 'copy' -or (-not $audioWanted -and $fitsAudio)) {
                if (-not $fitsAudio) { throw "$($stream['codec_name']) audio does not go into $Format (choose an -AudioCodec, or mkv)." }
                $out.AddRange([string[]]@("-c:a:$n", 'copy'))
            } else {
                $copied = $false
                $audioCodec = if ($Options.AudioCodec) { $Options.AudioCodec } else { $container.AudioCodec }
                if ($container.Audio -ne '*' -and $audioCodec -notin $container.Audio) { throw "$audioCodec audio does not go into $Format (mkv takes any)." }
                $encoder = Get-MediaAudioEncoder $n $audioCodec $Options.AudioBitrate $stream
                $out.AddRange([string[]]$encoder.Arguments)
                $audioLabels.Add($encoder.Label)
            }
        }

        $kept = 0
        $dropped = 0
        foreach ($subtitle in $subtitles) {
            if ($container.Subtitles -eq 'copy') { $how = 'copy' }
            elseif ($subtitle['codec_name'] -in $script:MediaTextSubtitles) { $how = $container.Subtitles }
            else { $dropped++; continue }
            $out.AddRange([string[]]@('-map', "0:$($subtitle['index'])", "-c:s:$kept", $how))
            $kept++
        }
        if ($dropped) { $notes.Add("$dropped picture subtitle track(s) dropped (mkv keeps them)") }
        if ($Format -eq 'mkv') { $out.AddRange([string[]]@('-map', '0:t?', '-c:t', 'copy')) }

        if ($copied) { $notes.Insert(0, 'remux, no re-encode') }
        else {
            $parts = @()
            $parts += if ($videoLabel) { "video $videoLabel" } else { 'video copied' }
            if ($audio.Count) { $parts += if ($audioLabels.Count) { "audio $(@($audioLabels | Select-Object -Unique) -join ', ')" } else { 'audio copied' } }
            $notes.Insert(0, $parts -join ', ')
        }
    } else {
        if (-not $audio) { throw 'No audio.' }
        $stream = $audio[0]
        if ($audio.Count -gt 1) { $notes.Add("first of $($audio.Count) audio tracks") }
        $out.AddRange([string[]]@('-map', "0:$($stream['index'])"))
        $fitsAudio = $stream['codec_name'] -in $container.Audio
        if ($Options.AudioCodec -eq 'copy' -or (-not $audioWanted -and $fitsAudio)) {
            if (-not $fitsAudio) { throw "$($stream['codec_name']) audio does not go into $Format (choose an -AudioCodec)." }
            $out.AddRange([string[]]@('-c:a:0', 'copy'))
            $notes.Insert(0, 'remux, no re-encode')
        } else {
            $audioCodec = if ($Options.AudioCodec) { $Options.AudioCodec } else { $container.AudioCodec }
            if ($audioCodec -notin $container.Audio -and -not ($audioCodec -eq 'pcm' -and $Format -eq 'wav')) { throw "$audioCodec audio does not go into $Format." }
            $encoder = Get-MediaAudioEncoder 0 $audioCodec $Options.AudioBitrate $stream
            $out.AddRange([string[]]$encoder.Arguments)
            $notes.Insert(0, "audio $($encoder.Label)")
        }
        if ($pictures) {
            if ($container.Cover) { $out.AddRange([string[]]@('-map', "0:$($pictures[0]['index'])", '-c:v', 'copy', '-disposition:v:0', 'attached_pic')) }
            else { $notes.Add('cover art dropped') }
        }
        if ($Format -eq 'mp3') { $out.AddRange([string[]]@('-id3v2_version', '3')) }
    }

    if ($Options.StripMetadata) { $out.AddRange([string[]]@('-map_metadata', '-1', '-map_chapters', '-1')) }
    else { $out.AddRange([string[]]@('-map_metadata', '0', '-map_chapters', '0')) }
    if ($Format -in 'mp4', 'mov', 'm4a') { $out.AddRange([string[]]@('-movflags', '+faststart')) }
    [pscustomobject]@{
        Source = $Path
        Arguments = $out.ToArray()
        InputArguments = $in.ToArray()
        Duration = $length
        Note = $notes -join '; '
        FirstPass = @($firstPass)
        # The prefix of the two-pass log files, removed after the run.
        PassLog = $(if ($firstPass) { $log } else { '' })
    }
}

# The video bitrate (kb/s) that makes a file of $Bytes for $Length: minus the audio (copied: its bitrate, else the
# encoder's) and 2 % for the container. Throws when nothing is left; warns when the picture would get too few bits.
function Get-MediaTargetKbps([string]$Name, [long]$Bytes, [TimeSpan]$Length, $Audio, $Options, $Container, [long]$Pixels, [double]$Fps) {
    $audioKbps = 0
    foreach ($stream in $Audio) {
        $copied = $Options.AudioCodec -eq 'copy' -or (-not ($Options.AudioCodec -or $Options.AudioBitrate) -and ($Container.Audio -eq '*' -or $stream['codec_name'] -in $Container.Audio))
        $audioKbps += if ($Options.AudioBitrate) { ConvertFrom-MediaBitrate $Options.AudioBitrate }
        elseif ($copied -and "$($stream['bit_rate'])" -match '^\d+$') { [int]([long]$stream['bit_rate'] / 1000) }
        elseif ($copied) { 128 }
        else { $script:MediaAudioKbps[$(if ($Options.AudioCodec) { $Options.AudioCodec } else { $Container.AudioCodec })] }
    }
    $total = $Bytes * 8 / 1000 * 0.98 / $Length.TotalSeconds
    $kbps = [int][math]::Floor($total - $audioKbps)
    $clock = if ($Length.TotalHours -ge 1) { $Length.ToString('h\:mm\:ss') } else { $Length.ToString('m\:ss') }
    if ($kbps -lt 50) {
        throw "$(Format-MediaSize $Bytes) is too small for $clock$(if ($audioKbps) { " (the audio alone needs $audioKbps kb/s)" }): give a larger -TargetSize."
    }
    # Below about 0.03 bits per pixel and frame, h264 falls apart into blocks.
    if ($Pixels -and $Fps -and $kbps * 1000 / ($Pixels * $Fps) -lt 0.03) {
        Write-Warning "${Name}: $(Format-MediaSize $Bytes) for $clock leaves $kbps kb/s for the picture, too little for its size: expect blocks. A smaller size (-MaxSide 1280, or 720p) looks better."
    }
    $kbps
}

# Animations from video (#239): Convert-MediaItem -Format gif or webp on a video. Frame rate and longest side when
# nothing says.
$script:MediaAnimations = @{ gif = 'GIF'; webp = 'WebP' }
$script:MediaAnimationFps = 12
$script:MediaAnimationSide = 480
# Longer than this (seconds) is a warning: an animation of minutes is very large.
$script:MediaAnimationLong = 30

# How a video becomes an animated GIF (a palette made from the clip, dithered) or WebP (libwebp at -Quality, default
# 75): the plan Invoke-PcFfmpeg takes, as New-MediaPlan's. No audio, subtitles or metadata.
function New-MediaAnimationPlan([string]$Path, [string]$Format, [hashtable]$Options, $Tool) {
    $name = [IO.Path]::GetFileName($Path)
    $json = Get-MediaProbe $Path $Tool -Force
    $info = Read-MediaProbe $Path (Get-MediaKind $Path) $Tool $json
    $video = Get-MediaVideoStream $json
    if (-not $video) { throw 'No video to animate.' }
    $span = Get-MediaCut $info $Options
    $out = [Collections.Generic.List[string]]::new()
    $out.AddRange([string[]]$span.Out)
    $out.AddRange([string[]]@('-map', "0:$($video['index'])"))
    $notes = [Collections.Generic.List[string]]::new()
    $filters = [Collections.Generic.List[string]]::new()
    if ($info.Hdr) {
        if (Test-MediaFilter $Tool 'zscale') { $filters.Add($script:MediaToneMap); $notes.Add('HDR tone-mapped') }
        else { Write-Warning "${name}: HDR video without tone mapping (this ffmpeg has no zscale): colours will look washed out." }
    }
    $fps = if ($Options.Fps) { [double]$Options.Fps } else { $script:MediaAnimationFps }
    $rate = $fps.ToString('0.###', [Globalization.CultureInfo]::InvariantCulture)
    $filters.Add("fps=$rate")
    $sourceWidth, $sourceHeight = [int]$video['width'], [int]$video['height']
    if ($info.Rotation -in 90, 270) { $sourceWidth, $sourceHeight = $sourceHeight, $sourceWidth }
    $sized = $Options.Scale -or $Options.MaxSide -or $Options.Width -or $Options.Height
    $maxSide = if ($sized) { [int]$Options.MaxSide } else { $script:MediaAnimationSide }
    $plan = [PwshCommander.Bridge.ImageGeometry]::Plan($sourceWidth, $sourceHeight, [double]$Options.Scale, $maxSide, [int]$Options.Width, [int]$Options.Height, $Options.Fit, [bool]$Options.Upscale)
    if ($plan.Item1 -ne $sourceWidth -or $plan.Item2 -ne $sourceHeight) { $filters.Add("scale=$($plan.Item1):$($plan.Item2):flags=lanczos") }
    if ($plan.Item3 -ne $plan.Item1 -or $plan.Item4 -ne $plan.Item2) { $filters.Add("crop=$($plan.Item3):$($plan.Item4)") }
    $size = "$($plan.Item3)x$($plan.Item4)"
    if ($Format -eq 'gif') {
        # One palette for the whole clip (from what changes), then dithered onto it.
        $graph = ($filters -join ',') + ',split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle'
        $out.AddRange([string[]]@('-vf', $graph, '-loop', '0'))
        $label = "animated GIF, $size, $rate fps"
    } else {
        $encoder = if ('libwebp_anim' -in $Tool.Encoders) { 'libwebp_anim' } elseif ('libwebp' -in $Tool.Encoders) { 'libwebp' } else { throw 'This ffmpeg has no WebP encoder (libwebp).' }
        $quality = if ($Options.Quality) { [int]$Options.Quality } else { 75 }
        $out.AddRange([string[]]@('-vf', ($filters -join ','), '-c:v', $encoder, '-lossless', '0', '-q:v', "$quality", '-compression_level', '4', '-loop', '0'))
        $label = "animated WebP q$quality, $size, $rate fps"
    }
    $out.AddRange([string[]]@('-an', '-sn', '-dn', '-map_metadata', '-1'))
    if (@($json['streams'] | Where-Object { $_['codec_type'] -eq 'audio' }).Count) { $notes.Add('no sound') }
    if ($span.Length -and $span.Length.TotalSeconds -gt $script:MediaAnimationLong) {
        $clock = Format-MediaClock $span.Length
        Write-Warning "${name}: an animation of $clock is a large file; -Start and -End cut a clip."
    }
    [pscustomobject]@{
        Source = $Path
        Arguments = $out.ToArray()
        InputArguments = @($span.In)
        Duration = $span.Length
        Note = (@($label) + $notes) -join '; '
        FirstPass = @()
        PassLog = ''
    }
}

# Video and audio for Convert-MediaItem, Resize-MediaItem and Compress-MediaItem: a plan per file, then Invoke-PcFfmpeg
# (one after another, with progress), then a summary or the rows. $Format '' keeps each file's container and extension
# ($MediaKeepContainer). $Bound are the command's parameters (and KeepCodec, CrfLevel, TargetSize, MaxBitrate,
# SkipLarger, Verb from Resize and Compress); $Percent is -Scale.
function Convert-MediaStream($Files, [string]$Format, [string]$Folder, [double]$Percent, $Bound) {
    $tool = Confirm-MediaTool
    $options = @{
        VideoCodec = $Bound.VideoCodec; Crf = $Bound.Crf; Speed = $Bound.Speed; Fps = $Bound.Fps; Quality = $Bound.Quality
        AudioCodec = $Bound.AudioCodec; AudioBitrate = $Bound.AudioBitrate; Hardware = $Bound.Hardware
        Start = $Bound.Start; End = $Bound.End; StripMetadata = [bool]$Bound.StripMetadata
        Scale = $Percent; MaxSide = $Bound.MaxSide; Width = $Bound.Width; Height = $Bound.Height
        Fit = if ($Bound.Fit) { $Bound.Fit } else { 'Contain' }; Upscale = [bool]$Bound.Upscale
        KeepCodec = [bool]$Bound.KeepCodec; CrfLevel = $Bound.CrfLevel; TargetSize = $Bound.TargetSize; MaxBitrate = $Bound.MaxBitrate
        Transform = $Bound.Transform
    }
    $pattern = if ($Bound.NamePattern) { $Bound.NamePattern } else { '[N]' }
    $plans = foreach ($file in $Files) {
        $name = [IO.Path]::GetFileName($file)
        if ((Get-MediaKind $file) -eq 'image') {
            Write-Error -Message "Images are not converted to video or audio: $name" -TargetObject $file
            continue
        }
        try {
            $extension = [IO.Path]::GetExtension($file).TrimStart('.').ToLowerInvariant()
            $own = if ($Format) { $Format } else { $script:MediaKeepContainer[$extension] }
            if (-not $own) { throw "$($extension.ToUpperInvariant()) is not written here (Convert-MediaItem -Format mp4 or mkv first)." }
            $plan = if ($script:MediaAnimations.ContainsKey($own)) { New-MediaAnimationPlan $file $own $options $tool } else { New-MediaPlan $file $own $options $tool }
            $base = $pattern -replace '\[N\]', ([IO.Path]::GetFileNameWithoutExtension($file) -replace '\$', '$$$$')
            $dir = if ($Folder -and -not $Bound.ReplaceOriginal) { $Folder } else { [IO.Path]::GetDirectoryName($file) }
            $plan | Add-Member -NotePropertyName Target -NotePropertyValue (Join-Path $dir "$base.$(if ($Format) { $Format } else { $extension })") -PassThru
        } catch {
            Write-Error -Message "${name}: $($_.Exception.Message)" -TargetObject $file
        }
    }
    if (-not $plans) { return }
    $replace = [bool]$Bound.ReplaceOriginal
    $activity = if ($Format) { "Converting to $($Format.ToUpperInvariant())" } else { "$(@{ Resized = 'Resizing'; Reduced = 'Reducing'; Turned = 'Turning' }[$Bound.Verb]) video" }
    try {
        $results = @($plans | Invoke-PcFfmpeg -FfmpegPath $tool.FfmpegPath -Activity $activity -Force:([bool]$Bound.Force) -ReplaceOriginal:$replace -SkipLarger:([bool]$Bound.SkipLarger) -AllowLarger:([bool]$Bound.AllowLarger))
    } finally {
        # Two-pass logs (x264: <log>-0.log and .mbtree).
        foreach ($plan in $plans | Where-Object PassLog) {
            Get-ChildItem -Path "$($plan.PassLog)*" -File -ErrorAction Ignore | Remove-Item -Force -ErrorAction Ignore
        }
    }
    if ($Bound.PassThru -or $WhatIfPreference) { return $results }
    Set-MediaCursor $results
    $converted = @($results | Where-Object Status -in 'Converted', 'Replaced')
    $skipped = @($results | Where-Object Status -eq 'Skipped')
    $larger = @($results | Where-Object Status -eq 'Larger')
    if ($converted) {
        $before = ($converted | Measure-Object SourceLength -Sum).Sum
        $after = ($converted | Measure-Object Length -Sum).Sum
        $took = [TimeSpan]::FromSeconds([math]::Round(($converted | ForEach-Object { $_.Elapsed.TotalSeconds } | Measure-Object -Sum).Sum))
        $where = if ($Folder) { " in $Folder" } else { '' }
        $noun = if ($Format) { if ($converted.Count -eq 1) { 'file' } else { 'files' } } elseif ($converted.Count -eq 1) { 'video' } else { 'videos' }
        $what = if ($replace -and $Format) { "Replaced $($converted.Count) $noun with $($Format.ToUpperInvariant())" }
        elseif ($replace) { "Replaced $($converted.Count) $noun" }
        elseif ($Format) { "Converted $($converted.Count) $noun to $($Format.ToUpperInvariant())$where" }
        else { "$($Bound.Verb) $($converted.Count) $noun$where" }
        $bin = if ($replace) { '; originals in the Recycle Bin' } else { '' }
        Write-Host "$what ($(Format-MediaSize $before) -> $(Format-MediaSize $after)) in $(if ($took.TotalHours -ge 1) { $took.ToString('h\:mm\:ss') } else { $took.ToString('m\:ss') })$bin."
    }
    if ($skipped) { Write-Host "Skipped $($skipped.Count) (already there)." }
    $names = ($larger | ForEach-Object { [IO.Path]::GetFileName($_.Source) }) -join ', '
    if ($larger -and $replace) { Write-Host "Skipped $($larger.Count) (would be bigger, original kept): $names." }
    elseif ($larger) { Write-Host "Not written: $($larger.Count) (not smaller than the original: $names)." }
    foreach ($row in $converted | Where-Object Note) { Write-Host "  $($row.Name): $($row.Note)" }
}
<#
.SYNOPSIS
Converts images, video and audio to another format, resized or not.
.DESCRIPTION
Images are turned upright by their EXIF orientation, resized (-Scale 50%, -MaxSide, or -Width/-Height with -Fit
Contain|Cover|Stretch; never larger than they are unless -Upscale), drawn on -Background where the format has no
transparency, and written by Windows (JPEG, PNG, TIFF, BMP, GIF, HEIC) or ffmpeg (WebP, AVIF). EXIF (with GPS), XMP
and the colour profile are kept in JPEG and TIFF unless -StripMetadata. Several images are converted in parallel.
-TargetSize 2MB: the highest quality that fits (JPEG, WebP, AVIF).

Video (mp4, mkv, webm, mov) and audio (mp3, m4a, opus, flac, wav) go through ffmpeg, one file after another, with
progress. Streams the target takes are copied (a remux: seconds, lossless) unless something asks for a change:
-VideoCodec h264|hevc|av1|vp9, -Crf, -Speed slow|medium|fast, a size (as for images), -Fps, -MaxBitrate 4M,
-TargetSize 25MB (two passes for h264 and vp9), -AudioCodec aac|opus|mp3|flac, -AudioBitrate 160k; 'copy' copies or
fails. -Hardware auto|nvenc|qsv|amf uses the GPU's encoder (auto: when one works, else software). -Start and -End cut
(seconds, m:ss, h:mm:ss). HDR is kept by hevc, av1 and vp9 and tone-mapped for h264. Subtitles, chapters, metadata
and cover art are kept where the container takes them. A video to gif or webp is an animation: 12 fps and at most
480 on the longest side unless -Fps or a size says otherwise, WebP at -Quality (default 75), no sound.

-Preset 'Web image' starts from a named preset (Get-MediaPreset lists them; your own in media-presets.psd1): its
values for the parameters not given, so given ones win.

Files go to -Destination, by default next to each source (-Destination $target: the other panel), named by -NamePattern
([N] is the source's name); the file's dates are kept. A source is never overwritten; an existing target is asked
about (-Force: overwritten). -ReplaceOriginal writes next to each source instead (a new format keeps its extension)
and sends the source to the Recycle Bin once the result reads back (video: with its length) and is smaller; a result
that is not smaller is not written; where there is no Recycle Bin (network shares, removable drives) the file is not
replaced; an animation never replaces its video. -WhatIf lists what would be written (with the plan). -PassThru
returns one object per file instead of the summary. Without paths, the selection; folders give their media files
(-Recurse: also below). -AsJob runs it as a background job (the jobs dropdown shows its progress; Receive-Job, its
summary).
#>
function Convert-MediaItem {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
        # Required, unless the -Preset gives it.
        [ValidateSet('jpg', 'jpeg', 'png', 'tif', 'tiff', 'bmp', 'gif', 'heic', 'webp', 'avif', 'mp4', 'mkv', 'webm', 'mov', 'mp3', 'm4a', 'opus', 'flac', 'wav')]
        [string]$Format,
        # A named preset (Get-MediaPreset): its values for the parameters not given.
        [ArgumentCompleter({ param($c, $p, $word) Get-MediaPresetCompletion 'Convert-MediaItem' $word })]
        [string]$Preset,
        [ValidateSet('h264', 'hevc', 'av1', 'vp9', 'copy')]
        [string]$VideoCodec,
        # The encoder's quality scale: lower is better and larger (default h264 23, hevc 28, av1 35, vp9 32).
        [ValidateRange(0, 63)]
        [int]$Crf,
        # The encoder's speed: slower is smaller at the same quality.
        [ValidateSet('slow', 'medium', 'fast')]
        [string]$Speed,
        [ValidateRange(1, 240)]
        [double]$Fps,
        # Bytes: video 25MB (the bitrate from the length), images 2MB (JPEG, WebP, AVIF).
        [ValidateRange(1L, [long]::MaxValue)]
        [long]$TargetSize,
        [ValidatePattern('^\d+(\.\d+)?[kKmM]?$')]
        [string]$MaxBitrate,
        [ValidateSet('aac', 'opus', 'mp3', 'flac', 'copy')]
        [string]$AudioCodec,
        [ValidatePattern('^\d+k?$')]
        [string]$AudioBitrate,
        [ValidateSet('auto', 'nvenc', 'qsv', 'amf', 'none')]
        [string]$Hardware = 'none',
        [string]$Start,
        [string]$End,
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
        [switch]$ReplaceOriginal,
        [switch]$Recurse,
        [switch]$Force,
        [switch]$PassThru,
        [switch]$AsJob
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
            if (-not $selection) { throw 'Convert-MediaItem: give the files (or select them in the panel).' }
            foreach ($path in $selection) {
                try { foreach ($f in Get-MediaFile $path -Recurse:$Recurse) { $files.Add($f) } }
                catch { Write-Error -Message $_.Exception.Message -TargetObject $path }
            }
        }
        if ($Preset) {
            $resolved = Resolve-MediaPreset $Preset 'Convert-MediaItem' $PSBoundParameters
            foreach ($entry in $resolved.Apply.GetEnumerator()) {
                try { Set-Variable -Name $entry.Key -Value $entry.Value -WhatIf:$false -Confirm:$false }
                catch { throw "Preset '$Preset': -$($entry.Key) $($entry.Value): $($_.Exception.Message)" }
                $PSBoundParameters[$entry.Key] = $entry.Value
            }
            $files = [Collections.Generic.List[string]]@(Select-MediaPresetFile $files $resolved)
            if (-not $files.Count) { return }
        }
        if (-not $Format) { throw 'Give -Format (or a -Preset that has one).' }
        $percent = 0.0
        if ($Scale -and (-not [double]::TryParse($Scale.Trim().TrimEnd('%'), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$percent) -or $percent -le 0)) {
            throw "Not a scale: $Scale (a percent such as 50 or 50%)."
        }
        $sizes = @($Scale, $MaxSide, ($Width -or $Height)) | Where-Object { $_ }
        if ($sizes.Count -gt 1) { throw 'Give one of -Scale, -MaxSide, or -Width/-Height.' }
        $folder = Get-MediaFolder $Destination $ReplaceOriginal
        if ($AsJob) {
            $noun = if ($files.Count -eq 1) { [IO.Path]::GetFileName($files[0]) } else { "$($files.Count) files" }
            Start-MediaJob 'Convert-MediaItem' $PSBoundParameters $files.ToArray() $folder "Convert $noun to $($Format.ToUpperInvariant())"
            return
        }
        $format = $Format.ToLowerInvariant()
        if ($script:MediaContainers.ContainsKey($format)) {
            $imageOnly = @('Quality', 'Background') | Where-Object { $PSBoundParameters.ContainsKey($_) }
            if ($imageOnly) { throw "-$($imageOnly -join ', -') is for images (video: -Crf)." }
            Convert-MediaStream $files $format $folder $percent $PSBoundParameters
            return
        }
        # gif and webp: videos become animations, images stay images.
        $animated = $false
        if ($script:MediaAnimations.ContainsKey($format)) {
            $clips = @($files | Where-Object { (Get-MediaKind $_) -eq 'video' })
            if ($clips) {
                $animated = $true
                $files = [Collections.Generic.List[string]]@($files | Where-Object { $_ -notin $clips })
                $notForAnimation = @('VideoCodec', 'Crf', 'Speed', 'TargetSize', 'MaxBitrate', 'AudioCodec', 'AudioBitrate', 'Hardware', 'Background') | Where-Object { $PSBoundParameters.ContainsKey($_) }
                if ($ReplaceOriginal) {
                    foreach ($clip in $clips) { Write-Error -Message "$([IO.Path]::GetFileName($clip)): an animation does not replace its video (write it to a folder: no -ReplaceOriginal)." -TargetObject $clip }
                } elseif ($notForAnimation) {
                    throw "-$($notForAnimation -join ', -') is not for animations (they take -Fps, -Quality for WebP, a size, -Start and -End)."
                } else {
                    Convert-MediaStream $clips $format $folder $percent $PSBoundParameters
                }
                if (-not $files.Count) { return }
            }
        }
        $avOnly = @('VideoCodec', 'Crf', 'Speed', 'Fps', 'MaxBitrate', 'AudioCodec', 'AudioBitrate', 'Start', 'End') | Where-Object { $PSBoundParameters.ContainsKey($_) -and -not ($animated -and $_ -in 'Fps', 'Start', 'End') }
        if ($avOnly) { throw "-$($avOnly -join ', -') is for video and audio formats." }
        $images = @($files | Where-Object { (Get-MediaKind $_) -eq 'image' })
        foreach ($notImage in $files | Where-Object { (Get-MediaKind $_) -ne 'image' }) {
            Write-Error -Message "Not an image: $([IO.Path]::GetFileName($notImage)) (video and audio go to mp4, mkv, webm, mov, mp3, m4a, opus, flac or wav; video also to an animated gif or webp)." -TargetObject $notImage
        }
        if (-not $images) { return }

        $format = @{ jpg = 'Jpeg'; jpeg = 'Jpeg'; png = 'Png'; tif = 'Tiff'; tiff = 'Tiff'; bmp = 'Bmp'; gif = 'Gif'; heic = 'Heic'; webp = 'Webp'; avif = 'Avif' }[$format]
        $tool = if ($format -in 'Webp', 'Avif') { Confirm-MediaTool } else { Get-MediaTool }
        $arguments = @{ LiteralPath = $images; Format = $format; Fit = $Fit; Background = $Background; NamePattern = $NamePattern }
        if ($tool.Available) { $arguments.FfmpegPath = $tool.FfmpegPath }
        if ($Quality) { $arguments.Quality = $Quality }
        if ($TargetSize) { $arguments.TargetSize = $TargetSize }
        if ($Scale) { $arguments.Scale = $percent }
        if ($MaxSide) { $arguments.MaxSide = $MaxSide }
        if ($Width) { $arguments.Width = $Width }
        if ($Height) { $arguments.Height = $Height }
        if ($Upscale) { $arguments.Upscale = $true }
        if ($StripMetadata) { $arguments.StripMetadata = $true }
        if ($Force) { $arguments.Force = $true }
        if ($folder) { $arguments.Destination = $folder }
        if ($ReplaceOriginal) { $arguments.ReplaceOriginal = $true }

        $results = @(Convert-PcImage @arguments)
        if ($PassThru -or $WhatIfPreference) { return $results }
        Write-MediaSummary $results 'Converted' " to $($format.ToUpperInvariant())" $folder $ReplaceOriginal
    }
}
# One new file (and not in a background job): the active panel's cursor goes to it when the panel shows its folder,
# once the listing at the prompt has it (Select-PcItem -Cursor, API 1.17). Several files leave the cursor alone.
function Set-MediaCursor($Results) {
    if ($global:PcMediaJob) { return }
    $written = @($Results | Where-Object { $_.Status -in 'Converted', 'Replaced' -and $_.Path })
    if ($written.Count -ne 1) { return }
    try { Select-PcItem -Cursor -InputObject "$($written[0].Path)" -ErrorAction Ignore } catch { }
}

# The summary of Convert-PcImage's rows: "<Verb> 3 images<Target> in <folder> (4.1 MB -> 690 KB).", or with
# -ReplaceOriginal "Replaced 3 images (…); originals in the Recycle Bin.", what was skipped or not written (-SkipLarger),
# and the notes, each once with how many images it is about.
function Write-MediaSummary($Results, [string]$Verb, [string]$To, [string]$Folder, [bool]$Replace) {
    Set-MediaCursor $Results
    $done = @($Results | Where-Object Status -in 'Converted', 'Replaced')
    $skipped = @($Results | Where-Object Status -eq 'Skipped')
    $larger = @($Results | Where-Object Status -eq 'Larger')
    if ($done) {
        $before = ($done | Measure-Object SourceLength -Sum).Sum
        $after = ($done | Measure-Object Length -Sum).Sum
        $where = if ($Folder) { " in $Folder" } else { '' }
        $noun = if ($done.Count -eq 1) { 'image' } else { 'images' }
        if ($Replace) { Write-Host "Replaced $($done.Count) $noun$($To -replace '^ to ', ' with ') ($(Format-MediaSize $before) -> $(Format-MediaSize $after)); originals in the Recycle Bin." }
        else { Write-Host "$Verb $($done.Count) $noun$To$where ($(Format-MediaSize $before) -> $(Format-MediaSize $after))." }
    }
    if ($skipped) { Write-Host "Skipped $($skipped.Count) (already there)." }
    if ($larger -and $Replace) {
        Write-Host "Skipped $($larger.Count) (would be bigger, original kept): $(($larger | ForEach-Object { [IO.Path]::GetFileName($_.Source) }) -join ', ')."
    } elseif ($larger) { Write-Host "Not written: $($larger.Count) (not smaller than the original: $(($larger | ForEach-Object Name) -join ', '))." }
    foreach ($group in $done | Where-Object Note | ForEach-Object { $_.Note -split '; ' } | Group-Object) {
        $count = if ($group.Count -gt 1) { " ($($group.Count) images)" } else { '' }
        Write-Host "  $($group.Name)$count"
    }
}

# Where results go: -Destination, else next to each source ($null), as with -ReplaceOriginal.
function Get-MediaFolder([string]$Destination, [bool]$Replace) {
    if ($Replace) {
        if ($Destination) { throw '-ReplaceOriginal writes next to each file: give no -Destination.' }
        return $null
    }
    if ($Destination) { Resolve-MediaPath $Destination }
}

# The format an image keeps when resized or compressed (Convert-PcImage's names), by extension.
$script:MediaKeepFormat = @{
    jpg = 'Jpeg'; jpeg = 'Jpeg'; jfif = 'Jpeg'; png = 'Png'; tif = 'Tiff'; tiff = 'Tiff'; bmp = 'Bmp'; gif = 'Gif'
    webp = 'Webp'; avif = 'Avif'; heic = 'Heic'; heif = 'Heic'; hif = 'Heic'
}

# The images among paths (folders: their images, -Recurse below too; none: the selection) grouped by the format they
# keep: @{ Jpeg = [paths]; … }. Videos go to $Videos when it is given; others are errors.
function Group-MediaImage([string[]]$Paths, [bool]$Given, [switch]$Recurse, [string]$Command, [Collections.Generic.List[string]]$Videos) {
    if (-not $Given) {
        # -ValueOnly writes the array as one object: unrolled through a variable.
        $chosen = Get-Variable -Name selPaths -Scope Global -ValueOnly -ErrorAction Ignore
        $Paths = @(foreach ($p in $chosen) { "$p" })
        if (-not $Paths) { throw "${Command}: give the images (or select them in the panel)." }
    }
    $groups = [ordered]@{}
    foreach ($path in $Paths) {
        try { $files = @(Get-MediaFile $path -Recurse:$Recurse) }
        catch { Write-Error -Message $_.Exception.Message -TargetObject $path; continue }
        foreach ($file in $files) {
            $name = [IO.Path]::GetFileName($file)
            $ext = [IO.Path]::GetExtension($file).TrimStart('.').ToLowerInvariant()
            $kind = Get-MediaKind $file
            if ($kind -eq 'video' -and $null -ne $Videos) { $Videos.Add($file); continue }
            if ($kind -ne 'image') { Write-Error -Message "Not an image or a video: $name." -TargetObject $file; continue }
            $format = $script:MediaKeepFormat[$ext]
            if (-not $format) { Write-Error -Message "$($ext.ToUpperInvariant()) is not written here: $name (Convert-MediaItem -Format png or jpg)." -TargetObject $file; continue }
            if (-not $groups.Contains($format)) { $groups[$format] = [Collections.Generic.List[string]]::new() }
            $groups[$format].Add($file)
        }
    }
    $groups
}

# A size as a name suffix: 2MB, 500KB, 1.5MB.
function Format-MediaSuffix([long]$Bytes) { (Format-MediaSize $Bytes) -replace ' ', '' }

<#
.SYNOPSIS
Resizes images and videos, keeping their format.
.DESCRIPTION
The new size is one of -Scale (50 or '50%'), -MaxSide (the longest side), or -Width and/or -Height with -Fit
Contain|Cover|Stretch; nothing grows unless -Upscale. Images are turned upright; JPEG keeps quality 90 (-Quality)
and, as TIFF, its metadata (-StripMetadata: none). Videos (mp4, m4v, mov, mkv, webm) are encoded again with their own
codec where the container takes it (-VideoCodec, -Crf, -Speed, -Hardware), in even sizes; audio, subtitles and
metadata are copied. New files are written: by default next to each file (-Destination $target: the other panel) as
name_1920.jpg, name_50pct.png, name_1280x720.mp4 (-NamePattern; [N] is the name). A source is never overwritten; an
existing file is asked about (-Force: overwritten). -WhatIf lists the plan; -PassThru returns the rows. Without
paths, the selection. -ReplaceOriginal puts each result in its file's place (the original to the Recycle Bin; not when
the result would be bigger, nor on drives without a Recycle Bin). -AsJob runs it as a background job.
#>
function Resize-MediaItem {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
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
        [ValidateRange(1, 100)]
        [int]$Quality,
        # A named preset (Get-MediaPreset): its values for the parameters not given.
        [ArgumentCompleter({ param($c, $p, $word) Get-MediaPresetCompletion 'Resize-MediaItem' $word })]
        [string]$Preset,
        # Video: the codec (default: the file's own), its quality scale, speed and the GPU's encoder.
        [ValidateSet('h264', 'hevc', 'av1', 'vp9')]
        [string]$VideoCodec,
        [ValidateRange(0, 63)]
        [int]$Crf,
        [ValidateSet('slow', 'medium', 'fast')]
        [string]$Speed,
        [ValidateSet('auto', 'nvenc', 'qsv', 'amf', 'none')]
        [string]$Hardware = 'none',
        [switch]$StripMetadata,
        [string]$Destination,
        [string]$NamePattern,
        [switch]$ReplaceOriginal,
        [switch]$Recurse,
        [switch]$Force,
        [switch]$PassThru,
        [switch]$AsJob
    )
    begin { $paths = [Collections.Generic.List[string]]::new(); $given = $false }
    process { if ($null -ne $LiteralPath) { $given = $true; $paths.AddRange([string[]]$LiteralPath) } }
    end {
        $resolved = $null
        if ($Preset) {
            $resolved = Resolve-MediaPreset $Preset 'Resize-MediaItem' $PSBoundParameters
            foreach ($entry in $resolved.Apply.GetEnumerator()) {
                try { Set-Variable -Name $entry.Key -Value $entry.Value -WhatIf:$false -Confirm:$false }
                catch { throw "Preset '$Preset': -$($entry.Key) $($entry.Value): $($_.Exception.Message)" }
                $PSBoundParameters[$entry.Key] = $entry.Value
            }
        }
        $percent = 0.0
        if ($Scale -and (-not [double]::TryParse($Scale.Trim().TrimEnd('%'), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$percent) -or $percent -le 0)) {
            throw "Not a scale: $Scale (a percent such as 50 or 50%)."
        }
        $sizes = @($Scale, $MaxSide, ($Width -or $Height)) | Where-Object { $_ }
        if ($sizes.Count -ne 1) { throw 'Give the new size: one of -Scale, -MaxSide, or -Width/-Height.' }
        $suffix = if ($Scale) { "$($percent.ToString('0.#', [Globalization.CultureInfo]::InvariantCulture))pct" }
        elseif ($MaxSide) { "$MaxSide" }
        elseif ($Width -and $Height) { "${Width}x$Height" }
        elseif ($Width) { "w$Width" } else { "h$Height" }
        $folder = Get-MediaFolder $Destination $ReplaceOriginal
        $videos = [Collections.Generic.List[string]]::new()
        $groups = Group-MediaImage $paths $given -Recurse:$Recurse 'Resize-MediaItem' $videos
        if ($resolved) { Select-MediaPresetGroup $groups $videos $resolved }
        if (-not $groups.Count -and -not $videos.Count) { return }
        $pattern = if ($NamePattern) { $NamePattern } elseif ($ReplaceOriginal) { '[N]' } else { "[N]_$suffix" }
        if ($AsJob) {
            $all = @(foreach ($list in $groups.Values) { $list }) + @($videos)
            $noun = if ($all.Count -eq 1) { [IO.Path]::GetFileName($all[0]) } elseif (-not $videos.Count) { "$($all.Count) images" } else { "$($all.Count) files" }
            Start-MediaJob 'Resize-MediaItem' $PSBoundParameters $all $folder "Resize $noun"
            return
        }
        $results = @()
        if ($groups.Count) {
            $tool = if ($groups.Contains('Webp') -or $groups.Contains('Avif')) { Confirm-MediaTool } else { Get-MediaTool }
            $results = @(foreach ($format in $groups.Keys) {
                $arguments = @{ LiteralPath = $groups[$format].ToArray(); Format = $format; Fit = $Fit; NamePattern = $pattern }
                if ($ReplaceOriginal) { $arguments.ReplaceOriginal = $true }
                if ($Scale) { $arguments.Scale = $percent }
                if ($MaxSide) { $arguments.MaxSide = $MaxSide }
                if ($Width) { $arguments.Width = $Width }
                if ($Height) { $arguments.Height = $Height }
                if ($Upscale) { $arguments.Upscale = $true }
                if ($Quality -and $format -in 'Jpeg', 'Webp', 'Avif') { $arguments.Quality = $Quality }
                if ($StripMetadata) { $arguments.StripMetadata = $true }
                if ($Force) { $arguments.Force = $true }
                if ($folder) { $arguments.Destination = $folder }
                if ($tool.Available) { $arguments.FfmpegPath = $tool.FfmpegPath }
                Convert-PcImage @arguments
            })
            if (-not ($PassThru -or $WhatIfPreference)) { Write-MediaSummary $results 'Resized' '' $folder $ReplaceOriginal }
        }
        if ($videos.Count) {
            $bound = @{
                MaxSide = $MaxSide; Width = $Width; Height = $Height; Fit = $Fit; Upscale = $Upscale.IsPresent
                VideoCodec = $VideoCodec; Crf = $Crf; Speed = $Speed; Hardware = $Hardware; StripMetadata = $StripMetadata.IsPresent
                NamePattern = $pattern; ReplaceOriginal = $ReplaceOriginal.IsPresent; Force = $Force.IsPresent; PassThru = $PassThru.IsPresent
                KeepCodec = $true; Verb = 'Resized'
            }
            $results += @(Convert-MediaStream $videos.ToArray() '' $folder $percent $bound)
        }
        if ($PassThru -or $WhatIfPreference) { return $results }
    }
}

<#
.SYNOPSIS
Makes images and videos smaller on disk, keeping their size and format.
.DESCRIPTION
JPEG, WebP and AVIF are written again at -Quality (default 75) or at the highest quality that fits -TargetSize
(2MB). PNG is lossless: the strongest compression (ffmpeg), or -Palette 256 (at most that many colours, dithered:
far smaller, lossy); GIF needs -Palette; TIFF is written again zip-compressed. Videos (mp4, m4v, mov, mkv, webm) are
encoded again with their own codec: -Quality 85 and up is light, 65 to 84 medium (the default), below that strong
(a CRF per codec), or -Crf; -TargetSize 25MB computes the bitrate from the length (two passes for h264 and vp9) and
warns when that is too little for the picture; -Fps lowers the frame rate, -MaxBitrate 4M caps the bitrate; audio is
copied. A result that is not smaller than the original is not written (the summary says so). Metadata is kept where
the format holds it (-StripMetadata: none). New files: by default next to each file (-Destination $target: the other panel) as name_q75.jpg, name_2MB.jpg, name_opt.png, name_256c.png, name_q75.mp4, name_25MB.mp4 (-NamePattern). BMP and
HEIC are errors (Convert-MediaItem -Format png / avif). Needs ffmpeg for WebP, AVIF, PNG, GIF and video. Without paths,
the selection. -ReplaceOriginal puts each result in its file's place (the original to the Recycle Bin; not when the
result would be bigger, nor on drives without a Recycle Bin). -AsJob runs it as a background job.
#>
function Compress-MediaItem {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
        [ValidateRange(1, 100)]
        [int]$Quality,
        # Bytes: 2MB, 500KB.
        [ValidateRange(1L, [long]::MaxValue)]
        [long]$TargetSize,
        [ValidateRange(2, 256)]
        [int]$Palette,
        # A named preset (Get-MediaPreset): its values for the parameters not given.
        [ArgumentCompleter({ param($c, $p, $word) Get-MediaPresetCompletion 'Compress-MediaItem' $word })]
        [string]$Preset,
        # Video: the encoder's quality scale (instead of -Quality's levels), a lower frame rate, a bitrate cap (4M).
        [ValidateRange(0, 63)]
        [int]$Crf,
        [ValidateRange(1, 240)]
        [double]$Fps,
        [ValidatePattern('^\d+(\.\d+)?[kKmM]?$')]
        [string]$MaxBitrate,
        [switch]$StripMetadata,
        [string]$Destination,
        [string]$NamePattern,
        [switch]$ReplaceOriginal,
        [switch]$Recurse,
        [switch]$Force,
        [switch]$PassThru,
        [switch]$AsJob
    )
    begin { $paths = [Collections.Generic.List[string]]::new(); $given = $false }
    process { if ($null -ne $LiteralPath) { $given = $true; $paths.AddRange([string[]]$LiteralPath) } }
    end {
        $resolved = $null
        if ($Preset) {
            $resolved = Resolve-MediaPreset $Preset 'Compress-MediaItem' $PSBoundParameters
            foreach ($entry in $resolved.Apply.GetEnumerator()) {
                try { Set-Variable -Name $entry.Key -Value $entry.Value -WhatIf:$false -Confirm:$false }
                catch { throw "Preset '$Preset': -$($entry.Key) $($entry.Value): $($_.Exception.Message)" }
                $PSBoundParameters[$entry.Key] = $entry.Value
            }
        }
        if (@($Quality, $TargetSize, $Crf | Where-Object { $_ }).Count -gt 1) { throw 'Give one of -Quality, -TargetSize or -Crf.' }
        $videos = [Collections.Generic.List[string]]::new()
        $groups = Group-MediaImage $paths $given -Recurse:$Recurse 'Compress-MediaItem' $videos
        if ($resolved) { Select-MediaPresetGroup $groups $videos $resolved }
        foreach ($format in @($groups.Keys)) {
            $why = switch ($format) {
                'Bmp' { 'BMP is uncompressed: Convert-MediaItem -Format png makes it far smaller, losslessly.' }
                'Heic' { 'Windows sets no HEIC quality: Convert-MediaItem -Format avif or jpg makes it smaller.' }
                'Gif' { if (-not $Palette) { 'GIF: give -Palette (fewer colours, e.g. 64) to make it smaller.' } }
                { $_ -in 'Png', 'Tiff' -and $TargetSize } { "-TargetSize works for JPEG, WebP and AVIF; $($format.ToUpperInvariant()) is lossless." }
            }
            if (-not $why) { continue }
            foreach ($file in $groups[$format]) { Write-Error -Message "$([IO.Path]::GetFileName($file)): $why" -TargetObject $file }
            $groups.Remove($format)
        }
        if (-not $groups.Count -and -not $videos.Count) { return }
        $folder = Get-MediaFolder $Destination $ReplaceOriginal
        if ($AsJob) {
            $all = @(foreach ($list in $groups.Values) { $list }) + @($videos)
            $noun = if ($all.Count -eq 1) { [IO.Path]::GetFileName($all[0]) } elseif (-not $videos.Count) { "$($all.Count) images" } else { "$($all.Count) files" }
            Start-MediaJob 'Compress-MediaItem' $PSBoundParameters $all $folder "Reduce $noun"
            return
        }
        $quality = if ($Quality) { $Quality } else { 75 }
        $results = @()
        if ($groups.Count) {
            $tool = if (@($groups.Keys | Where-Object { $_ -in 'Webp', 'Avif', 'Png', 'Gif' })) { Confirm-MediaTool } else { Get-MediaTool }
            $results = @(foreach ($format in $groups.Keys) {
                $arguments = @{ LiteralPath = $groups[$format].ToArray(); Format = $format; SkipLarger = $true }
                $suffix = switch ($format) {
                    { $_ -in 'Jpeg', 'Webp', 'Avif' } {
                        if ($TargetSize) { $arguments.TargetSize = $TargetSize; Format-MediaSuffix $TargetSize }
                        else { $arguments.Quality = $quality; "q$quality" }
                    }
                    { $_ -in 'Png', 'Gif' } {
                        if ($Palette) { $arguments.Palette = $Palette; "${Palette}c" } else { $arguments.Optimize = $true; 'opt' }
                    }
                    'Tiff' { 'opt' }
                }
                $arguments.NamePattern = if ($NamePattern) { $NamePattern } elseif ($ReplaceOriginal) { '[N]' } else { "[N]_$suffix" }
                if ($ReplaceOriginal) { $arguments.ReplaceOriginal = $true }
                if ($StripMetadata) { $arguments.StripMetadata = $true }
                if ($Force) { $arguments.Force = $true }
                if ($folder) { $arguments.Destination = $folder }
                if ($tool.Available) { $arguments.FfmpegPath = $tool.FfmpegPath }
                Convert-PcImage @arguments
            })
            if (-not ($PassThru -or $WhatIfPreference)) {
                Write-MediaSummary $results 'Reduced' '' $folder $ReplaceOriginal
                $lossless = @($results | Where-Object { $_.Format -eq 'Png' -and -not $Palette -and ($_.Status -eq 'Larger' -or ($_.Length -and $_.Length -gt 0.8 * $_.SourceLength)) })
                if ($lossless) { Write-Host '  PNG stays lossless: -Palette 256, or Convert-MediaItem -Format webp, makes it far smaller.' }
            }
        }
        if ($videos.Count) {
            $level = if ($quality -ge 85) { 'Light' } elseif ($quality -ge 65) { 'Medium' } else { 'Strong' }
            $suffix = if ($TargetSize) { Format-MediaSuffix $TargetSize } elseif ($Crf) { "crf$Crf" } else { "q$quality" }
            $bound = @{
                Fps = $(if ($Fps) { $Fps }); MaxBitrate = $MaxBitrate; StripMetadata = $StripMetadata.IsPresent
                NamePattern = $(if ($NamePattern) { $NamePattern } elseif ($ReplaceOriginal) { '[N]' } else { "[N]_$suffix" })
                ReplaceOriginal = $ReplaceOriginal.IsPresent; Force = $Force.IsPresent; PassThru = $PassThru.IsPresent
                KeepCodec = $true; SkipLarger = $true; Verb = 'Reduced'
            }
            if ($TargetSize) { $bound.TargetSize = $TargetSize } elseif ($Crf) { $bound.Crf = $Crf } else { $bound.CrfLevel = $level }
            $results += @(Convert-MediaStream $videos.ToArray() '' $folder 0 $bound)
        }
        if ($PassThru -or $WhatIfPreference) { return $results }
    }
}
# ---------------------------------------------------------------- presets (#239)

# Shipped presets: the parameters each sets, For (the kinds of file it takes; none: all) and a Description. A user
# preset with the same name replaces one (media-presets.psd1, Get-MediaPresetFile).
$script:MediaShippedPresets = [ordered]@{
    'Web image' = @{ For = 'image'; Description = 'WebP at quality 80, at most 1920 on the longest side, without metadata (no GPS).'; Format = 'webp'; Quality = 80; MaxSide = 1920; StripMetadata = $true }
    'Messenger < 25 MB' = @{ For = 'video'; Description = 'H.264 and AAC in MP4, at most 1280, under 25 MB (two passes).'; Format = 'mp4'; VideoCodec = 'h264'; AudioCodec = 'aac'; AudioBitrate = '128k'; MaxSide = 1280; TargetSize = 24MB }
    'Archive (HEVC CRF 22)' = @{ For = 'video'; Description = 'HEVC at CRF 22, slow, in MKV: audio, subtitles, chapters and HDR kept.'; Format = 'mkv'; VideoCodec = 'hevc'; Crf = 22; Speed = 'slow' }
    'Plays everywhere (H.264/AAC MP4)' = @{ For = 'video'; Description = 'H.264 and AAC in MP4 (HDR tone-mapped): any player, any phone.'; Format = 'mp4'; VideoCodec = 'h264'; AudioCodec = 'aac' }
    'GIF from clip' = @{ For = 'video'; Description = 'An animated GIF: 12 fps, at most 480 (-Start and -End cut the clip).'; Format = 'gif'; Fps = 12; MaxSide = 480 }
    'WebP from clip' = @{ For = 'video'; Description = 'An animated WebP: 15 fps, at most 640, quality 75; far smaller than a GIF.'; Format = 'webp'; Fps = 15; MaxSide = 640; Quality = 75 }
}
$script:MediaPresetCommands = @('Convert-MediaItem', 'Resize-MediaItem', 'Compress-MediaItem')
# What a preset cannot set: the files, where they go, replacing originals, how the command runs.
$script:MediaPresetBlocked = @('LiteralPath', 'Preset', 'Destination', 'ReplaceOriginal', 'Recurse', 'Force', 'PassThru', 'AsJob', 'WhatIf', 'Confirm')
# The order parameters are shown and saved in (others after, by name).
$script:MediaPresetOrder = @('Format', 'VideoCodec', 'Crf', 'Speed', 'Fps', 'TargetSize', 'MaxBitrate', 'AudioCodec', 'AudioBitrate', 'Hardware', 'Quality', 'Palette', 'Scale', 'MaxSide', 'Width', 'Height', 'Fit', 'Upscale', 'Background', 'Start', 'End', 'StripMetadata', 'NamePattern')
$script:MediaKinds = @('image', 'video', 'audio')

# The user's presets: $MediaPresetFile when set, else media-presets.psd1 next to the user's keys.ps1
# (%APPDATA%\pwshCommander).
function Get-MediaPresetFile {
    if ($script:MediaPresetFile) { return "$script:MediaPresetFile" }
    $dir = if ($env:PWSHCMD_KEYS) { [IO.Path]::GetDirectoryName($env:PWSHCMD_KEYS) } else { Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'pwshCommander' }
    Join-Path $dir 'media-presets.psd1'
}

# The user's file as a hashtable (none: empty). A file that cannot be read throws with -Strict, else warns.
function Read-MediaPresetFile([switch]$Strict) {
    $file = Get-MediaPresetFile
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return @{} }
    try { $data = Import-PowerShellDataFile -LiteralPath $file }
    catch {
        if ($Strict) { throw "${file}: $($_.Exception.Message)" }
        Write-Warning "${file}: $($_.Exception.Message)"
        return @{}
    }
    $data
}

# Every preset by name, shipped first: @{ Source = 'shipped'|'user'; Values = @{ … } }.
function Read-MediaPresets {
    $all = [ordered]@{}
    foreach ($name in $script:MediaShippedPresets.Keys) { $all[$name] = @{ Source = 'shipped'; Values = $script:MediaShippedPresets[$name] } }
    $user = Read-MediaPresetFile
    foreach ($name in @($user.Keys | Sort-Object)) {
        if ($user[$name] -isnot [hashtable]) { Write-Warning "$(Get-MediaPresetFile): '$name' is not a @{ … } of parameters."; continue }
        $all[$name] = @{ Source = 'user'; Values = $user[$name] }
    }
    $all
}

# A preset's parameters (For and Description left out), in $MediaPresetOrder.
function Get-MediaPresetValues($Values) {
    $keys = @($Values.Keys | Where-Object { $_ -notin 'For', 'Description' })
    $ordered = [ordered]@{}
    foreach ($key in $script:MediaPresetOrder) { foreach ($k in $keys) { if ($k -eq $key) { $ordered[$key] = $Values[$k] } } }
    foreach ($k in $keys | Sort-Object) { if (-not $ordered.Contains($k)) { $ordered[$k] = $Values[$k] } }
    $ordered
}

# The kinds a preset takes (For; none: all).
function Get-MediaPresetKinds($Values) { if ($Values.For) { @($Values.For | ForEach-Object { "$_".ToLowerInvariant() }) } else { $script:MediaKinds } }

# What in $Values $Command cannot take: unknown parameters and blocked ones.
function Get-MediaPresetMisfit($Values, [string]$Command) {
    $parameters = (Get-Command $Command).Parameters
    @(foreach ($key in (Get-MediaPresetValues $Values).Keys) {
        if (-not $parameters.ContainsKey($key) -or $parameters[$key].Name -in $script:MediaPresetBlocked -or $key -in [Management.Automation.PSCmdlet]::CommonParameters) { $key }
    })
}

# -Preset on a command: the values to apply (the parameters not given, as the command names them), its kinds. Throws
# for a preset that does not exist or sets what the command does not take.
function Resolve-MediaPreset([string]$Name, [string]$Command, $Bound) {
    $all = Read-MediaPresets
    if (-not $all.Contains($Name)) { throw "No preset '$Name'. Get-MediaPreset lists them: $(@($all.Keys) -join ', ')." }
    $values = $all[$Name].Values
    $blocked = @((Get-MediaPresetValues $values).Keys | Where-Object { $_ -in $script:MediaPresetBlocked })
    if ($blocked) { throw "Preset '$Name': a preset cannot set -$($blocked -join ', -')." }
    $misfit = Get-MediaPresetMisfit $values $Command
    if ($misfit) {
        $others = @($script:MediaPresetCommands | Where-Object { $_ -ne $Command -and -not (Get-MediaPresetMisfit $values $_) })
        throw "Preset '$Name' sets -$($misfit -join ', -'), which $Command does not take$(if ($others) { " (it is for $($others -join ' and '))" })."
    }
    $parameters = (Get-Command $Command).Parameters
    $apply = [ordered]@{}
    $preset = Get-MediaPresetValues $values
    foreach ($key in $preset.Keys) {
        $own = $parameters[$key].Name
        if ($Bound.ContainsKey($own)) { continue }
        $value = $preset[$key]
        if ($own -eq 'TargetSize' -and $value -is [string]) { $value = ConvertFrom-MediaBytes $value }
        $apply[$own] = $value
    }
    @{ Name = $Name; Apply = $apply; For = @(Get-MediaPresetKinds $values) }
}

# The files a preset takes; the others are errors.
function Select-MediaPresetFile($Files, $Resolved) {
    foreach ($file in $Files) {
        if ((Get-MediaKind $file) -in $Resolved.For) { $file; continue }
        Write-Error -Message "$([IO.Path]::GetFileName($file)): the preset '$($Resolved.Name)' is for $(Format-MediaKinds $Resolved.For)." -TargetObject $file
    }
}

# The same for Resize-MediaItem and Compress-MediaItem: images by format in $Groups, videos in $Videos.
function Select-MediaPresetGroup($Groups, $Videos, $Resolved) {
    $why = "the preset '$($Resolved.Name)' is for $(Format-MediaKinds $Resolved.For)."
    if ('image' -notin $Resolved.For) {
        foreach ($list in @($Groups.Values)) { foreach ($file in $list) { Write-Error -Message "$([IO.Path]::GetFileName($file)): $why" -TargetObject $file } }
        $Groups.Clear()
    }
    if ('video' -notin $Resolved.For) {
        foreach ($file in $Videos) { Write-Error -Message "$([IO.Path]::GetFileName($file)): $why" -TargetObject $file }
        $Videos.Clear()
    }
}

function Format-MediaKinds([string[]]$Kinds) { @($Kinds | ForEach-Object { @{ image = 'images'; video = 'video'; audio = 'audio' }[$_] }) -join ' and ' }

# A value as PowerShell writes it: $true, 1.5, 'text' (quoted), @('a', 'b'); bytes (-Key TargetSize) as 25MB or 500KB.
function ConvertTo-MediaLiteral($Value, [string]$Key) {
    if ($Value -is [Management.Automation.SwitchParameter]) { $Value = $Value.IsPresent }
    if ($Value -is [bool]) { return $(if ($Value) { '$true' } else { '$false' }) }
    if ($Value -is [array]) { return '@(' + (@($Value | ForEach-Object { ConvertTo-MediaLiteral $_ }) -join ', ') + ')' }
    if ($Value -is [long] -or $Value -is [int]) {
        if ($Key -eq 'TargetSize' -and $Value -ne 0 -and $Value % 1MB -eq 0) { return "$($Value / 1MB)MB" }
        if ($Key -eq 'TargetSize' -and $Value -ne 0 -and $Value % 1KB -eq 0) { return "$($Value / 1KB)KB" }
        return "$Value"
    }
    if ($Value -is [double] -or $Value -is [single] -or $Value -is [decimal]) { return $Value.ToString([Globalization.CultureInfo]::InvariantCulture) }
    [PwshCommander.Bridge.Engine]::Quote("$Value")
}

# A parameter as typed: -Switch, -Number 80, -Size 2MB, -Word mp4, -Text 'quoted'.
function Format-MediaArgument([string]$Key, $Value) {
    if ($Value -is [Management.Automation.SwitchParameter]) { $Value = $Value.IsPresent }
    if ($Value -is [bool]) { return $(if ($Value) { "-$Key" } else { "-${Key}:`$false" }) }
    if ($Value -is [long] -or $Value -is [int] -or $Value -is [double]) { return "-$Key $(ConvertTo-MediaLiteral $Value $Key)" }
    if ("$Value" -cmatch '^[A-Za-z][A-Za-z0-9]*$') { return "-$Key $Value" }
    "-$Key $(ConvertTo-MediaLiteral "$Value")"
}

# Tab completion of -Preset: the presets $Command takes, quoted.
function Get-MediaPresetCompletion([string]$Command, [string]$Word) {
    $prefix = $Word.Trim("'", '"')
    foreach ($preset in Get-MediaPreset -WarningAction Ignore) {
        if ($Command -notin $preset.Commands -or $preset.Name -notlike "$prefix*") { continue }
        $text = [PwshCommander.Bridge.Engine]::Quote($preset.Name)
        [Management.Automation.CompletionResult]::new($text, $preset.Name, 'ParameterValue', $(if ($preset.Description) { $preset.Description } else { $preset.Settings }))
    }
}

<#
.SYNOPSIS
Lists the media presets: shipped ones and your own.
.DESCRIPTION
A preset is a name for parameters of Convert-MediaItem, Resize-MediaItem or Compress-MediaItem: -Preset 'Web image'
starts from its values, and the parameters given win. Your own are in media-presets.psd1 next to your keys.ps1
(%APPDATA%\pwshCommander; Save-MediaPreset writes it), as data:
@{ 'Thumbnail' = @{ For = 'image'; Format = 'jpg'; MaxSide = 320; Quality = 85 } }. One with a shipped name replaces
it. Each row says where it comes from (Source), the kinds of file it takes (For), the commands that take it and its
parameters as typed (Settings).
#>
function Get-MediaPreset {
    [CmdletBinding()]
    param(
        # The name; wildcards work.
        [Parameter(Position = 0)]
        [SupportsWildcards()]
        [string]$Name = '*'
    )
    Initialize-MediaTypeData
    $all = Read-MediaPresets
    $found = $false
    foreach ($key in $all.Keys) {
        if ($key -notlike $Name) { continue }
        $found = $true
        $values = $all[$key].Values
        $parameters = Get-MediaPresetValues $values
        [pscustomobject]@{
            PSTypeName = 'Media.Preset'
            Name = $key
            Source = $all[$key].Source
            For = @(Get-MediaPresetKinds $values)
            Commands = @($script:MediaPresetCommands | Where-Object { -not (Get-MediaPresetMisfit $values $_) })
            Settings = @($parameters.Keys | ForEach-Object { Format-MediaArgument $_ $parameters[$_] }) -join ' '
            Description = "$($values.Description)"
            Parameters = $parameters
        }
    }
    if (-not $found -and -not [WildcardPattern]::ContainsWildcardCharacters($Name)) {
        Write-Error -Message "No preset '$Name'. Get-MediaPreset lists them." -TargetObject $Name
    }
}

<#
.SYNOPSIS
Saves a media preset of your own (media-presets.psd1).
.DESCRIPTION
-Parameters are the values, as for Convert-MediaItem, Resize-MediaItem or Compress-MediaItem:
@{ Format = 'webp'; Quality = 80; MaxSide = 1920 }. -For the kinds of file it takes (none: all). A preset of yours
with that name is replaced; a shipped one is hidden by it. The file is written again as data (its comments are not
kept).
#>
function Save-MediaPreset {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0)]
        [ValidateNotNullOrEmpty()]
        [string]$Name,
        [Parameter(Mandatory, Position = 1)]
        [hashtable]$Parameters,
        [ValidateSet('image', 'video', 'audio')]
        [string[]]$For,
        [string]$Description
    )
    $values = Get-MediaPresetValues $Parameters
    if (-not $values.Count) { throw 'Give the parameters the preset sets: @{ Format = ''webp''; Quality = 80 }.' }
    $blocked = @($values.Keys | Where-Object { $_ -in $script:MediaPresetBlocked })
    if ($blocked) { throw "A preset cannot set -$($blocked -join ', -')." }
    foreach ($key in $values.Keys) {
        $value = $values[$key]
        if (-not ($value -is [string] -or $value -is [ValueType])) {
            throw "-${key}: a preset holds a single value (text, a number, `$true)."
        }
    }
    $fits = @($script:MediaPresetCommands | Where-Object { -not (Get-MediaPresetMisfit $values $_) })
    if (-not $fits) {
        $unknown = @($values.Keys | Where-Object { $k = $_; -not @($script:MediaPresetCommands | Where-Object { (Get-Command $_).Parameters.ContainsKey($k) }) })
        throw $(if ($unknown) { "No media command takes -$($unknown -join ', -')." } else { 'No single media command takes all of these parameters (Convert-MediaItem, Resize-MediaItem or Compress-MediaItem).' })
    }
    $file = Get-MediaPresetFile
    $user = Read-MediaPresetFile -Strict
    foreach ($key in @($user.Keys)) { if ($key -eq $Name) { $user.Remove($key) } }
    $entry = [ordered]@{}
    if ($Description) { $entry.Description = $Description }
    if ($For) { $entry.For = @($For | Select-Object -Unique) }
    foreach ($key in $values.Keys) { $entry[$key] = $values[$key] }
    $user[$Name] = $entry
    if (-not $PSCmdlet.ShouldProcess($file, "Save the media preset '$Name'")) { return }
    Write-MediaPresetFile $file $user
    Write-Host "Saved the preset '$Name' in $file."
}

<#
.SYNOPSIS
Removes a media preset of your own (media-presets.psd1); a shipped one it had replaced comes back.
#>
function Remove-MediaPreset {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory, Position = 0, ValueFromPipelineByPropertyName)]
        [string]$Name
    )
    process {
        $file = Get-MediaPresetFile
        $user = Read-MediaPresetFile -Strict
        $key = @($user.Keys | Where-Object { $_ -eq $Name }) | Select-Object -First 1
        if (-not $key) {
            $why = if ($script:MediaShippedPresets.Contains($Name)) { "'$Name' is shipped: it cannot be removed (a preset of yours with its name replaces it)." } else { "No preset of yours named '$Name'." }
            Write-Error -Message $why -TargetObject $Name
            return
        }
        if (-not $PSCmdlet.ShouldProcess($file, "Remove the media preset '$key'")) { return }
        $user.Remove($key)
        Write-MediaPresetFile $file $user
        Write-Host "Removed the preset '$key' from $file."
    }
}

# Writes the user's presets as data (atomically: a temporary file renamed over it).
function Write-MediaPresetFile([string]$File, $Presets) {
    $lines = [Collections.Generic.List[string]]::new()
    $lines.Add("# pwshCommander's media presets: Get-MediaPreset lists them, -Preset 'Name' uses one, Save-MediaPreset adds one.")
    $lines.Add('# Data only. Each is the parameters of Convert-MediaItem, Resize-MediaItem or Compress-MediaItem it sets, with For')
    $lines.Add('# (image, video, audio) and a Description if you like; one with a shipped name replaces it.')
    $lines.Add('@{')
    foreach ($name in @($Presets.Keys | Sort-Object)) {
        $values = $Presets[$name]
        $parts = [Collections.Generic.List[string]]::new()
        foreach ($meta in 'Description', 'For') { if ($values.Contains($meta)) { $parts.Add("$meta = $(ConvertTo-MediaLiteral $values[$meta])") } }
        $parameters = Get-MediaPresetValues $values
        foreach ($key in $parameters.Keys) { $parts.Add("$key = $(ConvertTo-MediaLiteral $parameters[$key] $key)") }
        $lines.Add("    $(ConvertTo-MediaLiteral $name) = @{ $($parts -join '; ') }")
    }
    $lines.Add('}')
    $dir = [IO.Path]::GetDirectoryName($File)
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir -Force }
    $temporary = "$File.tmp"
    [IO.File]::WriteAllText($temporary, ($lines -join "`r`n") + "`r`n", [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $File -Force
}

# ---------------------------------------------------------------- extras (#242)

# The media files a command works on: the paths given (folders: their media files, -Recurse also below), else the
# selection. A path it cannot use is an error; the rest go on.
function Get-MediaInput([string[]]$Paths, [bool]$Given, [switch]$Recurse, [string]$Command) {
    if (-not $Given) {
        # -ValueOnly writes the array as one object: unrolled through a variable.
        $chosen = Get-Variable -Name selPaths -Scope Global -ValueOnly -ErrorAction Ignore
        $Paths = @(foreach ($p in $chosen) { "$p" })
        if (-not $Paths) { throw "${Command}: give the files (or select them in the panel)." }
    }
    foreach ($path in $Paths) {
        try { Get-MediaFile $path -Recurse:$Recurse }
        catch { Write-Error -Message $_.Exception.Message -TargetObject $path }
    }
}

# "photo.jpg" or "3 files", for a job's name.
function Format-MediaJobNoun([string[]]$Files) { if ($Files.Count -eq 1) { [IO.Path]::GetFileName($Files[0]) } else { "$($Files.Count) files" } }

# The summary of Remove-MediaMetadata, Set-MediaOrientation and Export-MediaAudio: what was done and where, what was
# left alone, and each file's note. $Extra: lines after the summary.
function Write-MediaEditSummary($Results, [string]$Did, [string]$Folder, [bool]$Replace, [string[]]$Extra) {
    Set-MediaCursor $Results
    $done = @($Results | Where-Object Status -in 'Converted', 'Replaced')
    $unchanged = @($Results | Where-Object Status -eq 'Unchanged')
    $skipped = @($Results | Where-Object Status -eq 'Skipped')
    if ($done) {
        $noun = if ($done.Count -eq 1) { 'file' } else { 'files' }
        if ($Replace) { Write-Host "$Did $($done.Count) $noun in place; originals in the Recycle Bin." }
        else { Write-Host "$Did $($done.Count) $noun$(if ($Folder) { " in $Folder" })." }
    }
    if ($unchanged) { Write-Host "Left alone: $($unchanged.Count) (nothing to change): $(($unchanged | ForEach-Object { [IO.Path]::GetFileName($_.Source) }) -join ', ')." }
    if ($skipped) { Write-Host "Skipped $($skipped.Count) (already there)." }
    foreach ($row in $done | Where-Object Note) { Write-Host "  $($row.Name): $($row.Note)" }
    foreach ($line in $Extra) { Write-Host "  $line" }
}

# Tags that say nothing about the person or the camera (the container's brand, a track's language and handler,
# Matroska's statistics); they are not listed as removed.
$script:MediaPlainTags = @('major_brand', 'minor_version', 'compatible_brands', 'encoder', 'language', 'handler_name', 'vendor_id')

# How Remove-MediaMetadata copies a video or audio file: every stream copied (no re-encode) but data tracks (GPS,
# telemetry), no global or track tags but each track's language, and bit-exact (no encoder tag). Empty: nothing to
# remove.
function New-MediaStripPlan([string]$Path, $Tool) {
    $json = Get-MediaProbe $Path $Tool -Force
    $info = Read-MediaProbe $Path (Get-MediaKind $Path) $Tool $json
    $out = [Collections.Generic.List[string]]::new()
    $out.AddRange([string[]]@('-map', '0', '-map', '-0:d?', '-c', 'copy', '-map_metadata', '-1', '-fflags', '+bitexact'))
    $tags = [Collections.Generic.List[string]]::new()
    $format = $json['format']
    if ($format -and $format['tags']) {
        foreach ($key in $format['tags'].Keys) { if ($key -notin $script:MediaPlainTags) { $tags.Add($key) } }
    }
    $n = 0
    $data = 0
    foreach ($stream in @($json['streams'])) {
        if ($stream['codec_type'] -eq 'data') { $data++; continue }
        $streamTags = $stream['tags']
        if ($streamTags) {
            foreach ($key in $streamTags.Keys) {
                if ($key -notin $script:MediaPlainTags -and $key -notmatch '^(DURATION|BPS|NUMBER_OF_|_STATISTICS_)') { $tags.Add($key) }
            }
            $language = $streamTags['language']
            if ($language -and $language -ne 'und') { $out.AddRange([string[]]@("-metadata:s:$n", "language=$language")) }
        }
        $n++
    }
    $names = @($tags | ForEach-Object { $_ -replace '^com\.apple\.quicktime\.', '' } | Sort-Object -Unique)
    if ($names.Count -gt 6) { $names = @($names[0..5]) + '…' }
    $removed = @()
    if ($names) { $removed += $names -join ', ' }
    if ($data) { $removed += "$data data track$(if ($data -gt 1) { 's' }) (GPS, telemetry)" }
    [pscustomobject]@{
        Source = $Path
        Arguments = $out.ToArray()
        InputArguments = @()
        Duration = $info.Duration
        Note = if ($removed) { "removed $($removed -join '; '); streams copied" } else { 'nothing to change' }
        Empty = -not $removed
    }
}

# Whether this ffmpeg sets a video's rotation without re-encoding (-display_rotation, ffmpeg 7 and later); read once.
function Test-MediaDisplayRotation($Tool) {
    if ($script:MediaDisplayRotationOf -ne $Tool.FfmpegPath) {
        $help = Invoke-MediaProcess $Tool.FfmpegPath @('-hide_banner', '-h', 'full')
        $script:MediaDisplayRotation = $help.Output -match '(?m)^-display_rotation'
        $script:MediaDisplayRotationOf = $Tool.FfmpegPath
    }
    $script:MediaDisplayRotation
}

# Whether a video stream's display matrix mirrors it (a negative determinant): its rotation alone does not say how
# it is shown.
function Test-MediaMirrored($Video) {
    $matrix = @($Video['side_data_list']) | Where-Object { $_ -and $_['displaymatrix'] } | Select-Object -First 1
    if (-not $matrix) { return $false }
    $rows = @([regex]::Matches("$($matrix['displaymatrix'])", '(?m)^\s*[0-9a-f]+:\s+(-?\d+)\s+(-?\d+)'))
    if ($rows.Count -lt 2) { return $false }
    $a, $b = [double]$rows[0].Groups[1].Value, [double]$rows[0].Groups[2].Value
    $c, $d = [double]$rows[1].Groups[1].Value, [double]$rows[1].Groups[2].Value
    ($a * $d - $b * $c) -lt 0
}

# ffmpeg's filters for a mirror, then a clockwise turn, of the picture as shown.
function Get-MediaTransform([int]$Rotate, [string]$Flip) {
    $parts = @()
    if ($Flip -eq 'Horizontal') { $parts += 'hflip' } elseif ($Flip -eq 'Vertical') { $parts += 'vflip' }
    switch ((($Rotate % 360) + 360) % 360) {
        90 { $parts += 'transpose=clock' }
        180 { $parts += 'hflip,vflip' }
        270 { $parts += 'transpose=cclock' }
    }
    $parts -join ','
}

# How Set-MediaOrientation turns a video without re-encoding: its rotation set (the turn added to the one it has),
# streams copied. $null when it must be encoded again (a mirror, an ffmpeg before 7, a mirrored display matrix).
function New-MediaTurnPlan([string]$Path, $Tool, [int]$Rotate, [string]$Flip) {
    $json = Get-MediaProbe $Path $Tool -Force
    $info = Read-MediaProbe $Path (Get-MediaKind $Path) $Tool $json
    $video = Get-MediaVideoStream $json
    if (-not $video) { throw 'No video to turn.' }
    $extension = [IO.Path]::GetExtension($Path).TrimStart('.').ToLowerInvariant()
    if (-not $script:MediaKeepContainer[$extension]) { throw "$($extension.ToUpperInvariant()) is not turned here (Convert-MediaItem -Format mp4 or mkv first)." }
    if ($Flip -or -not (Test-MediaDisplayRotation $Tool) -or (Test-MediaMirrored $video)) { return }
    $turn = (([int]$info.Rotation + $Rotate) % 360 + 360) % 360
    [pscustomobject]@{
        Source = $Path
        # ffmpeg's display rotation is counter-clockwise.
        InputArguments = @("-display_rotation:$($video['index'])", "$(-$turn)")
        Arguments = @('-map', '0', '-c', 'copy', '-map_metadata', '0')
        Duration = $info.Duration
        Note = "shown turned $turn° (rotation flag, no re-encode)"
        Empty = $false
    }
}

# Remove-MediaMetadata and Set-MediaOrientation for video and audio: the streams copied by Invoke-PcFfmpeg without
# their tags or with the rotation set; a turn the file cannot hold as a flag is encoded again (Convert-MediaStream:
# the source's codec, light). Returns the rows; with -ReplaceOriginal, a file with nothing to remove is left alone.
function Invoke-MediaStreamEdit([string[]]$Files, [string]$Mode, [string]$Folder, [string]$Pattern, [bool]$Replace, [bool]$Force, [int]$Rotate, [string]$Flip) {
    $tool = Confirm-MediaTool
    $rows = [Collections.Generic.List[object]]::new()
    $plans = [Collections.Generic.List[object]]::new()
    $encode = [Collections.Generic.List[string]]::new()
    foreach ($file in $Files) {
        try {
            $plan = if ($Mode -eq 'Strip') { New-MediaStripPlan $file $tool } else { New-MediaTurnPlan $file $tool $Rotate $Flip }
            if (-not $plan) { $encode.Add($file); continue }
            $base = $Pattern -replace '\[N\]', ([IO.Path]::GetFileNameWithoutExtension($file) -replace '\$', '$$$$')
            $dir = if ($Folder -and -not $Replace) { $Folder } else { [IO.Path]::GetDirectoryName($file) }
            # (Not $target: the selection variables are AllScope.)
            $written = Join-Path $dir "$base$([IO.Path]::GetExtension($file))"
            if ($Replace -and $plan.Empty) {
                $rows.Add([pscustomobject]@{ Status = 'Unchanged'; Source = $file; Path = $written; Name = [IO.Path]::GetFileName($written); Note = $plan.Note })
                continue
            }
            $plans.Add(($plan | Add-Member -NotePropertyName Target -NotePropertyValue $written -PassThru))
        } catch {
            Write-Error -Message "$([IO.Path]::GetFileName($file)): $($_.Exception.Message)" -TargetObject $file
        }
    }
    if ($plans.Count) {
        $activity = if ($Mode -eq 'Strip') { 'Removing metadata' } else { 'Turning' }
        foreach ($row in @($plans | Invoke-PcFfmpeg -FfmpegPath $tool.FfmpegPath -Activity $activity -Force:$Force -ReplaceOriginal:$Replace -AllowLarger:$Replace)) { $rows.Add($row) }
    }
    if ($encode.Count) {
        $bound = @{
            Transform = Get-MediaTransform $Rotate $Flip; KeepCodec = $true; CrfLevel = 'Light'; NamePattern = $Pattern
            ReplaceOriginal = $Replace; AllowLarger = $Replace; Force = $Force; PassThru = $true; Verb = 'Turned'
        }
        foreach ($row in @(Convert-MediaStream $encode.ToArray() '' $Folder 0 $bound)) { $rows.Add($row) }
    }
    $rows
}

<#
.SYNOPSIS
Removes metadata from images, video and audio: location, camera, dates, titles, comments.
.DESCRIPTION
JPEG, PNG and WebP lose their EXIF (with GPS), XMP, IPTC, comments and text without being encoded again (the bridge's
Edit-PcImageMetadata): the picture's bytes stay as they are, and so do the colour profile and the orientation. TIFF
is written again by Windows without metadata (losing nothing), HEIC and AVIF are encoded again (quality 90). Video and
audio are copied stream by stream (no re-encode) without their tags (title, location, dates, camera) and without
data tracks (GPS, telemetry); each track's language and the chapters stay. Other images are errors. New files: by
default next to each file (-Destination $target: the other panel) as name_clean.jpg (-NamePattern; [N] is the name).
-ReplaceOriginal cleans each file in place (the original to the Recycle Bin; a file with nothing to remove is left
alone). -WhatIf lists the plan; -PassThru returns the rows. Without paths, the selection; folders give their media
files (-Recurse: also below). -AsJob runs it as a background job.
#>
function Remove-MediaMetadata {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
        [string]$Destination,
        [string]$NamePattern,
        [switch]$ReplaceOriginal,
        [switch]$Recurse,
        [switch]$Force,
        [switch]$PassThru,
        [switch]$AsJob
    )
    begin { $paths = [Collections.Generic.List[string]]::new(); $given = $false }
    process { if ($null -ne $LiteralPath) { $given = $true; $paths.AddRange([string[]]$LiteralPath) } }
    end {
        $folder = Get-MediaFolder $Destination $ReplaceOriginal
        $files = @(Get-MediaInput $paths $given -Recurse:$Recurse 'Remove-MediaMetadata')
        if (-not $files) { return }
        if ($AsJob) {
            Start-MediaJob 'Remove-MediaMetadata' $PSBoundParameters $files $folder "Remove metadata: $(Format-MediaJobNoun $files)"
            return
        }
        $pattern = if ($NamePattern) { $NamePattern } elseif ($ReplaceOriginal) { '[N]' } else { '[N]_clean' }
        $lossless = [Collections.Generic.List[string]]::new()
        $encoded = [ordered]@{}
        $streams = [Collections.Generic.List[string]]::new()
        foreach ($file in $files) {
            if ((Get-MediaKind $file) -ne 'image') { $streams.Add($file); continue }
            $extension = [IO.Path]::GetExtension($file).TrimStart('.').ToLowerInvariant()
            if ($extension -in 'jpg', 'jpeg', 'jfif', 'png', 'webp') { $lossless.Add($file); continue }
            $format = @{ tif = 'Tiff'; tiff = 'Tiff'; heic = 'Heic'; heif = 'Heic'; hif = 'Heic'; avif = 'Avif' }[$extension]
            if (-not $format) {
                Write-Error -Message "$($extension.ToUpperInvariant()) is not cleaned here: $([IO.Path]::GetFileName($file)) (Convert-MediaItem -Format png -StripMetadata writes a copy without metadata)." -TargetObject $file
                continue
            }
            if (-not $encoded.Contains($format)) { $encoded[$format] = [Collections.Generic.List[string]]::new() }
            $encoded[$format].Add($file)
        }
        $common = @{ NamePattern = $pattern }
        if ($ReplaceOriginal) { $common.ReplaceOriginal = $true }
        if ($Force) { $common.Force = $true }
        if ($folder) { $common.Destination = $folder }
        $results = [Collections.Generic.List[object]]::new()
        $extra = @()
        if ($lossless.Count) { foreach ($row in @(Edit-PcImageMetadata $lossless.ToArray() -Strip @common)) { $results.Add($row) } }
        foreach ($format in $encoded.Keys) {
            $arguments = @{ LiteralPath = $encoded[$format].ToArray(); Format = $format; StripMetadata = $true } + $common
            if ($ReplaceOriginal) { $arguments.AllowLarger = $true }
            if ($format -eq 'Avif') { $arguments.Quality = 90; $arguments.FfmpegPath = (Confirm-MediaTool).FfmpegPath }
            foreach ($row in @(Convert-PcImage @arguments)) { $results.Add($row) }
            if ($format -ne 'Tiff') { $extra += "$($format.ToUpperInvariant()) is encoded again to leave its metadata out." }
        }
        if ($streams.Count) { foreach ($row in @(Invoke-MediaStreamEdit $streams.ToArray() 'Strip' $folder $pattern $ReplaceOriginal $Force)) { $results.Add($row) } }
        if ($PassThru -or $WhatIfPreference) { return $results.ToArray() }
        Write-MediaEditSummary $results 'Removed metadata from' $folder $ReplaceOriginal $extra
    }
}

<#
.SYNOPSIS
Turns and mirrors images and videos.
.DESCRIPTION
-Rotate 90, 180 or 270 (clockwise; -90 is 270) and/or -Flip Horizontal|Vertical (mirrored first, then turned), of
the picture as it is shown. JPEG turns without losing anything: its EXIF orientation flag is set (the bridge's
Edit-PcImageMetadata). Other images are written again (PNG, TIFF, BMP and GIF lose nothing; WebP, AVIF and HEIC are
encoded again at quality 92). Videos (mp4, m4v, mov, mkv, webm) turn without re-encoding: their rotation flag is set
(ffmpeg 7 and later); a mirror is encoded again (the source's codec, light compression), audio copied. Audio is an
error. New files: by default next to each file (-Destination $target: the other panel) as name_r90.jpg, name_flipH.mp4
(-NamePattern). -ReplaceOriginal turns each file in place (the original to the Recycle Bin), as the item menu's
Rotate ▸ does. -WhatIf lists the plan; -PassThru returns the rows. Without paths, the selection. -AsJob runs it as a
background job.
#>
function Set-MediaOrientation {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
        # Clockwise degrees: 90, 180, 270 (-90 is 270).
        [ValidateSet(90, 180, 270, -90)]
        [int]$Rotate,
        # A mirror, before the turn: Horizontal (left and right) or Vertical (top and bottom).
        [ValidateSet('Horizontal', 'Vertical')]
        [string]$Flip,
        [string]$Destination,
        [string]$NamePattern,
        [switch]$ReplaceOriginal,
        [switch]$Recurse,
        [switch]$Force,
        [switch]$PassThru,
        [switch]$AsJob
    )
    begin { $paths = [Collections.Generic.List[string]]::new(); $given = $false }
    process { if ($null -ne $LiteralPath) { $given = $true; $paths.AddRange([string[]]$LiteralPath) } }
    end {
        if (-not $Rotate -and -not $Flip) { throw 'Give -Rotate 90|180|270 and/or -Flip Horizontal|Vertical.' }
        $turn = (($Rotate % 360) + 360) % 360
        $folder = Get-MediaFolder $Destination $ReplaceOriginal
        $files = @(Get-MediaInput $paths $given -Recurse:$Recurse 'Set-MediaOrientation')
        if (-not $files) { return }
        if ($AsJob) {
            Start-MediaJob 'Set-MediaOrientation' $PSBoundParameters $files $folder "Turn $(Format-MediaJobNoun $files)"
            return
        }
        $suffix = @($(if ($Flip) { "flip$($Flip.Substring(0, 1))" }), $(if ($turn) { "r$turn" })) -join '_' -replace '^_|_$', ''
        $pattern = if ($NamePattern) { $NamePattern } elseif ($ReplaceOriginal) { '[N]' } else { "[N]_$suffix" }
        $lossless = [Collections.Generic.List[string]]::new()
        $encoded = [ordered]@{}
        $videos = [Collections.Generic.List[string]]::new()
        foreach ($file in $files) {
            $name = [IO.Path]::GetFileName($file)
            $kind = Get-MediaKind $file
            if ($kind -eq 'audio') { Write-Error -Message "Audio has no picture to turn: $name." -TargetObject $file; continue }
            if ($kind -eq 'video') { $videos.Add($file); continue }
            $extension = [IO.Path]::GetExtension($file).TrimStart('.').ToLowerInvariant()
            if ($extension -in 'jpg', 'jpeg', 'jfif') { $lossless.Add($file); continue }
            $format = $script:MediaKeepFormat[$extension]
            if (-not $format) { Write-Error -Message "$($extension.ToUpperInvariant()) is not turned here: $name (Convert-MediaItem -Format png first)." -TargetObject $file; continue }
            if (-not $encoded.Contains($format)) { $encoded[$format] = [Collections.Generic.List[string]]::new() }
            $encoded[$format].Add($file)
        }
        $common = @{ NamePattern = $pattern }
        if ($ReplaceOriginal) { $common.ReplaceOriginal = $true }
        if ($Force) { $common.Force = $true }
        if ($folder) { $common.Destination = $folder }
        $how = @{}
        if ($turn) { $how.Rotate = $turn }
        if ($Flip) { $how.Flip = $Flip }
        $results = [Collections.Generic.List[object]]::new()
        $extra = @()
        if ($lossless.Count) { foreach ($row in @(Edit-PcImageMetadata $lossless.ToArray() @how @common)) { $results.Add($row) } }
        foreach ($format in $encoded.Keys) {
            $arguments = @{ LiteralPath = $encoded[$format].ToArray(); Format = $format } + $how + $common
            if ($ReplaceOriginal) { $arguments.AllowLarger = $true }
            if ($format -in 'Webp', 'Avif') { $arguments.Quality = 92; $arguments.FfmpegPath = (Confirm-MediaTool).FfmpegPath }
            foreach ($row in @(Convert-PcImage @arguments)) { $results.Add($row) }
            if ($format -in 'Webp', 'Avif', 'Heic') { $extra += "$($format.ToUpperInvariant()) has no orientation flag: encoded again (quality 92)." }
        }
        if ($videos.Count) { foreach ($row in @(Invoke-MediaStreamEdit $videos.ToArray() 'Turn' $folder $pattern $ReplaceOriginal $Force $turn $Flip)) { $results.Add($row) } }
        if ($PassThru -or $WhatIfPreference) { return $results.ToArray() }
        Write-MediaEditSummary $results 'Turned' $folder $ReplaceOriginal $extra
    }
}

# The audio format that takes a codec as it is (no re-encode); others are encoded as AAC into m4a.
$script:MediaAudioHome = @{ aac = 'm4a'; alac = 'm4a'; mp3 = 'mp3'; opus = 'opus'; flac = 'flac'; pcm_s16le = 'wav'; pcm_s24le = 'wav'; pcm_s32le = 'wav'; pcm_f32le = 'wav'; pcm_u8 = 'wav' }

<#
.SYNOPSIS
Extracts the audio of videos into audio files.
.DESCRIPTION
The first audio track of each video, by default into the format that takes it as it is (copied, no re-encode): AAC
and ALAC into m4a, MP3 into mp3, Opus into opus, FLAC into flac, PCM into wav; any other codec is encoded as AAC into
m4a. -Format m4a|mp3|opus|flac|wav chooses (encoded when the track does not fit; -AudioCodec, -AudioBitrate 192k).
-Start and -End cut (seconds, m:ss, h:mm:ss). Cover art and tags are kept (-StripMetadata: none). New files: by
default next to each video (-Destination $target: the other panel) as name.m4a (-NamePattern); the video stays. -WhatIf
lists the plan; -PassThru returns the rows. Without paths, the selection. -AsJob runs it as a background job.
#>
function Export-MediaAudio {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
        [ValidateSet('auto', 'm4a', 'mp3', 'opus', 'flac', 'wav')]
        [string]$Format = 'auto',
        [ValidateSet('aac', 'opus', 'mp3', 'flac', 'copy')]
        [string]$AudioCodec,
        [string]$AudioBitrate,
        [string]$Start,
        [string]$End,
        [switch]$StripMetadata,
        [string]$Destination,
        [string]$NamePattern,
        [switch]$Recurse,
        [switch]$Force,
        [switch]$PassThru,
        [switch]$AsJob
    )
    begin { $paths = [Collections.Generic.List[string]]::new(); $given = $false }
    process { if ($null -ne $LiteralPath) { $given = $true; $paths.AddRange([string[]]$LiteralPath) } }
    end {
        $folder = Get-MediaFolder $Destination $false
        $videos = @(foreach ($file in @(Get-MediaInput $paths $given -Recurse:$Recurse 'Export-MediaAudio')) {
                $name = [IO.Path]::GetFileName($file)
                switch (Get-MediaKind $file) {
                    'video' { $file }
                    'audio' { Write-Error -Message "Already audio: $name (Convert-MediaItem -Format mp3 changes its format)." -TargetObject $file }
                    default { Write-Error -Message "Not a video: $name." -TargetObject $file }
                }
            })
        if (-not $videos) { return }
        if ($AsJob) {
            Start-MediaJob 'Export-MediaAudio' $PSBoundParameters $videos $folder "Extract audio: $(Format-MediaJobNoun $videos)"
            return
        }
        $tool = Confirm-MediaTool
        $groups = [ordered]@{}
        foreach ($file in $videos) {
            # (Not $target: the selection variables are AllScope.)
            $into = $Format
            if ($into -eq 'auto') {
                if ($AudioCodec -and $AudioCodec -ne 'copy') { $into = @{ aac = 'm4a'; opus = 'opus'; mp3 = 'mp3'; flac = 'flac' }[$AudioCodec] }
                else {
                    try { $json = Get-MediaProbe $file $tool -Force }
                    catch { Write-Error -Message "$([IO.Path]::GetFileName($file)): $($_.Exception.Message)" -TargetObject $file; continue }
                    $audio = @($json['streams']) | Where-Object { $_['codec_type'] -eq 'audio' } | Select-Object -First 1
                    if (-not $audio) { Write-Error -Message "$([IO.Path]::GetFileName($file)): No audio." -TargetObject $file; continue }
                    $into = $script:MediaAudioHome["$($audio['codec_name'])"]
                    if (-not $into) { $into = 'm4a' }
                }
            }
            if (-not $groups.Contains($into)) { $groups[$into] = [Collections.Generic.List[string]]::new() }
            $groups[$into].Add($file)
        }
        $bound = @{
            AudioCodec = $AudioCodec; AudioBitrate = $AudioBitrate; Start = $Start; End = $End; StripMetadata = $StripMetadata.IsPresent
            NamePattern = $(if ($NamePattern) { $NamePattern } else { '[N]' }); Force = $Force.IsPresent; PassThru = $true
        }
        $results = [Collections.Generic.List[object]]::new()
        foreach ($into in $groups.Keys) { foreach ($row in @(Convert-MediaStream $groups[$into].ToArray() $into $folder 0 $bound)) { $results.Add($row) } }
        if ($PassThru -or $WhatIfPreference) { return $results.ToArray() }
        Write-MediaEditSummary $results 'Extracted the audio of' $folder $false
    }
}

# ---------------------------------------------------------------- contact sheets (#242)

# The most pixels a contact sheet may have (GDI+ cannot hold much more in one bitmap).
$script:MediaSheetMaxPixels = 120000000

# Draws a contact sheet into $Path (.jpg at quality 90, or .png): $Tiles (Path, Caption) in a grid of $Columns cells
# of $CellWidth × $CellHeight, each picture fitted and centred in its cell, its caption under it, $Header above all.
function Save-MediaSheet($Tiles, [int]$Columns, [int]$CellWidth, [int]$CellHeight, [string]$Header, [bool]$Captions, [string]$Path) {
    Add-Type -AssemblyName System.Drawing
    $gap = [Math]::Max(4, [int]($CellWidth / 40))
    $font = [Drawing.Font]::new('Segoe UI', [float][Math]::Max(11, $CellWidth / 26), [Drawing.GraphicsUnit]::Pixel)
    $headFont = [Drawing.Font]::new('Segoe UI Semibold', [float]($font.Size * 1.3), [Drawing.GraphicsUnit]::Pixel)
    $rows = [int][Math]::Ceiling($Tiles.Count / $Columns)
    $captionHeight = if ($Captions) { [int][Math]::Ceiling($font.GetHeight()) + 2 } else { 0 }
    $headHeight = if ($Header) { [int][Math]::Ceiling($headFont.GetHeight()) + $gap } else { 0 }
    $width = $Columns * ($CellWidth + $gap) + $gap
    $height = $gap + $headHeight + $rows * ($CellHeight + $captionHeight + $gap)
    if ([long]$width * $height -gt $script:MediaSheetMaxPixels) {
        $font.Dispose(); $headFont.Dispose()
        throw "The sheet would be $width × $height pixels: give fewer pictures, a smaller -TileWidth or more -Columns."
    }
    $sheet = [Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [Drawing.Graphics]::FromImage($sheet)
    $format = [Drawing.StringFormat]::new()
    try {
        $g.Clear([Drawing.Color]::FromArgb(24, 22, 20))
        $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
        $format.Trimming = [Drawing.StringTrimming]::EllipsisCharacter
        $format.FormatFlags = [Drawing.StringFormatFlags]::NoWrap
        $text = [Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(200, 196, 190))
        $bright = [Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(236, 233, 228))
        if ($Header) { $g.DrawString($Header, $headFont, $bright, [Drawing.RectangleF]::new($gap, $gap, $width - 2 * $gap, $headHeight), $format) }
        for ($i = 0; $i -lt $Tiles.Count; $i++) {
            $x = $gap + ($i % $Columns) * ($CellWidth + $gap)
            $y = $gap + $headHeight + [Math]::Floor($i / $Columns) * ($CellHeight + $captionHeight + $gap)
            $picture = [Drawing.Image]::FromFile($Tiles[$i].Path)
            try {
                $scale = [Math]::Min($CellWidth / $picture.Width, $CellHeight / $picture.Height)
                $w = [int][Math]::Round($picture.Width * $scale); $h = [int][Math]::Round($picture.Height * $scale)
                $g.DrawImage($picture, [int]($x + ($CellWidth - $w) / 2), [int]($y + ($CellHeight - $h) / 2), $w, $h)
            } finally { $picture.Dispose() }
            if ($Captions -and $Tiles[$i].Caption) {
                $g.DrawString($Tiles[$i].Caption, $font, $text, [Drawing.RectangleF]::new($x, $y + $CellHeight + 1, $CellWidth, $captionHeight), $format)
            }
        }
        $text.Dispose(); $bright.Dispose()
        if ([IO.Path]::GetExtension($Path) -eq '.png') { $sheet.Save($Path, [Drawing.Imaging.ImageFormat]::Png) }
        else {
            $codec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg'
            $parameters = [Drawing.Imaging.EncoderParameters]::new(1)
            $parameters.Param[0] = [Drawing.Imaging.EncoderParameter]::new([Drawing.Imaging.Encoder]::Quality, [long]90)
            $sheet.Save($Path, $codec, $parameters)
            $parameters.Dispose()
        }
    } finally { $format.Dispose(); $g.Dispose(); $sheet.Dispose(); $font.Dispose(); $headFont.Dispose() }
    [pscustomobject]@{ Width = $width; Height = $height }
}

# The frames of a video for its sheet, in $Work: $Count pictures $TileWidth wide, evenly spread (each in the middle
# of its part, so neither the black first frame nor the credits), upright; Path and Caption (its time) for each.
function Get-MediaSheetFrames([string]$File, $Info, [int]$Count, [int]$TileWidth, [string]$Work, $Tool) {
    $seconds = $Info.Duration.TotalSeconds
    $name = [IO.Path]::GetFileName($File)
    for ($i = 0; $i -lt $Count; $i++) {
        Write-Progress -Activity "Contact sheet: $name" -Status "Frame $($i + 1) of $Count" -PercentComplete (100 * $i / $Count)
        $at = [TimeSpan]::FromSeconds($seconds * ($i + 0.5) / $Count)
        $frame = Join-Path $Work ('{0:000}.png' -f $i)
        $result = Invoke-MediaProcess $Tool.FfmpegPath @(
            '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', (Format-MediaSeconds $at), '-i', $File,
            '-map', '0:v:0', '-frames:v', '1', '-vf', "scale=${TileWidth}:-2", '-an', '-sn', $frame)
        # A seek past the last key frame of a short or odd file can give nothing; that frame is left out.
        if ($result.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $frame)) { continue }
        [pscustomobject]@{ Path = $frame; Caption = Format-MediaClock $at }
    }
    Write-Progress -Activity "Contact sheet: $name" -Completed
}

# One sheet (made in $Work, then moved over with the app's overwrite questions): its result row.
function Complete-MediaSheet($Tiles, [int]$Columns, [int]$CellWidth, [int]$CellHeight, [string]$Header, [bool]$Captions, [string]$Into, [string]$From, [string]$Note, [string]$Work, [bool]$Force) {
    $made = Join-Path $Work ([IO.Path]::GetFileName($Into))
    $size = Save-MediaSheet $Tiles $Columns $CellWidth $CellHeight $Header $Captions $made
    $folder = [IO.Path]::GetDirectoryName($Into)
    Move-PcItem -LiteralPath $made -Destination $folder -Force:$Force
    # An overwrite answered "skip" leaves the sheet where it was made.
    $status = if (Test-Path -LiteralPath $made) { 'Skipped' } else { 'Converted' }
    [pscustomobject]@{
        # (Not $source: the selection variables are AllScope.)
        Status = $status; Source = $From; Path = $Into; Name = [IO.Path]::GetFileName($Into)
        Width = $size.Width; Height = $size.Height; Note = $(if ($status -eq 'Skipped') { 'exists' } else { $Note })
    }
}

<#
.SYNOPSIS
Makes contact sheets: a grid of frames of a video, or of the selected images, as one picture.
.DESCRIPTION
Each video gets a sheet of -Count frames (16), evenly spread through it, -Columns (4) across, each -TileWidth (320)
pixels wide, with its time under it and a line above with the name, duration, size and length. Images (in the order
given) make one sheet together, each fitted in a 4:3 cell with its name under it, named after their folder; images in
other folders go on the first one's sheet. -NoCaption leaves out the names, times and the line above. -Format jpg
(default, quality 90) or png. New files: by default next to the video or the first image (-Destination $target: the
other panel) as name_sheet.jpg (-NamePattern; [N] is the video's or the folder's name), with the app's overwrite
questions (-Force: none). -WhatIf lists the plan; -PassThru returns the rows. Without paths, the selection; folders
give their media files (-Recurse: also below). -AsJob runs it as a background job. Videos need ffmpeg.
#>
function New-MediaContactSheet {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Position = 0, ValueFromPipeline, ValueFromPipelineByPropertyName)]
        [Alias('PSPath', 'FullName', 'Path')]
        [string[]]$LiteralPath,
        # Frames per video.
        [ValidateRange(2, 100)]
        [int]$Count = 16,
        [ValidateRange(1, 20)]
        [int]$Columns = 4,
        # The width of each picture, in pixels.
        [ValidateRange(64, 1920)]
        [int]$TileWidth = 320,
        [ValidateSet('jpg', 'png')]
        [string]$Format = 'jpg',
        [switch]$NoCaption,
        [string]$Destination,
        [string]$NamePattern,
        [switch]$Recurse,
        [switch]$Force,
        [switch]$PassThru,
        [switch]$AsJob
    )
    begin { $paths = [Collections.Generic.List[string]]::new(); $given = $false }
    process { if ($null -ne $LiteralPath) { $given = $true; $paths.AddRange([string[]]$LiteralPath) } }
    end {
        $folder = Get-MediaFolder $Destination $false
        $videos = [Collections.Generic.List[string]]::new()
        $images = [Collections.Generic.List[string]]::new()
        foreach ($file in @(Get-MediaInput $paths $given -Recurse:$Recurse 'New-MediaContactSheet')) {
            switch (Get-MediaKind $file) {
                'video' { $videos.Add($file) }
                'image' { $images.Add($file) }
                default { Write-Error -Message "Audio has no pictures for a contact sheet: $([IO.Path]::GetFileName($file))." -TargetObject $file }
            }
        }
        if (-not $videos.Count -and -not $images.Count) { return }
        if ($AsJob) {
            $all = @($videos) + @($images)
            Start-MediaJob 'New-MediaContactSheet' $PSBoundParameters $all $folder "Contact sheet: $(Format-MediaJobNoun $all)"
            return
        }
        $pattern = if ($NamePattern) { $NamePattern } else { '[N]_sheet' }
        $captions = -not $NoCaption
        $sheetName = { param([string]$Base, [string]$Dir) Join-Path $(if ($folder) { $folder } else { $Dir }) "$($pattern -replace '\[N\]', ($Base -replace '\$', '$$$$')).$Format" }
        Add-Type -AssemblyName System.Drawing
        $results = [Collections.Generic.List[object]]::new()
        $work = Join-Path ([IO.Path]::GetTempPath()) "pc-media-sheet-$([guid]::NewGuid().ToString('N'))"
        try {
            if ($videos.Count) { $tool = Confirm-MediaTool }
            foreach ($file in $videos) {
                $name = [IO.Path]::GetFileName($file)
                try {
                    $info = Read-MediaProbe $file 'video' $tool -Force
                    if ($info.Kind -ne 'video' -or -not $info.Width) { throw 'No picture.' }
                    if (-not $info.Duration -or $info.Duration.TotalSeconds -le 0) { throw 'Its duration is not known.' }
                    $into = & $sheetName ([IO.Path]::GetFileNameWithoutExtension($file)) ([IO.Path]::GetDirectoryName($file))
                    $note = "$Count frames, $Columns across"
                    if ($WhatIfPreference) {
                        $results.Add([pscustomobject]@{ Status = 'WhatIf'; Source = $file; Path = $into; Name = [IO.Path]::GetFileName($into); Width = $null; Height = $null; Note = $note })
                        continue
                    }
                    $dir = Join-Path $work ([guid]::NewGuid().ToString('N'))
                    $null = New-Item -ItemType Directory -Path $dir
                    $tiles = @(Get-MediaSheetFrames $file $info $Count $TileWidth $dir $tool)
                    if (-not $tiles) { throw 'ffmpeg gave no frames.' }
                    $first = [Drawing.Image]::FromFile($tiles[0].Path)
                    try { $cellWidth = $first.Width; $cellHeight = $first.Height } finally { $first.Dispose() }
                    $wide = if ($info.Rotation -in 90, 270) { "$($info.Height)×$($info.Width)" } else { "$($info.Width)×$($info.Height)" }
                    $header = "$name  ·  $(Format-MediaClock $info.Duration)  ·  $wide  ·  $(Format-MediaSize $info.Length)"
                    $results.Add((Complete-MediaSheet $tiles ([Math]::Min($Columns, $tiles.Count)) $cellWidth $cellHeight $header $captions $into $file $note $dir $Force))
                } catch [PwshCommander.Bridge.OverwriteCancelledException] { throw }
                catch { Write-Error -Message "${name}: $($_.Exception.Message)" -TargetObject $file }
            }
            if ($images.Count) {
                $dir = [IO.Path]::GetDirectoryName($images[0])
                $base = [IO.Path]::GetFileName($dir.TrimEnd('\'))
                if (-not $base) { $base = 'images' }
                $into = & $sheetName $base $dir
                $across = [Math]::Min($Columns, $images.Count)
                $note = "$($images.Count) images, $across across"
                if ($WhatIfPreference) {
                    $results.Add([pscustomobject]@{ Status = 'WhatIf'; Source = $dir; Path = $into; Name = [IO.Path]::GetFileName($into); Width = $null; Height = $null; Note = $note })
                } else {
                    $thumbs = Join-Path $work 'images'
                    $null = New-Item -ItemType Directory -Path $thumbs -Force
                    $tiles = [Collections.Generic.List[object]]::new()
                    for ($i = 0; $i -lt $images.Count; $i++) {
                        $image = $images[$i]
                        Write-Progress -Activity 'Contact sheet' -Status "$($i + 1) of $($images.Count): $([IO.Path]::GetFileName($image))" -PercentComplete (100 * $i / $images.Count)
                        $arguments = @{ LiteralPath = $image; Format = 'Png'; MaxSide = $TileWidth; Destination = $thumbs; NamePattern = ('{0:00000}' -f $i); Force = $true }
                        try {
                            $row = Convert-PcImage @arguments -ErrorAction Stop
                            if ($row.Path -and (Test-Path -LiteralPath $row.Path)) { $tiles.Add([pscustomobject]@{ Path = $row.Path; Caption = [IO.Path]::GetFileName($image) }) }
                        } catch { Write-Error -Message "$([IO.Path]::GetFileName($image)): $($_.Exception.Message)" -TargetObject $image }
                    }
                    Write-Progress -Activity 'Contact sheet' -Completed
                    if ($tiles.Count) {
                        $header = "$base  ·  $($tiles.Count) $(if ($tiles.Count -eq 1) { 'image' } else { 'images' })"
                        $results.Add((Complete-MediaSheet $tiles.ToArray() ([Math]::Min($Columns, $tiles.Count)) $TileWidth ([int]($TileWidth * 3 / 4)) $header $captions $into $dir $note $thumbs $Force))
                    }
                }
            }
        } finally {
            if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction Ignore }
        }
        if ($PassThru -or $WhatIfPreference) { return $results.ToArray() }
        Set-MediaCursor $results
        foreach ($row in $results) {
            if ($row.Status -eq 'Converted') { Write-Host "Contact sheet: $($row.Path) ($($row.Note), $($row.Width) × $($row.Height))." }
            else { Write-Host "Skipped $($row.Name) (already there)." }
        }
    }
}

# ---------------------------------------------------------------- jobs (#236)

# -AsJob: the command again in a thread job (the jobs dropdown shows its progress), on the files and the folder
# resolved here, since a job has no selection and no panels. The job loads this file with the keys DSL stubbed out.
function Start-MediaJob([string]$Command, $Bound, [string[]]$Files, [string]$Folder, [string]$Name) {
    if (-not $Files) { return }
    $parameters = @{}
    foreach ($key in $Bound.Keys) {
        if ($key -notin 'AsJob', 'LiteralPath', 'Destination', 'Recurse', 'PassThru', 'WhatIf', 'Confirm', 'Preset') { $parameters[$key] = $Bound[$key] }
    }
    $parameters.LiteralPath = $Files
    if ($Folder) { $parameters.Destination = $Folder }
    $module = (Get-Module PwshCommander.Bridge).Path
    $entry = Join-Path $script:MediaDir 'Media.ps1'
    Start-ThreadJob -Name $Name -ArgumentList $module, $entry, $Command, $parameters -ScriptBlock {
        param([string]$Module, [string]$Entry, [string]$Command, [hashtable]$Parameters)
        $ProgressPreference = 'Continue'
        # No cursor moves from a job: it ends while you are elsewhere (Set-MediaCursor).
        $global:PcMediaJob = $true
        Import-Module $Module
        function Add-PcCommand { }
        function Add-PcMenuItem { }
        function Add-PcPrompt { }
        function Set-PcKey { }
        function Register-PcFolderInfo { }
        function Register-PcColumn { }
        function Register-PcDescriber { }
        . $Entry
        & $Command @Parameters
    }
}

# ---------------------------------------------------------------- dialogs (#236)

# A size as typed in the dialogs: 50% (a scale), 1920 (the longest side), 1280x720, 1280x or x720.
function ConvertFrom-MediaSizeText([string]$Text) {
    $t = ($Text -replace '\s', '' -replace '×', 'x').ToLowerInvariant()
    $size = [ordered]@{}
    if (-not $t) { return $size }
    $invariant = [Globalization.CultureInfo]::InvariantCulture
    if ($t -match '^(\d+(?:\.\d+)?)%$' -and [double]::Parse($Matches[1], $invariant) -gt 0) { $size.Scale = [double]::Parse($Matches[1], $invariant) }
    elseif ($t -match '^\d{1,5}$') { $size.MaxSide = [int]$t }
    elseif ($t -match '^(\d{0,5})x(\d{0,5})$' -and ($Matches[1] -or $Matches[2])) {
        if ($Matches[1]) { $size.Width = [int]$Matches[1] }
        if ($Matches[2]) { $size.Height = [int]$Matches[2] }
    } else { throw "Not a size: $Text (50%, 1920 for the longest side, or 1280x720)." }
    $size
}

# Bytes as typed: 2MB, 500 KB, 1.5mb, 300000.
function ConvertFrom-MediaBytes([string]$Text) {
    if ("$Text".Trim() -notmatch '^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$') { throw "Not a size in bytes: $Text (2MB, 500KB)." }
    $unit = @{ '' = 1; b = 1; kb = 1KB; mb = 1MB; gb = 1GB }[$Matches[2] + '']
    [long]([double]::Parse($Matches[1], [Globalization.CultureInfo]::InvariantCulture) * $unit)
}

# The dialogs' items as paths: files, or folders (their media files).
function Get-MediaDialogPaths($Items) { @(foreach ($item in $Items) { if ($item.FullName) { "$($item.FullName)" } }) }

# The one folder the items are in (a folder item: the folder itself), for "Subfolder".
function Get-MediaCommonFolder([string[]]$Paths) {
    $dirs = @($Paths | ForEach-Object { if (Test-Path -LiteralPath $_ -PathType Container) { $_ } else { [IO.Path]::GetDirectoryName($_) } } | Sort-Object -Unique)
    if ($dirs.Count -ne 1) { throw 'The files are in more than one folder: write to the same folder or the other panel.' }
    $dirs[0]
}

# The command each dialog types.
# The first entry of each Format list: with a preset that has a format, it means "the preset's".
$script:MediaDialogFirstFormats = @('jpg', 'mp4', 'mp3')
$script:MediaDialogCommands = @{ Convert = 'Convert-MediaItem'; Resize = 'Resize-MediaItem'; Reduce = 'Compress-MediaItem' }

# What a dialog's values mean as the command's parameters, in order and only those that differ from its defaults:
# splatted by the preview, typed by OK. $Panel is the other panel's folder when the dialog opened, written out so
# that what runs is what the preview showed. Throws what the user has to change.
function Get-MediaDialogParameters([string]$Dialog, $Values, [string[]]$Paths, [string]$Panel) {
    $p = [ordered]@{}
    # A preset first; the fields add what differs from their defaults. The format list's first entry (jpg, mp4, mp3)
    # leaves the format to a preset that has one.
    $preset = $null
    if ($Values.Preset -and "$($Values.Preset)" -ne '(none)') {
        $all = Read-MediaPresets
        if (-not $all.Contains("$($Values.Preset)")) { throw "No preset '$($Values.Preset)'." }
        $p.Preset = "$($Values.Preset)"
        $preset = $all[$p.Preset].Values
    }
    if ($Dialog -eq 'Convert' -and -not ($preset -and $preset.Format -and "$($Values.Format)" -in $script:MediaDialogFirstFormats)) {
        if (-not $Values.Format) { throw 'Choose a format.' }
        $p.Format = "$($Values.Format)"
    }
    if ($Dialog -eq 'Reduce') {
        if ($Values.Mode -eq 'Target size') { $p.TargetSize = ConvertFrom-MediaBytes $Values.TargetSize }
        elseif ([int]$Values.Quality -ne 75) { $p.Quality = [int]$Values.Quality }
        if ([int]$Values.Palette) { $p.Palette = [int]$Values.Palette }
    } else {
        $size = ConvertFrom-MediaSizeText $Values.Size
        if ($Dialog -eq 'Resize' -and -not $size.Count -and -not $preset) { throw 'Give the new size: 50%, 1920 (the longest side) or 1280x720.' }
        foreach ($key in $size.Keys) { $p[$key] = $size[$key] }
        if ($size.Contains('Width') -and $size.Contains('Height') -and $Values.Fit -and $Values.Fit -ne 'Contain') { $p.Fit = "$($Values.Fit)" }
        if ($size.Count -and $Values.Upscale) { $p.Upscale = $true }
        if ([int]$Values.Quality) { $p.Quality = [int]$Values.Quality }
    }
    # Video and audio (only in a Convert dialog for them).
    if ($Values.VideoCodec -and $Values.VideoCodec -ne 'auto') { $p.VideoCodec = "$($Values.VideoCodec)" }
    if ([int]$Values.Crf) { $p.Crf = [int]$Values.Crf }
    if ($Values.Speed -and $Values.Speed -ne 'default') { $p.Speed = "$($Values.Speed)" }
    if ([double]$Values.Fps) { $p.Fps = [double]$Values.Fps }
    if ($Values.Hardware -and $Values.Hardware -ne 'none') { $p.Hardware = "$($Values.Hardware)" }
    if ($Values.AudioCodec -and $Values.AudioCodec -ne 'auto') { $p.AudioCodec = "$($Values.AudioCodec)" }
    $bitrate = "$($Values.AudioBitrate)".Trim()
    if ($bitrate) {
        if ($bitrate -notmatch '^\d+k?$') { throw "Not a bitrate: $bitrate (160k)." }
        $p.AudioBitrate = $bitrate
    }
    if ($Values.StripMetadata) { $p.StripMetadata = $true }
    $pattern = "$($Values.NamePattern)".Trim()
    if ($pattern -and -not ($Dialog -eq 'Convert' -and $pattern -ceq '[N]')) { $p.NamePattern = $pattern }
    if ($Values.Replace) { $p.ReplaceOriginal = $true }
    elseif ($Values.Where -eq 'Other panel') {
        if (-not $Panel) { throw 'The other panel is not a folder on disk: write to the same folder or a subfolder.' }
        $p.Destination = $Panel
    }
    elseif ($Values.Where -eq 'Subfolder') {
        $name = "$($Values.Subfolder)".Trim()
        if (-not $name -or $name -in '.', '..' -or $name.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) { throw "Not a folder name: '$name'." }
        $p.Destination = Join-Path (Get-MediaCommonFolder $Paths) $name
    }
    $p
}

# OK (Enter): the command line, every value quoted; up to three items by name, more as $selPaths (the same items).
# "Save as preset" puts Save-MediaPreset before it: the preset's values with the fields' over them, for the kinds
# selected.
function Get-MediaDialogCommand([string]$Dialog, $Values, $Items, [bool]$AsJob, [string]$Panel) {
    $paths = Get-MediaDialogPaths $Items
    if (-not $paths) { throw 'Select the files first.' }
    $p = Get-MediaDialogParameters $Dialog $Values $paths $Panel
    # The folder choice is the next dialog's default, for the session (the pool and the main runspace share it).
    if (-not $Values.Replace) { [AppDomain]::CurrentDomain.SetData($script:MediaWhereKey, @{ Where = "$($Values.Where)"; Subfolder = "$($Values.Subfolder)" }) }
    $what = if ($paths.Count -le 3) { ($paths | ForEach-Object { [PwshCommander.Bridge.Engine]::Quote($_) }) -join ', ' } else { '$selPaths' }
    $line = @("$($script:MediaDialogCommands[$Dialog]) $what")
    foreach ($key in $p.Keys) { $line += Format-MediaArgument $key $p[$key] }
    if ($AsJob) { $line += '-AsJob' }
    $save = Get-MediaDialogSave $Dialog $Values $paths $p
    if ($save) { return "$save; $($line -join ' ')" }
    $line -join ' '
}

# The Save-MediaPreset command of "Save as preset", or nothing.
function Get-MediaDialogSave([string]$Dialog, $Values, [string[]]$Paths, $Parameters) {
    $name = "$($Values.SaveAs)".Trim()
    if (-not $name) { return }
    $values = [ordered]@{}
    if ($Parameters.Preset) {
        $preset = Get-MediaPresetValues (Read-MediaPresets)[$Parameters.Preset].Values
        foreach ($key in $preset.Keys) { $values[$key] = $preset[$key] }
    }
    foreach ($key in $Parameters.Keys) { if ($key -notin 'Preset', 'Destination', 'ReplaceOriginal') { $values[$key] = $Parameters[$key] } }
    $values = Get-MediaPresetValues $values
    $kinds = @(foreach ($path in $Paths) { try { Get-MediaFile $path | ForEach-Object { Get-MediaKind $_ } } catch { } }) | Sort-Object -Unique
    if ($Dialog -ne 'Convert') { $kinds = @('image') }
    $pairs = @($values.Keys | ForEach-Object { "$_ = $(ConvertTo-MediaLiteral $values[$_] $_)" }) -join '; '
    $for = if ($kinds) { " -For $(@($kinds) -join ',')" } else { '' }
    "Save-MediaPreset $([PwshCommander.Bridge.Engine]::Quote($name)) @{ $pairs }$for"
}
# Where the dialogs' last folder choice is kept (AppDomain data: one per pwsh process, i.e. per session).
$script:MediaWhereKey = 'pwshCommander.Media.Where'
# How many files the preview shows (each is planned; video is probed).
$script:MediaPreviewLimit = 12
# Notes that deserve a warning colour in the preview.
$script:MediaPreviewWarnings = 'transparen|frame|HDR|tone|washed|judder|unevenly|dropped|upscaled|not smaller|bigger'

# The preview: the command with -WhatIf on the first files (what each becomes: name, size, note), and the first image
# really written, to a temporary folder, for its actual size (the others estimated from it).
function Get-MediaDialogPreview([string]$Dialog, $Values, $Items, [string]$Panel) {
    $paths = Get-MediaDialogPaths $Items
    $p = Get-MediaDialogParameters $Dialog $Values $paths $Panel
    $command =$script:MediaDialogCommands[$Dialog]
    $rows = [Collections.Generic.List[object]]::new()
    $files = [Collections.Generic.List[string]]::new()
    foreach ($path in $paths) {
        try { $files.AddRange([string[]]@(Get-MediaFile $path)) }
        catch { $rows.Add([pscustomobject]@{ File = [IO.Path]::GetFileName($path); 'New name' = ''; Size = ''; Bytes = ''; Note = $_.Exception.Message; PcState = 'error' }) }
    }
    $shown = @($files | Select-Object -First $script:MediaPreviewLimit)
    if (-not $shown) { return $rows }
    $errors = $null
    $warnings = $null
    $results = @(& $command -LiteralPath $shown @p -WhatIf -ErrorVariable errors -WarningVariable warnings -ErrorAction SilentlyContinue -WarningAction SilentlyContinue 6>$null)

    # The first image for real, into a temporary folder: its actual size.
    $actual = $null
    $first = $results | Where-Object { $_ -is [PwshCommander.Bridge.PcImageResult] } | Select-Object -First 1
    if ($first) {
        $probe = Join-Path ([IO.Path]::GetTempPath()) "pc-media-preview-$([guid]::NewGuid().ToString('N'))"
        try {
            $once = [ordered]@{}
            foreach ($key in $p.Keys) { if ($key -notin 'ReplaceOriginal', 'Destination') { $once[$key] = $p[$key] } }
            $actual = & $command -LiteralPath $first.Source @once -Destination $probe -PassThru -Force -ErrorAction SilentlyContinue -WarningAction SilentlyContinue 6>$null |
                Where-Object { $_.Length } | Select-Object -First 1
        } catch { $actual = $null }
        finally { Remove-Item -LiteralPath $probe -Recurse -Force -ErrorAction Ignore }
    }

    foreach ($r in $results) {
        $notes = [Collections.Generic.List[string]]::new()
        if ($r.Note) { $notes.AddRange([string[]]($r.Note -split '; ')) }
        $name = [IO.Path]::GetFileName($r.Source)
        foreach ($w in $warnings) { if ("$w".StartsWith("${name}: ")) { $notes.Add("$w".Substring($name.Length + 2)) } }
        $dims = ''
        $bytes = Format-MediaSize $r.SourceLength
        if ($r -is [PwshCommander.Bridge.PcImageResult]) {
            $dims = if ($r.Width -eq $r.SourceWidth -and $r.Height -eq $r.SourceHeight) { "$($r.Width)×$($r.Height)" } else { "$($r.SourceWidth)×$($r.SourceHeight) → $($r.Width)×$($r.Height)" }
            if ($r.Width * $r.Height -gt $r.SourceWidth * $r.SourceHeight) { $notes.Add('upscaled') }
            if ($actual -and $r.Source -eq $actual.Source) {
                $bytes += " → $(Format-MediaSize $actual.Length)"
                if ($actual.Status -eq 'Larger') { $notes.Add('not smaller: not written') }
            } elseif ($actual -and $actual.SourceLength -and $actual.Width) {
                # Estimated: by pixels when the size changes, else by the bytes of the source.
                $estimate = if ($Dialog -eq 'Reduce') { $r.SourceLength * $actual.Length / $actual.SourceLength } else { $r.Width * $r.Height * $actual.Length / ($actual.Width * $actual.Height) }
                $bytes += " → ~$(Format-MediaSize ([long]$estimate))"
            }
        } elseif ($r.Note -match '^remux') { $bytes += ' → about the same' }
        if ($p.ReplaceOriginal) { $notes.Add('replaces the original (to the Recycle Bin)') }
        $note = $notes -join '; '
        $state = if ($note -match $script:MediaPreviewWarnings -or $p.ReplaceOriginal) { 'warning' } else { 'changed' }
        $rows.Add([pscustomobject]@{ File = $name; 'New name' = $r.Name; Size = $dims; Bytes = $bytes; Note = $note; PcState = $state })
    }
    foreach ($e in $errors) {
        # (Not $target: the selection variables are AllScope.)
        $failed = if ($e.TargetObject -is [string]) { [IO.Path]::GetFileName($e.TargetObject) } else { '' }
        $rows.Add([pscustomobject]@{ File = $failed; 'New name' = ''; Size = ''; Bytes = ''; Note = $e.Exception.Message; PcState = 'error' })
    }
    $name = "$($Values.SaveAs)".Trim()
    if ($name) {
        $replaces = if ((Read-MediaPresets).Contains($name)) { ', replacing the one of that name' } else { '' }
        $rows.Add([pscustomobject]@{ File = ''; 'New name' = ''; Size = ''; Bytes = ''; Note = "Saves the preset '$name'$replaces (media-presets.psd1)"; PcState = 'muted' })
    }
    if ($files.Count -gt $shown.Count) {
        $rows.Add([pscustomobject]@{ File = "… $($files.Count - $shown.Count) more"; 'New name' = ''; Size = ''; Bytes = ''; Note = ''; PcState = 'muted' })
    }
    $rows
}

<#
.SYNOPSIS
The Media dialogs: Convert…, Resize… (custom) and Reduce size… (custom), for the selection.
.DESCRIPTION
A form with a live preview (what each file becomes, sizes, warnings); OK types the Convert-MediaItem,
Resize-MediaItem or Compress-MediaItem line, Shift+Enter the same with -AsJob.
#>
function Show-MediaDialog {
    param([ValidateSet('Convert', 'Resize', 'Reduce')][string]$Dialog = 'Convert')
    $items = @($sel)
    $paths = Get-MediaDialogPaths $items
    $files = @(foreach ($path in $paths) { try { Get-MediaFile $path } catch { } })
    $kinds = @($files | ForEach-Object { Get-MediaKind $_ } | Sort-Object -Unique)
    if ($Dialog -eq 'Convert') {
        if (-not $files) { throw 'Convert: select images, video or audio files.' }
        if ('image' -in $kinds -and $kinds.Count -gt 1) { throw 'Convert: select images, or video and audio, not both.' }
    } elseif ('image' -notin $kinds) { throw "$(if ($Dialog -eq 'Resize') { 'Resize' } else { 'Reduce size' }): select images." }
    $count = @($files | Where-Object { $Dialog -eq 'Convert' -or (Get-MediaKind $_) -eq 'image' }).Count
    $noun = if ($Dialog -eq 'Convert' -and $kinds -ne 'image') { 'file' } else { 'image' }
    $what = "$count $noun$(if ($count -ne 1) { 's' })"
    $panel = Get-MediaDestination

    $fields = [Collections.Generic.List[hashtable]]::new()
    $size = @{ Name = 'Size'; Label = 'Si&ze (50%, 1920 or 1280x720)'; Default = $(if ($Dialog -eq 'Resize') { '1920' } else { '' }) }
    $fit = @{ Name = 'Fit'; Label = 'F&it'; Type = 'Choice'; Options = 'Contain', 'Cover', 'Stretch'; Inline = $true }
    $upscale = @{ Name = 'Upscale'; Label = '&Upscale'; Type = 'Bool'; Inline = $true }
    $quality = @{ Name = 'Quality'; Label = '&Quality (0: default)'; Type = 'Number'; Min = 0; Max = 100 }
    if ($Dialog -eq 'Convert' -and 'image' -in $kinds) {
        $fields.Add(@{ Name = 'Format'; Label = '&Format'; Type = 'Choice'; Options = @('jpg', 'png', 'webp', 'avif', 'tif', 'gif', 'bmp', 'heic') })
        $fields.AddRange([hashtable[]]@($size, $fit, $upscale, $quality))
    } elseif ($Dialog -eq 'Convert') {
        $audio = @('mp3', 'm4a', 'opus', 'flac', 'wav')
        if ('video' -in $kinds) {
            $fields.Add(@{ Name = 'Format'; Label = '&Format (gif, webp: animated)'; Type = 'Choice'; Options = @('mp4', 'mkv', 'webm', 'mov', 'gif', 'webp') + $audio })
            $fields.AddRange([hashtable[]]@($size, $fit, $upscale))
            $fields.Add(@{ Name = 'VideoCodec'; Label = '&Video codec'; Type = 'Choice'; Options = @('auto', 'h264', 'hevc', 'av1', 'vp9', 'copy') })
            $fields.Add(@{ Name = 'Crf'; Label = '&CRF (0: default)'; Type = 'Number'; Min = 0; Max = 63; Inline = $true })
            $fields.Add(@{ Name = 'Speed'; Label = 'Spee&d'; Type = 'Choice'; Options = @('default', 'slow', 'medium', 'fast'); Inline = $true })
            $fields.Add(@{ Name = 'Fps'; Label = 'Frame ra&te (0: keep)'; Type = 'Number'; Min = 0; Max = 240 })
            $fields.Add(@{ Name = 'Hardware'; Label = '&Hardware'; Type = 'Choice'; Options = @('none', 'auto', 'nvenc', 'qsv', 'amf'); Inline = $true })
        } else {
            $fields.Add(@{ Name = 'Format'; Label = '&Format'; Type = 'Choice'; Options = $audio })
        }
        $fields.Add(@{ Name = 'AudioCodec'; Label = '&Audio codec'; Type = 'Choice'; Options = @('auto', 'aac', 'opus', 'mp3', 'flac', 'copy') })
        $fields.Add(@{ Name = 'AudioBitrate'; Label = 'Bitrat&e (160k)'; Inline = $true })
    } elseif ($Dialog -eq 'Resize') {
        $fields.AddRange([hashtable[]]@($size, $fit, $upscale, $quality))
    } else {
        $fields.Add(@{ Name = 'Mode'; Label = '&Make smaller by'; Type = 'Choice'; Options = @('Quality', 'Target size') })
        $fields.Add(@{ Name = 'Quality'; Label = '&Quality'; Type = 'Number'; Min = 1; Max = 100; Default = 75; Inline = $true })
        $fields.Add(@{ Name = 'TargetSize'; Label = '&Target size'; Default = '2MB'; Inline = $true })
        $fields.Add(@{ Name = 'Palette'; Label = 'PNG, GIF &colours (0: lossless)'; Type = 'Number'; Min = 0; Max = 256 })
    }
    $fields.Add(@{ Name = 'StripMetadata'; Label = '&Strip metadata'; Type = 'Bool'; Inline = $Dialog -ne 'Reduce' -and -not ($Dialog -eq 'Convert' -and 'image' -notin $kinds) })
    # Same folder by default; the last choice of the session when it still applies.
    $where = @('Same folder', 'Subfolder') + @(if ($panel) { 'Other panel' })
    $last = [AppDomain]::CurrentDomain.GetData($script:MediaWhereKey)
    $subfolder = if ($last -and "$($last.Subfolder)".Trim()) { "$($last.Subfolder)".Trim() } elseif ($Dialog -eq 'Convert') { 'converted' } elseif ($Dialog -eq 'Resize') { 'resized' } else { 'smaller' }
    $fields.Add(@{ Name = 'Where'; Label = '&Write to'; Type = 'Choice'; Options = $where; Default = $(if ($last -and "$($last.Where)" -in $where) { "$($last.Where)" } else { 'Same folder' }) })
    $fields.Add(@{ Name = 'Subfolder'; Label = 'Su&bfolder'; Default = $subfolder; Inline = $true })
    $fields.Add(@{ Name = 'NamePattern'; Label = $(if ($Dialog -eq 'Convert') { '&Name ([N]: the name)' } else { '&Name ([N]: the name; empty: [N]_size)' }); Default = $(if ($Dialog -eq 'Convert') { '[N]' } else { '' }); Insert = @('[N]') })
    $fields.Add(@{ Name = 'Replace'; Label = '&Replace originals (to Recycle Bin)'; Type = 'Bool' })
    $fields.Add(@{ Name = 'SaveAs'; Label = 'Save as preset (na&me)' })
    # The presets this dialog's command takes for the kinds selected, first.
    $dialogCommand = $script:MediaDialogCommands[$Dialog]
    $selected = if ($Dialog -eq 'Convert') { $kinds } else { @('image') }
    $presets = @(foreach ($preset in Get-MediaPreset -WarningAction SilentlyContinue) {
        if ($dialogCommand -in $preset.Commands -and -not @($selected | Where-Object { $_ -notin $preset.For })) { $preset.Name }
    })
    if ($presets) { $fields.Insert(0, @{ Name = 'Preset'; Label = '&Preset'; Type = 'Choice'; Options = @('(none)') + $presets }) }

    $title = @{ Convert = 'Convert'; Resize = 'Resize'; Reduce = 'Reduce size' }[$Dialog]
    $ok = @{ Convert = 'Convert'; Resize = 'Resize'; Reduce = 'Reduce' }[$Dialog]
    # Sent as text to the listing pool (which has no panels), so the dialog's name and the folder are written in.
    $folder = [PwshCommander.Bridge.Engine]::Quote("$panel")
    # The pool reads the same presets file (the plugin's variables are global there too).
    $file = "`$global:MediaPresetFile = $([PwshCommander.Bridge.Engine]::Quote((Get-MediaPresetFile)))"
    $preview = [scriptblock]::Create("param(`$Values, `$Items) $file; Get-MediaDialogPreview '$Dialog' `$Values `$Items $folder")
    $command = [scriptblock]::Create("param(`$Values, `$Items, `$AsJob) $file; Get-MediaDialogCommand '$Dialog' `$Values `$Items `$AsJob $folder")
    Show-PcDialog -Title "$title ($what)" -OkLabel $ok -Items $items -Fields $fields.ToArray() -Preview $preview -Command $command -Job
}

# ---------------------------------------------------------------- columns and explain (#240)

# The kind of every media extension (with its dot, as [IO.Path]::GetExtension gives it).
$script:MediaKindOf = @{}
foreach ($mediaPair in @(@('image', $script:MediaImageExtensions), @('video', $script:MediaVideoExtensions), @('audio', $script:MediaAudioExtensions))) {
    foreach ($mediaExt in $mediaPair[1]) { $script:MediaKindOf[".$mediaExt"] = $mediaPair[0] }
}
# A folder test looks at most this many files; ffprobe runs this many at once, for at most this many seconds per
# folder (the decorations of a listing stop after 10); the shared cache is emptied past this many files.
$script:MediaScanLimit = 2000
# Extensions of video (MPEG transport streams) that are TypeScript's too: the columns look into these files
# (Test-MediaTransportStream), a folder test into at most this many of them.
$script:MediaSharedExtensions = @('.ts', '.mts')
$script:MediaSharedLimit = 50
$script:MediaProbeParallel = 6
$script:MediaColumnSeconds = 6
$script:MediaCacheLimit = 20000
# The columns: name, width, the folder tag that shows it, alignment.
$script:MediaColumns = @(
    @('Resolution', 9, 'media-visual', 'Left'),
    @('Duration', 7, 'media-av', 'Right'),
    @('Codec', 9, 'media-av', 'Left'),
    @('FPS', 6, 'media-video', 'Right')
)

# "0:42", "12:05" or "1:02:03".
function Format-MediaClock([TimeSpan]$Time) {
    if ($Time.TotalHours -ge 1) { return '{0}:{1:mm\:ss}' -f [int][math]::Floor($Time.TotalHours), $Time }
    $Time.ToString('m\:ss')
}

# Whether a file is an MPEG transport stream, by its first KB: the sync byte 0x47 in four packets in a row, of 188
# bytes or 192 (camcorders put a time code before each), from any offset (a recording may start mid-packet). $false
# for a file that cannot be read, and for an online-only one, which is not opened (that would download it, #268).
function Test-MediaTransportStream([string]$Path) {
    try {
        if (Test-MediaOnlineOnly $Path) { return $false }
        $bytes = [byte[]]::new(1024)
        $stream = [IO.FileStream]::new($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete', 1)
        try { $n = $stream.Read($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
        $sync = [byte]0x47
        $last = [math]::Min($n, 192)
        for ($i = [Array]::IndexOf($bytes, $sync, 0, $last); $i -ge 0; $i = [Array]::IndexOf($bytes, $sync, $i + 1, $last - $i - 1)) {
            foreach ($size in 188, 192) {
                if ($bytes[$i + $size] -eq $sync -and $bytes[$i + 2 * $size] -eq $sync -and $bytes[$i + 3 * $size] -eq $sync) { return $true }
            }
        }
    } catch { }
    $false
}

# The kinds of media files in a folder (image, video, audio), from its first $MediaScanLimit files. The answer is
# kept for 2 seconds, so the three folder tests of one listing look once.
function Get-MediaFolderKinds([string]$Folder) {
    $now = [Environment]::TickCount64
    $last = $script:MediaFolderScan
    if ($last -and $last.Folder -eq $Folder -and $now - $last.At -lt 2000) { return $last.Kinds }
    $kinds = [Collections.Generic.List[string]]::new()
    $n = 0
    $looked = 0
    try {
        foreach ($file in [IO.Directory]::EnumerateFiles($Folder)) {
            $ext = [IO.Path]::GetExtension($file)
            $kind = $script:MediaKindOf[$ext]
            if ($kind -and -not $kinds.Contains($kind)) {
                if ($ext -notin $script:MediaSharedExtensions -or ($looked++ -lt $script:MediaSharedLimit -and (Test-MediaTransportStream $file))) {
                    $kinds.Add($kind)
                    if ($kinds.Count -eq 3) { break }
                }
            }
            if (++$n -ge $script:MediaScanLimit) { break }
        }
    } catch { }
    $script:MediaFolderScan = @{ Folder = $Folder; At = $now; Kinds = $kinds.ToArray() }
    $script:MediaFolderScan.Kinds
}

# Whether a folder holds media files of any of these kinds (the folder tests that tag it media-visual, media-av,
# media-video).
function Test-MediaFolder([string]$Folder, [string[]]$Kinds) {
    $have = @(Get-MediaFolderKinds $Folder)
    foreach ($kind in $Kinds) { if ($kind -in $have) { return $true } }
    $false
}

# The facts the columns show, shared by every runspace of the process (the listing pool has several): key
# path|size|time → Media.Info, or $false for a file ffprobe cannot read. Emptied when it grows past $MediaCacheLimit.
function Get-MediaColumnCache {
    $cache = [AppDomain]::CurrentDomain.GetData('pwshCommander.Media.Columns')
    if ($null -eq $cache) {
        $cache = [Collections.Concurrent.ConcurrentDictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
        [AppDomain]::CurrentDomain.SetData('pwshCommander.Media.Columns', $cache)
    }
    if ($cache.Count -gt $script:MediaCacheLimit) { $cache.Clear() }
    , $cache
}

# A file's key in that cache.
function Get-MediaColumnKey([IO.FileInfo]$File) {
    '{0}|{1}|{2}' -f $File.FullName, $File.Length, $File.LastWriteTimeUtc.Ticks
}

# ffprobe for the columns, or $null. A missing one is looked for again at most once a minute (after an install).
function Get-MediaColumnProbe {
    $tool = Get-MediaTool
    if (-not $tool.FfprobePath -and [Environment]::TickCount64 - [long]$script:MediaColumnLook -gt 60000) {
        $script:MediaColumnLook = [Environment]::TickCount64
        $tool = Get-MediaTool -Refresh
    }
    $tool.FfprobePath
}

# Starts ffprobe on one file; the entry gets the process and its output (read as it comes, so a full pipe never
# stops it).
function Start-MediaProbe([string]$FilePath, [hashtable]$Entry) {
    $info = [Diagnostics.ProcessStartInfo]::new($FilePath)
    foreach ($a in @('-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-i', $Entry.Path)) { $info.ArgumentList.Add($a) }
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $process = [Diagnostics.Process]::Start($info)
    $Entry.Process = $process
    $Entry.Out = $process.StandardOutput.ReadToEndAsync()
    $Entry.Err = $process.StandardError.ReadToEndAsync()
    $Entry
}

# The Media.Info of a finished ffprobe, or $null when it could not read the file.
function Complete-MediaProbe([hashtable]$Entry) {
    try {
        $Entry.Process.WaitForExit()
        $out = $Entry.Out.GetAwaiter().GetResult()
        if ($Entry.Process.ExitCode -ne 0) { return }
        Read-MediaProbe $Entry.Path $Entry.Kind $null ($out | ConvertFrom-Json -AsHashtable)
    } catch { } finally { $Entry.Process.Dispose() }
}

# The facts of a folder's media files among $Names (the first 2000), name → Media.Info: from the cache, else read
# (images by Windows, the rest and what Windows cannot read by ffprobe, $MediaProbeParallel at a time). The columns
# of one listing share one window of $MediaColumnSeconds; files not read by then stay empty until a later listing.
# Online-only files of a cloud folder are left out, and not cached: reading one downloads it (#268).
function Get-MediaColumnInfo([string]$Folder, [string[]]$Names) {
    $cache = Get-MediaColumnCache
    $result = @{}
    $missing = [Collections.Generic.List[hashtable]]::new()
    foreach ($name in @($Names | Select-Object -First 2000)) {
        $kind = $script:MediaKindOf[[IO.Path]::GetExtension($name)]
        if (-not $kind) { continue }
        $path = [IO.Path]::Combine($Folder, $name)
        $file = [IO.FileInfo]::new($path)
        if (-not $file.Exists -or (Test-MediaOnlineOnly $file)) { continue }
        $key = Get-MediaColumnKey $file
        $known = $null
        if ($cache.TryGetValue($key, [ref]$known)) {
            if ($known) { $result[$name] = $known }
            continue
        }
        # TypeScript, not video: nothing for ffprobe to read.
        if ($file.Extension -in $script:MediaSharedExtensions -and -not (Test-MediaTransportStream $path)) {
            $cache[$key] = $false
            continue
        }
        $missing.Add(@{ Name = $name; Path = $path; Kind = $kind; Key = $key })
    }
    if ($missing.Count -eq 0) { return $result }

    $now = [Environment]::TickCount64
    $run = $script:MediaColumnRun
    if (-not $run -or $run.Folder -ne $Folder -or $now -gt $run.Deadline + 2000) {
        $run = $script:MediaColumnRun = @{ Folder = $Folder; Deadline = $now + $script:MediaColumnSeconds * 1000 }
    }
    $deadline = $run.Deadline

    $probe = [Collections.Generic.Queue[hashtable]]::new()
    foreach ($entry in $missing) {
        if ($entry.Kind -eq 'image') {
            if ([Environment]::TickCount64 -ge $deadline) { break }
            try {
                $info = Read-MediaImage $entry.Path
                $cache[$entry.Key] = $info
                $result[$entry.Name] = $info
                continue
            } catch { }
        }
        $probe.Enqueue($entry)
    }
    if ($probe.Count -eq 0) { return $result }
    $ffprobe = Get-MediaColumnProbe
    if (-not $ffprobe) { return $result }

    $running = [Collections.Generic.List[hashtable]]::new()
    try {
        while ([Environment]::TickCount64 -lt $deadline) {
            while ($probe.Count -and $running.Count -lt $script:MediaProbeParallel) {
                $entry = $probe.Dequeue()
                # (Freed up since the check above.)
                if (Test-MediaOnlineOnly $entry.Path) { continue }
                $running.Add((Start-MediaProbe $ffprobe $entry))
            }
            if ($running.Count -eq 0) { break }
            $done = @($running | Where-Object { $_.Process.HasExited })
            if ($done.Count -eq 0) {
                [Threading.Thread]::Sleep(15)
                continue
            }
            foreach ($entry in $done) {
                [void]$running.Remove($entry)
                $info = Complete-MediaProbe $entry
                $cache[$entry.Key] = if ($info) { $info } else { $false }
                if ($info) { $result[$entry.Name] = $info }
            }
        }
    } finally {
        foreach ($entry in $running) {
            try { $entry.Process.Kill() } catch { }
            $entry.Process.Dispose()
        }
    }
    $result
}

# A column's text for a file's facts: Resolution (as shown, upright), Duration, Codec (video/audio) or FPS.
function Format-MediaCell($Info, [string]$Column) {
    switch ($Column) {
        'Resolution' {
            if (-not ($Info.Width -and $Info.Height)) { return }
            if ($Info.Rotation -in 90, 270) { "$($Info.Height)×$($Info.Width)" } else { "$($Info.Width)×$($Info.Height)" }
        }
        'Duration' { if ($Info.Kind -ne 'image' -and $Info.Duration) { Format-MediaClock $Info.Duration } }
        'Codec' {
            if ($Info.Kind -eq 'video') { @($Info.VideoCodec, $Info.AudioCodec | Where-Object { $_ }) -join '/' }
            elseif ($Info.Kind -eq 'audio') { $Info.AudioCodec }
        }
        'FPS' { if ($Info.Kind -eq 'video' -and $Info.FrameRate) { ([double]$Info.FrameRate).ToString('0.###', [Globalization.CultureInfo]::InvariantCulture) } }
    }
}

<#
.SYNOPSIS
The cells of a media column for a folder's files (the -Folder block of the columns Resolution, Duration, Codec, FPS).
#>
function Get-MediaColumn([string]$Folder, [string[]]$Names, [string]$Column) {
    $cells = @{}
    $infos = Get-MediaColumnInfo $Folder $Names
    foreach ($name in $infos.Keys) {
        $text = Format-MediaCell $infos[$name] $Column
        if ($text) { $cells[$name] = "$text" }
    }
    $cells
}

# "12.3 Mbit/s" for bits per second.
function Format-MediaRate($Bits) {
    if (-not $Bits) { return }
    if ($Bits -ge 1000000) { return '{0:0.#} Mbit/s' -f ($Bits / 1000000) }
    '{0:0} kbit/s' -f ($Bits / 1000)
}

# One stream of a probe as a line: "h264 (High), 1920×1080, 29.97 fps, yuv420p, 8.1 Mbit/s".
function Format-MediaStream($Stream, [int]$Rotation) {
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $parts = [Collections.Generic.List[string]]::new()
    $codec = "$($Stream['codec_name'])"
    if ($Stream['profile']) { $codec += " ($($Stream['profile']))" }
    $parts.Add($codec)
    switch ($Stream['codec_type']) {
        'video' {
            if ($Stream['width']) {
                $parts.Add($(if ($Rotation -in 90, 270) { "$($Stream['height'])×$($Stream['width'])" } else { "$($Stream['width'])×$($Stream['height'])" }))
            }
            $rate = ConvertFrom-MediaRate $Stream['avg_frame_rate']
            if ($null -eq $rate) { $rate = ConvertFrom-MediaRate $Stream['r_frame_rate'] }
            if ($rate) { $parts.Add($rate.ToString('0.###', $culture) + ' fps') }
            if ($Stream['pix_fmt']) { $parts.Add("$($Stream['pix_fmt'])") }
        }
        'audio' {
            if ($Stream['channel_layout']) { $parts.Add("$($Stream['channel_layout'])") }
            elseif ($Stream['channels']) { $parts.Add("$($Stream['channels']) ch") }
            if ($Stream['sample_rate']) { $parts.Add(([double]$Stream['sample_rate'] / 1000).ToString('0.#', $culture) + ' kHz') }
        }
    }
    $bits = ConvertFrom-MediaNumber $Stream['bit_rate']
    if ($bits) { $parts.Add((Format-MediaRate $bits)) }
    $tags = $Stream['tags']
    if ($tags -and $tags['language'] -and $tags['language'] -ne 'und') { $parts.Add("$($tags['language'])") }
    if ($Stream['disposition'] -and $Stream['disposition']['default'] -eq 1 -and $Stream['codec_type'] -ne 'video') { $parts.Add('default') }
    $parts -join ', '
}

# A probe without what may identify a place (location tags), for the model.
function Remove-MediaLocation($Value) {
    if ($Value -is [System.Collections.IDictionary]) {
        $copy = [ordered]@{}
        foreach ($key in $Value.Keys) {
            if ("$key" -match '(^|[.:])(location|gps)') { $copy[$key] = '(left out)'; continue }
            $copy[$key] = Remove-MediaLocation $Value[$key]
        }
        return $copy
    }
    if ($Value -is [System.Collections.IList]) { return , @(foreach ($item in $Value) { Remove-MediaLocation $item }) }
    $Value
}

<#
.SYNOPSIS
The explain viewer's facts of a video or audio file (Ctrl+Shift+F3), read by ffprobe.
.DESCRIPTION
A summary line, rows (container, duration, bit rate, the video and audio streams, bits per pixel, HDR, rotation,
subtitles, encoder), a table of the streams, and ffprobe's JSON (without location tags) as the model's material,
so it can say where the file plays, why it is big and which Convert-, Resize- or Compress-MediaItem line would help.
#>
function Get-MediaExplainFacts([string]$Path) {
    $tool = Get-MediaTool
    if (-not $tool.FfprobePath) { $tool = Get-MediaTool -Refresh }
    if (-not $tool.FfprobePath) {
        return @{
            Summary  = 'ffmpeg is not installed: no stream facts'
            Rows     = [ordered]@{ ffprobe = 'not installed' }
            Markdown = Get-MediaToolHint
        }
    }
    $json = Get-MediaProbe $Path $tool -Force
    $kind = Get-MediaKind $Path
    if (-not $kind) { $kind = 'video' }
    $info = Read-MediaProbe $Path $kind $tool $json
    $format = $json['format']
    $streams = @($json['streams'])
    $video = Get-MediaVideoStream $json
    $audio = @($streams | Where-Object { $_['codec_type'] -eq 'audio' })
    $subtitles = @($streams | Where-Object { $_['codec_type'] -eq 'subtitle' })
    $culture = [Globalization.CultureInfo]::InvariantCulture

    $rows = [ordered]@{}
    $rows['Container'] = if ($format['format_long_name']) { "$($format['format_long_name'])" } else { "$($format['format_name'])" }
    if ($format['tags'] -and $format['tags']['major_brand']) { $rows['Container'] += " (brand $($format['tags']['major_brand']))" }
    if ($info.Duration) { $rows['Duration'] = Format-MediaClock $info.Duration }
    if ($info.Bitrate) { $rows['Bit rate'] = Format-MediaRate $info.Bitrate }
    if ($video) { $rows['Video'] = Format-MediaStream $video $info.Rotation }
    if ($info.Rotation) { $rows['Rotation'] = "$($info.Rotation)° (players turn it upright)" }
    if ($video -and $info.Width -and $info.Height -and $info.FrameRate) {
        $videoBits = ConvertFrom-MediaNumber $video['bit_rate']
        if (-not $videoBits -and $info.Bitrate) {
            $audioBits = 0.0
            foreach ($a in $audio) { $ab = ConvertFrom-MediaNumber $a['bit_rate']; if ($ab) { $audioBits += $ab } }
            $videoBits = $info.Bitrate - $audioBits
        }
        if ($videoBits -gt 0) { $rows['Bits per pixel'] = ($videoBits / ($info.Width * $info.Height * $info.FrameRate)).ToString('0.###', $culture) }
    }
    if ($info.Hdr) { $rows['HDR'] = @{ smpte2084 = 'HDR10 (PQ)'; 'arib-std-b67' = 'HLG' }["$($info.ColorTransfer)"] }
    if ($info.HasAlpha) { $rows['Transparency'] = 'yes (alpha channel)' }
    if ($audio) { $rows['Audio'] = Format-MediaStream $audio[0] 0 }
    if ($audio.Count -gt 1) { $rows['Audio tracks'] = $audio.Count }
    if ($subtitles) { $rows['Subtitles'] = (@($subtitles | ForEach-Object { @($_['codec_name'], ($_['tags'] ? $_['tags']['language'] : $null) | Where-Object { $_ }) -join ' ' }) -join ', ') }
    if ($format['tags'] -and $format['tags']['encoder']) { $rows['Encoder'] = "$($format['tags']['encoder'])" }
    if ($format['tags'] -and $format['tags']['creation_time']) { $rows['Recorded'] = "$($format['tags']['creation_time'])" }
    if ($info.HasGps) { $rows['Location'] = 'in the metadata (left out here)' }

    $table = [Text.StringBuilder]::new()
    [void]$table.AppendLine('| # | Type | Stream |')
    [void]$table.AppendLine('|---|---|---|')
    foreach ($s in $streams) {
        $type = "$($s['codec_type'])"
        if ($s['disposition'] -and $s['disposition']['attached_pic'] -eq 1) { $type = 'cover picture' }
        $line = (Format-MediaStream $s $(if ([object]::ReferenceEquals($s, $video)) { $info.Rotation } else { 0 })) -replace '\|', '\|'
        [void]$table.AppendLine("| $($s['index']) | $type | $line |")
    }

    $what = if ($info.Kind -eq 'video') { 'Video' } else { 'Audio' }
    $summary = @($what, $(if ($video) { Format-MediaCell $info 'Resolution' }), (Format-MediaCell $info 'Codec'),
        $(if ($info.Duration) { Format-MediaClock $info.Duration }), (Format-MediaSize $info.Length)) | Where-Object { $_ }
    @{
        Summary  = $summary -join ', '
        Rows     = $rows
        Markdown = $table.ToString().TrimEnd()
        Text     = (Remove-MediaLocation @{ format = $format; streams = $streams }) | ConvertTo-Json -Depth 8
    }
}

# ---------------------------------------------------------------- menu and palette (#234)

# The item menu's Resize ▸ and Reduce size ▸ (images Windows or ffmpeg writes), and the same in the command palette.
$mediaImages = @($script:MediaKeepFormat.Keys)
# Videos in a container they keep get 1080p, 720p and the Reduce size levels too (#238).
$mediaVideos = @($script:MediaKeepContainer.Keys)
$mediaForVideo = @('media-resize-1080p', 'media-resize-720p', 'media-reduce-light', 'media-reduce-medium', 'media-reduce-strong')
$mediaResize = @(
    @('50 %', 'media-resize-50', 'Resize: 50 %', { Resize-MediaItem $selPaths -Scale 50 }),
    @('25 %', 'media-resize-25', 'Resize: 25 %', { Resize-MediaItem $selPaths -Scale 25 }),
    @('Max 1920', 'media-resize-1920', 'Resize: longest side 1920', { Resize-MediaItem $selPaths -MaxSide 1920 }),
    @('Max 1280', 'media-resize-1280', 'Resize: longest side 1280', { Resize-MediaItem $selPaths -MaxSide 1280 }),
    @('1080p', 'media-resize-1080p', 'Resize: 1080p (1920×1080)', { Resize-MediaItem $selPaths -Width 1920 -Height 1080 -NamePattern '[N]_1080p' }),
    @('720p', 'media-resize-720p', 'Resize: 720p (1280×720)', { Resize-MediaItem $selPaths -Width 1280 -Height 720 -NamePattern '[N]_720p' })
)
$mediaReduce = @(
    @('Light (q85)', 'media-reduce-light', 'Reduce size: light (quality 85)', { Compress-MediaItem $selPaths -Quality 85 }),
    @('Medium (q75)', 'media-reduce-medium', 'Reduce size: medium (quality 75)', { Compress-MediaItem $selPaths -Quality 75 }),
    @('Strong (q60)', 'media-reduce-strong', 'Reduce size: strong (quality 60)', { Compress-MediaItem $selPaths -Quality 60 })
)
# Custom… at the end of each submenu: the dialogs (#236).
$mediaResize += , @('Custom…', 'media-resize-custom', 'Resize…', { Show-MediaDialog Resize })
$mediaReduce += , @('Custom…', 'media-reduce-custom', 'Reduce size…', { Show-MediaDialog Reduce })
foreach ($entry in $mediaResize + $mediaReduce) {
    $silent = @{ Silent = $entry[0] -eq 'Custom…' }
    Add-PcCommand $entry[1] $entry[3] -Title $entry[2] -Provider FileSystem @silent
}
# One block after Delete, between separators (the menu's own after Calculate size… closes it; separators that meet
# are merged): Convert…, Resize ▸, Reduce size ▸, Rotate ▸, Remove metadata, Extract audio. Media files only, by
# extension. (The agent needs no entry of its own: "Ask the agent…" sends the selection, and agent.md is sent.)
Add-PcCommand media-convert { Show-MediaDialog Convert } -Title 'Convert…' -Silent -Provider FileSystem
Add-PcMenuItem 'Convert…' media-convert -Extension ($script:MediaImageExtensions + $script:MediaVideoExtensions + $script:MediaAudioExtensions) -Provider FileSystem -After 'Delete'
# Ctrl+Shift+M (M for media; Ctrl+M is Multi-rename): Convert… for the selection, shown next to it in the menu.
Set-PcKey Ctrl+Shift+M media-convert -Provider FileSystem
Add-PcMenuItem -Separator -Provider FileSystem -After 'Delete'
$anchor = @{ After = 'Convert…' }
foreach ($entry in $mediaResize) {
    Add-PcMenuItem $entry[0] $entry[1] -Menu 'Resize' -Extension $(if ($entry[1] -in $mediaForVideo) { $mediaImages + $mediaVideos } else { $mediaImages }) -Provider FileSystem @anchor
    $anchor = @{}
}
$anchor = @{ After = 'Resize' }
foreach ($entry in $mediaReduce) {
    Add-PcMenuItem $entry[0] $entry[1] -Menu 'Reduce size' -Extension $(if ($entry[1] -in $mediaForVideo) { $mediaImages + $mediaVideos } else { $mediaImages }) -Provider FileSystem @anchor
    $anchor = @{}
}

# Extras (#242): Rotate ▸ turns in place (lossless for JPEG and video; the original to the Recycle Bin), Remove
# metadata writes clean copies next to them (privacy before sharing), Extract audio the videos' sound.
$mediaRotate = @(
    @('90° right', 'media-rotate-right', 'Rotate: 90° clockwise', { Set-MediaOrientation $selPaths -Rotate 90 -ReplaceOriginal }),
    @('90° left', 'media-rotate-left', 'Rotate: 90° counter-clockwise', { Set-MediaOrientation $selPaths -Rotate 270 -ReplaceOriginal }),
    @('180°', 'media-rotate-180', 'Rotate: 180°', { Set-MediaOrientation $selPaths -Rotate 180 -ReplaceOriginal }),
    @('Flip horizontal', 'media-flip-horizontal', 'Flip horizontally', { Set-MediaOrientation $selPaths -Flip Horizontal -ReplaceOriginal }),
    @('Flip vertical', 'media-flip-vertical', 'Flip vertically', { Set-MediaOrientation $selPaths -Flip Vertical -ReplaceOriginal })
)
$anchor = @{ After = 'Reduce size' }
foreach ($entry in $mediaRotate) {
    Add-PcCommand $entry[1] $entry[3] -Title $entry[2] -Provider FileSystem
    Add-PcMenuItem $entry[0] $entry[1] -Menu 'Rotate' -Extension ($mediaImages + $mediaVideos) -Provider FileSystem @anchor
    $anchor = @{}
}
$mediaClean = @('jpg', 'jpeg', 'jfif', 'png', 'webp', 'tif', 'tiff', 'heic', 'heif', 'hif', 'avif') + $script:MediaVideoExtensions + $script:MediaAudioExtensions
Add-PcCommand media-strip { Remove-MediaMetadata $selPaths } -Title 'Remove metadata' -Provider FileSystem
Add-PcMenuItem 'Remove metadata' media-strip -Extension $mediaClean -Provider FileSystem -After 'Rotate'
Add-PcCommand media-extract-audio { Export-MediaAudio $selPaths } -Title 'Extract audio' -Provider FileSystem
Add-PcMenuItem 'Extract audio' media-extract-audio -Extension $script:MediaVideoExtensions -Provider FileSystem -After 'Remove metadata'
Add-PcCommand media-contact-sheet { New-MediaContactSheet $selPaths } -Title 'Contact sheet' -Provider FileSystem
Add-PcMenuItem 'Contact sheet' media-contact-sheet -Extension ($script:MediaImageExtensions + $script:MediaVideoExtensions) -Provider FileSystem -After 'Extract audio'

Add-PcCommand media-info { Get-MediaInfo $selPaths | Format-List } -Title 'Media info' -Provider FileSystem
Add-PcCommand media-install-ffmpeg { winget install --id Gyan.FFmpeg --exact --source winget; Get-MediaTool -Refresh } -Title 'Install ffmpeg (winget)'

# Columns (#240): Resolution where a folder holds images or video, Duration and Codec where it holds video or audio,
# FPS where it holds video (folder tests tag it media-visual, media-av, media-video). They are -Folder columns: the
# listing never waits for ffprobe, and the facts are cached by path, size and time for every runspace.
Register-PcFolderInfo media-visual -Provider FileSystem -Test { param($Folder) Test-MediaFolder $Folder image, video }
Register-PcFolderInfo media-av -Provider FileSystem -Test { param($Folder) Test-MediaFolder $Folder video, audio }
Register-PcFolderInfo media-video -Provider FileSystem -Test { param($Folder) Test-MediaFolder $Folder video }
foreach ($mediaColumn in $script:MediaColumns) {
    $mediaCells = [scriptblock]::Create("param(`$Folder, `$Names) Get-MediaColumn `$Folder `$Names '$($mediaColumn[0])'")
    Register-PcColumn $mediaColumn[0] -Provider FileSystem -Tag $mediaColumn[2] -Width $mediaColumn[1] -Align $mediaColumn[3] -Folder $mediaCells
}

# The explain viewer (Ctrl+Shift+F3) on video and audio (#240): ffprobe's facts, and instructions that ask where it
# plays, why it is big and which command would help.
Register-PcDescriber media-ffprobe -Extension ($script:MediaVideoExtensions + $script:MediaAudioExtensions) -Kind File -Facts {
    param($Path, $Item)
    Get-MediaExplainFacts $Path
} -InstructionsFile ([IO.Path]::Combine("$script:MediaDir", 'explain-media.md'))
