Commands for images, video and audio files on disk. Paths are files or folders (folders: their media files,
`-Recurse` for subfolders); without paths they take the selection. Results go next to each source unless
`-Destination` says otherwise (`-Destination $target`: the other panel's folder); they never overwrite the source. All take `-WhatIf` (a plan: new names, sizes,
notes; nothing written), `-PassThru` (rows instead of the summary line) and `-AsJob` (a background job).

- `Get-MediaInfo [[-LiteralPath] <paths>] [-Recurse] [-Force]`: facts per file (Kind, Format, Width, Height, Duration,
  FrameRate, VideoCodec, AudioCodec, Bitrate, Length in bytes, Rotation, Hdr, HasAlpha, AudioStreams,
  SubtitleStreams, HasGps). Read-only: run it first to know what you are working with. Online-only cloud files are
  skipped with a warning; `-Force` downloads them, so use it only when the user agrees.
- `Convert-MediaItem <paths> -Format <f>`: another format. Images: jpg png tif bmp gif heic webp avif. Video: mp4 mkv
  webm mov; audio: mp3 m4a opus flac wav. Streams the new container takes are copied (fast, lossless); the rest is
  encoded (H.264/AAC for mp4, VP9/Opus for webm). Video options: `-VideoCodec h264|hevc|av1|vp9|copy`, `-Crf <n>`,
  `-Speed slow|medium|fast`, `-Fps <n>`, `-MaxBitrate 4M`, `-TargetSize 25MB`, `-AudioCodec aac|opus|mp3|flac|copy`,
  `-AudioBitrate 160k`, `-Start`/`-End` (seconds or m:ss) to cut. Image options: `-Quality 1-100`. Both: `-MaxSide`,
  `-Width`/`-Height`, `-StripMetadata`. A video to `-Format gif` or `webp` is an animation (12 fps, at most 480 px
  unless `-Fps`/`-MaxSide`; cut it with `-Start`/`-End`: long clips make huge files).
- `Resize-MediaItem <paths> -MaxSide 1920 | -Scale 50 | -Width 1920 -Height 1080`: smaller pictures or videos in
  their own format and codec (never larger unless `-Upscale`). "Make it 1080p" is `-Width 1920 -Height 1080`.
- `Compress-MediaItem <paths> -Quality 85|75|60 | -TargetSize 2MB`: smaller files, same size in pixels and format.
  Video: `-Quality` 85+ light, 65-84 medium, below strong; `-TargetSize` encodes in two passes to fit. Images: JPEG,
  WebP, AVIF by quality or target size; PNG losslessly or with `-Palette 256`. A result that is not smaller is not
  written.
- `-Preset '<name>'` on the three commands starts from a named preset; parameters given win. `Get-MediaPreset`
  lists them. Shipped: 'Web image' (WebP q80, 1920, no metadata), 'Messenger < 25 MB' (H.264/AAC MP4, 1280, 24 MB),
  'Plays everywhere (H.264/AAC MP4)', 'Archive (HEVC CRF 22)', 'GIF from clip', 'WebP from clip'.
- `Remove-MediaMetadata <paths>`: copies without location (GPS), camera, dates, titles and comments (name_clean.jpg),
  for sharing. JPEG, PNG and WebP keep every pixel (no re-encode); video and audio keep their streams and languages.
- `Set-MediaOrientation <paths> -Rotate 90|180|270 | -Flip Horizontal|Vertical`: turns (clockwise) or mirrors the
  picture as shown. JPEG and video turn without re-encoding (by their orientation or rotation flag); other images
  are written again.
- `Export-MediaAudio <paths> [-Format m4a|mp3|opus|flac|wav]`: the sound of videos as audio files, copied when the
  format takes the track (the default picks one that does), else encoded (`-AudioBitrate 192k`); `-Start`/`-End` cut.
- `New-MediaContactSheet <paths> [-Count 16] [-Columns 4] [-TileWidth 320]`: one picture per video with a grid of its
  frames and their times; images given together make one sheet with their names (`-NoCaption`: none).
- `-ReplaceOriginal`: each result takes its original's place and the original goes to the Recycle Bin (only when it
  reads back; for converting, resizing and compressing also only when it is smaller). Not with `-Destination`.
- ffmpeg is needed for video, audio, WebP and AVIF. If `Get-MediaTool` says it is not available, suggest
  `winget install --id Gyan.FFmpeg --exact --source winget` instead of trying.

How to handle requests:

- Run `Get-MediaInfo` on the files first (sizes, lengths, codecs), then choose; say briefly why.
- Pick the verb that matches: smaller files for email or chat → `Compress-MediaItem -TargetSize` (WhatsApp and most
  messengers: under 25 MB, or the 'Messenger < 25 MB' preset, which also makes the video play everywhere);
  "1080p", "half the size", "max 1920" → `Resize-MediaItem`; another format or codec, "plays on my TV/iPhone" →
  `Convert-MediaItem` (H.264/AAC in MP4 plays everywhere); a clip as GIF/WebP → `Convert-MediaItem -Format gif|webp`
  with `-Start`/`-End`; "remove the location", "before I share it" → `Remove-MediaMetadata`; "it's sideways",
  "upside down" → `Set-MediaOrientation` (`Get-MediaInfo` first: a Rotation other than 0 means it is already shown
  turned by its flag); "just the sound", "the audio as mp3" → `Export-MediaAudio`; "an overview", "thumbnails of the
  video", "a contact sheet" → `New-MediaContactSheet`.
- Propose one line as a run card, with the files written out or `$selPaths`. For more than 10 files, or a long video
  job, run it with `-WhatIf` first and show what it would write.
- Add `-ReplaceOriginal` only when the user asks to replace or overwrite the originals, and say so; otherwise new
  files are written next to the originals (or where the user says: `-Destination`).
- Encoding video takes a while: the terminal shows progress; for many files suggest `-AsJob`.
