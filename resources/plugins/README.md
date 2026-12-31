# Shipped plugins

Each folder here is a pwshCommander plugin: a `plugin.psd1` manifest and its entry script. The app ships this
folder as the extra resource `plugins` and replaces it on update.

Your own plugins go in `%APPDATA%\pwshCommander\plugins\` (Settings → Plugins → Open plugins folder). A plugin
there with the same `Name` as one here replaces it.

`Azure` is built from the source in `plugins/Azure` by `pnpm bridge`: the whole `Azure` folder here is build output
(git-ignored), so edit the plugin in `plugins/Azure/PwshCommander.Azure`.

`ShellExtensions` is script only and lives here as source: "Open in new terminal" (Ctrl+T), "Open in Windows
Explorer" (Ctrl+E) and, when Visual Studio Code is installed, "Open in VS Code".

`Containers` is script only too: Docker or Podman (whichever is on PATH) as the drive `Container:\` with
containers, images, volumes and networks; F3 inspect, F4 logs and Shift+F4 a shell in a new tab, start/stop/restart
in the item menu, "Pull image…" and "Prune…" in the palette.

`Processes` is script only and lives here as source: the `Proc:` drive, processes as a tree by parent (and flat in
`Proc:\All`) with CPU, memory, user and path, and kill (F8), kill tree (Shift+F8), priority, open file location and properties. Its data
comes from the bridge's `Get-PcProcess` (plugin API 1.3).

`Services` is script only and lives here as source: the `Svc:` drive, the Windows services with display name,
status, startup type and account, and start, stop (F8), restart (Shift+F8) and startup type (Alt+Enter), typed
inside `Invoke-PcAdmin` when the session is not elevated. Its data comes from the bridge's `Get-PcService` (plugin
API 1.8).

`Ports` is script only and lives here as source: the `Ports:` drive, the TCP listeners by port with their process
and its services, and the folders `Connections` and `UDP`; kill the process (F8) or go to it in `Proc:` (Alt+Enter).
Its data comes from the bridge's `Get-PcPort` (plugin API 1.21).

`MultiRename` is script only and lives here as source: Total Commander's multi-rename tool (Ctrl+M) as a
`Show-PcDialog` form with a live preview, built on the bridge's `Rename-PcItems`, `Get-PcRenamePlan` and
`Undo-PcRename` (plugin API 1.5).

`DirSync` is script only and lives here as source: "Compare and synchronize folders…" (Shift+F2), a result list
where each item's direction is chosen, and a sync in the foreground or as a job. It is built on the bridge's
`Compare-PcFolder`, `Sync-PcFolder` and `Show-PcList -Id` (plugin API 1.5).

`DiskUsage` is script only and lives here as source: the panel's disk usage view (folder sizes on disk with bars,
largest first) on Ctrl+Shift+F2 and in the toolbar, and "Disk usage report in the terminal" in the palette. It is
built on the app's `usageView` action and the bridge's `Get-PcFolderUsage` (plugin API 1.6).

`CloudDrives` is script only and lives here as source: OneDrive, Dropbox and Google Drive folders as drives in the
drive menu, and where files can stay online only a Cloud column with "Always keep on this device" / "Free up space".
It is built on the bridge's `Get-PcCloudRoot`, `Get-PcCloudState` and `Set-PcCloudState` (plugin API 1.6).

`Git` is script only and lives here as source: in folders of a Git work tree, a Git column (git's two letters),
names coloured by their state and the branch in the panel's status line, filled in after the listing; commands to
stage, unstage, discard, diff, log, blame and commit, and the Changes list (Ctrl+Shift+G). It is built on the
bridge's `Get-PcGitRoot`, `Get-PcGitStatus`, `Show-PcViewer` and the deferred decorations (plugin API 1.7), and
registers nothing without git.

`Checksums` is script only and lives here as source: "Create checksum files…" for the selection (`.sha256`,
`.md5`, `.sha1` or `.sha512`; one per file or one for all), "Verify checksums" with the result in a list, and
"Compare files by checksum" for two files. It is built on the bridge's `Get-PcFileHash` (plugin API 1.5).

`Media` is script only and lives here as source: `Get-MediaInfo` (size, codecs, frame rate, duration, rotation,
HDR, alpha, EXIF and GPS of images, video and audio; images read by Windows, the rest by ffprobe), `Get-MediaTool`
and "Install ffmpeg (winget)", and `Convert-MediaItem` for images (resized, upright, metadata kept), built on the
bridge's `Convert-PcImage` (plugin API 1.9), and for video and audio (remux when the streams fit, else codecs,
size, frame rate, cuts, hardware encoders) on the bridge's `Invoke-PcFfmpeg` (API 1.10, progress and Ctrl+C).
`Resize-MediaItem` and `Compress-MediaItem` resize and reduce images in their own format (target size, lossless
PNG, palettes, nothing written that is not smaller), from the item menu's Resize ▸ and Reduce size ▸ submenus
(`Add-PcMenuItem -Menu`, API 1.11) and the palette. `-ReplaceOriginal` puts the results in the originals' place
and the originals in the Recycle Bin (API 1.12). Convert…, Resize ▸ Custom… and Reduce size ▸ Custom… open dialogs
with a live preview that type the same commands; `-AsJob` (Shift+Enter) runs them as background jobs. Resize and
Compress take videos too: their own codec and container, CRF levels, `-TargetSize` in two passes (API 1.13).
Named presets (`-Preset 'Web image'`, `Get-MediaPreset`; your own in `media-presets.psd1`) and animated GIF/WebP from
video. Resolution, Duration, Codec and FPS columns in media folders, and a describer that explains video and audio
(Ctrl+Shift+F3) from ffprobe's facts. Its agent.md teaches the agent these commands. New files go next to the originals; the dialogs can write to a subfolder or the other panel. `Remove-MediaMetadata`, `Set-MediaOrientation` and `Export-MediaAudio` (Remove metadata, Rotate ▸, Extract audio) clean, turn and take the sound, JPEG and video without re-encoding (`Edit-PcImageMetadata`, API 1.16); `New-MediaContactSheet` (Contact sheet) draws a grid of a video's frames, or of the selected images, as one picture. ffmpeg is not
shipped.

`Repository` is script only and lives here as source: a describer for the explain viewer (Ctrl+Shift+F3) on code
repositories, with their commands to open, set up, build, run and test. It is built on the bridge's
`Get-PcRepositoryCommand` and `Register-PcDescriber -Contains` (plugin API 1.20).

`OhMyPosh` is script only and lives here as source: the terminal's prompt with Oh My Posh and the theme
`pwshCommander.omp.json`. It does nothing until the user runs "Oh My Posh prompt…", which offers to install Oh My Posh
with winget when it is missing. Oh My Posh is not shipped.

How to write one: [docs/plugins.md](../../docs/plugins.md), with complete samples in
[docs/plugin-sample](../../docs/plugin-sample). Every plugin here must pass `Test-PcPlugin`: an integration test
checks this folder and the samples.
