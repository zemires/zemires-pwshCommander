# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

@{
    Name          = 'Media'
    Version       = '0.15.1'
    Description   = 'Media files: facts about images, video and audio (size, codecs, frame rate, duration, rotation, HDR, alpha, EXIF and GPS) from Windows (WIC) or ffprobe; image conversion (JPEG, PNG, TIFF, BMP, GIF, HEIC by Windows; WebP, AVIF by ffmpeg) with resizing; resizing and reducing images and videos in their own format (Resize ▸ and Reduce size ▸ in the item menu; video target sizes with two passes); replacing originals safely (to the Recycle Bin); video and audio conversion by ffmpeg (remux, codecs, size, frame rate, cuts, hardware encoders) with progress; animated GIF and WebP from video; named presets (shipped and your own, -Preset); Resolution, Duration, Codec and FPS columns in media folders; explanations of video and audio (Ctrl+Shift+F3); agent instructions (agent.md); removing metadata (JPEG, PNG and WebP without re-encoding; video and audio streams copied), turning and mirroring (JPEG and video by their flags) and extracting audio (Rotate ▸, Remove metadata and Extract audio in the item menu); contact sheets of videos and images (Contact sheet); Convert… (Ctrl+Shift+M), Resize… and Reduce size… dialogs with a live preview; background jobs.'
    Author        = 'zemires'
    ApiVersion    = '1.17'
    EntryScript   = 'Media.ps1'
}
