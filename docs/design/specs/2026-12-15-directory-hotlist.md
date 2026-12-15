# Directory hotlist (#105)

## Why

The Ctrl+D hotlist was a bare list of `config.hotlist` paths. Adding a folder meant editing config.json, typing a
letter jumped to (and opened) the first entry starting with it, the common folders were missing, and plugins could
not add anything.

## Scope (option B of the issue discussion)

In: add/remove the current folder, filter as you type, common folders with icons (known folders, OneDrive personal
and business, system, PowerShell, pwshCommander, source roots, provider jump points), and a plugin/keys.ps1 API
with fixed and computed entries.

Later (follow-ups, some as shipped plugins on the new API): the Git repository root, recent folders across panels and
sessions, the other panel's and the sessions' locations, other sync clients (Dropbox, Google Drive, iCloud…),
Explorer's Quick Access and Libraries, named entries, editing entries in the menu, submenus.

## Approaches considered

- Everything in one change (all dynamic sources too): too large to review; dynamic sources are better proven as
  plugins on the new API.
- Core now, dynamic sources later (chosen).
- Minimal (no plugin API): leaves the plugin half of the issue open.

## Design

- **Menu** (`Dialogs.tsx` `Menu`, shared with every menu dialog): rows may carry a `detail` (muted path), be a
  `heading` or a `note` (not selectable). Filtering ranks (`lib/hotlist.ts` `filterRows`/`termRank`) instead of a
  plain substring test; Esc clears the filter first. The hotlist always shows the filter box.
- **Rows** (`hotlistRows`): the user's folders; "Add/Remove current folder" and "Edit hotlist in config.json…";
  `-Path` entries under "Shortcuts"; each `-Items` entry under its title; then the common folders by group and the
  provider jump points (`config.hotlistFolders`, default on).
- **Fast open**: the menu opens at once with what is known; the common folders (cached from the last open) and the
  `-Items` results replace the items when the bridge answers, only while that menu is still open.
- **Bridge** (`Hotlist.cs`): `hotlistFolders` (SHGetKnownFolderPath, so redirected folders resolve; OneDrive accounts
  and SharePoint libraries from the registry; existing folders only) and `hotlistItems` (scriptblocks in the listing
  pool, 3 s for all, 50 entries each).
- **API** (`dsl.ps1`, API 1.1): `Add-PcHotlistItem`, `Remove-PcHotlistItem`, `Clear-PcKeys -Hotlist`; published in
  `PcKeysDef.hotlist`; reported by `Test-PcPlugin` (`HotlistItems`).
- **Keys**: `hotlistAdd` on Ctrl+Shift+D (was free).

## Calls made without asking

- Icons are the app's line icons (`TOOLBAR_ICONS`), not the Windows shell's colour icons.
- The hotlist stays in config.json as a list of paths.
- Plugin entries get their own sections; known folders are not added to the drive menu.
