# Cloud drives (#29)

Tool (P2) from `2026-12-13-plugin-tools-design.md`: OneDrive (Files On-Demand), Google Drive for desktop and
Dropbox folders in the drive menu, a status column, and "Always keep on this device" / "Free up space".

## Analysis

- **What Windows offers.** OneDrive, Dropbox (since 2023), iCloud, Box and others are *Cloud Files API* (cfapi)
  sync providers. Their folders are registered sync roots: `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\
  Explorer\SyncRootManager\<Provider>!<SID>!<Account>` with `DisplayNameResource` and `UserSyncRoots\<SID>` = the
  folder. Every file and folder in there is a placeholder (a reparse point with a cloud tag, no link target).
- **State is in the attributes**, which a listing already has (`FileSystemInfo.Attributes`, the raw value):
  `FILE_ATTRIBUTE_PINNED` (0x80000) = always keep, `FILE_ATTRIBUTE_UNPINNED` (0x100000) = free up space requested,
  `RECALL_ON_DATA_ACCESS` (0x400000) / `RECALL_ON_OPEN` (0x40000) / `OFFLINE` (0x1000) = not on the device.
  Explorer's two commands are `attrib +P -U` and `attrib -P +U`, applied to a folder and everything in it; the
  provider then downloads or dehydrates in the background. No cfapi call or WinRT is needed.
- **Google Drive for desktop** streams through a virtual volume (label "Google Drive", usually `G:`, with `My Drive`
  inside); it is not cfapi, so it gets no status column or pin actions ("where supported"). Its mirror mode folder
  (`%USERPROFILE%\My Drive`) is a plain folder.
- **Dropbox** writes its folders to `%LOCALAPPDATA%\Dropbox\info.json` (`personal`/`business` → `path`); when such a
  folder is also a sync root, it supports both actions.
- **The drive menu** lists PSDrives (`DrivesScript`): FileSystem drives with any root already show there (pwsh's own
  `Temp:` does), with their description. A listing of `OneDrive:\` resolves to the real folder, so panels, `-Path`
  scopes and history keep working with real paths.

## Approach

Native parts go into the bridge as public cmdlets (plugin API 1.6), the UI is a script-only shipped plugin,
`CloudDrives`, as the tools design says.

### Bridge (`CloudFiles.cs`)

- `Get-PcCloudRoot` → `PcCloudRoot { Name, Provider, Path, OnDemand }`, from (in this order, first path wins):
  the sync roots of the current user (`OnDemand` true; provider from the key's prefix: OneDrive, Dropbox,
  GoogleDrive, iCloud, Box, else the prefix; name from `DisplayNameResource`, `@…` resolved with
  `SHLoadIndirectString`, else the folder's name), OneDrive's accounts (`Hotlist.OneDrive`, on-demand), Dropbox's
  `info.json`, Google Drive volumes (fixed, ready, label "Google Drive"; `My Drive` when present) and the mirror
  folder, then `PWSHCMD_CLOUD_ROOTS` (`Provider|Name|Path` separated by `;`, on-demand: other cfapi providers, and
  the tests). Only existing folders. Cached for 30 s per process (the listing runspaces share it), keyed by the
  variable too.
- `Get-PcCloudState [-LiteralPath] <string[]>` / `-InputObject <FileSystemInfo>` (pipeline) →
  `PcCloudState { Path, State, Pinned, Unpinned, Root }`; `State` is `None` (not in an on-demand root),
  `OnlineOnly`, `Available` or `AlwaysKeep` (`CloudFiles.StateOf`, pure: pinned wins, then any of unpinned,
  recall-on-access, recall-on-open, offline).
- `Set-PcCloudState [-LiteralPath] <string[]> -State AlwaysKeep|OnlineOnly|Available [-WhatIf]`: sets +P −U,
  −P +U or −P −U on each item and, for a folder, everything in it (depth first, no junctions or symbolic links: a
  cloud placeholder is a reparse point without a link target, so it is walked). Only inside an on-demand root,
  else an error per path. Stoppable, progress every 200 ms, one error per item that fails. `Available` ("stop
  always keeping") lets the provider decide again.
- `DrivesScript` gives a FileSystem drive whose root is a cloud root the icon `cloud` (`CloudFiles.DriveIcon`); the
  renderer's `driveIcon` takes a FileSystem drive's icon too.

### Loader

A plugin may create PSDrives (they are promoted to global). Today a reload keeps the old global drive (a moved
OneDrive folder would stay stale) and disabling the plugin leaves it. `plugins.ps1` now remembers the drives
plugins promoted (`$global:__pcPluginDrives`): one a plugin creates again replaces the old global one, one no
plugin creates again is removed after the import. PcScript drives keep their own bookkeeping.

### Plugin `resources/plugins/CloudDrives` (ApiVersion 1.6)

- One FileSystem PSDrive per root (`OneDrive:`, `OneDrive-Contoso:`, `Dropbox:`, `GoogleDrive:`…; the folder name
  made a drive name, `-2` on a clash), description = the root's name, so the drive menu lists them with the cloud
  icon and `cd OneDrive:` works in the terminal. A name taken by a drive that is not the plugin's gets the next
  free one; `$global:CloudDrives` (name → folder) tells the plugin's own drives from the user's on a reload.
  Listing a drive on a folder (`OneDrive:\`) gives the folder's path without a trailing `\` (`ListScript`).
- Column `☁` (`Register-PcColumn -Provider FileSystem -Path <on-demand roots>`, width 2): symbols like Explorer's
  status icons, ☁ online-only, ✓ available, ● always keep, from `Get-PcCloudState -InputObject $Item` (attributes
  only: cheap). Plain characters: no colour or tooltip (real icons would need an icon option on plugin columns).
- Commands scoped `-Provider FileSystem -Path <on-demand roots>` (palette and item menu after "Calculate size"):
  `cloud-keep` "Always keep on this device", `cloud-free` "Free up space", `cloud-auto` "Stop always keeping";
  each types `Set-PcCloudState -LiteralPath $selPaths -State …`. No default keys (Explorer has none).
- Hotlist entry "Cloud drives" (`-Items`): every root, icon `cloud`.
- Nothing is registered when no cloud folder is found (a reload after installing a client picks it up).

### Not in scope

Sync status (syncing, error, excluded) needs `CfGetPlaceholderInfo` or the shell's `System.StorageProviderState`
per item, which is too slow for a column; Google Drive's streaming volume has no public pin API.

## Tests

`describe('cloud drives')` in `session.int.test.ts`, with `PWSHCMD_CLOUD_ROOTS` pointing at a temporary folder
(NTFS keeps pinned/unpinned on any file): `Get-PcCloudRoot`, `Get-PcCloudState`, `Set-PcCloudState` on a file and
recursively on a folder, outside a root (error), `-WhatIf`; the plugin's drive in the `drives` op with the cloud
icon, the column's cells in a listing, the scoped commands, and the drive dropped when the plugin is disabled.
`CloudFiles.StateOf` for the recall attributes a test cannot set. The renderer's `driveIcon` in
`lib/scriptDrive.test.ts`.
