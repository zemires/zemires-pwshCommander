// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Wire protocol between the app (src-tauri/src/session.rs; tests/session.ts in the integration tests) and the PwshCommander.Bridge module
// running inside pwsh. Newline-delimited JSON over a per-session named pipe.

import type { AppTheme } from './config'

/** One directory entry, kept short on the wire (thousands per listing). */
export interface Entry {
  /** name */
  n: string
  /** is container */
  d: boolean
  /** size in bytes, -1 for containers / unknown */
  s: number
  /** last write time, unix ms (0 = unknown) */
  m: number
  /** attribute letters: r h s a l */
  a: string
  /** Cells in the PowerShell format view (only when the listing asked for `format`), one per FormatColumn. */
  f?: string[]
  /**
   * The same cells with their SGR escape sequences ($PSStyle, #197), '' for a cell without any; only on rows that
   * have one. The panel draws these, and sorts and sizes by `f`.
   */
  fa?: string[]
  /** Plugin columns' cells (Register-PcColumn), one per `Listing.columns`; '' where none was computed. */
  c?: string[]
  /** Set by the page from a decorate event (Register-PcColor, #197): the name's style. Never from the bridge. */
  st?: FileStyle
}

/**
 * A file's style (Register-PcColor): a colour and text attributes, each optional. c: a design-system tag name
 * (yellow, orange, red, pink, purple, green, blue), `ansi:N` (0–15, the terminal palette), `#rrggbb` or `default`.
 */
export interface FileStyle {
  c?: string
  /** bold */
  b?: boolean
  /** italic */
  i?: boolean
  /** dim */
  d?: boolean
  /** strike through */
  s?: boolean
}

/** A plugin column (Register-PcColumn) of a listing. */
export interface PluginColumn {
  name: string
  /** Width in characters. */
  width: number
  align: 'left' | 'right'
  /** The first error its value gave in this listing. */
  error?: string
  /** A -Folder column (API 1.7): its cells arrive with the listing's decorate event. */
  deferred?: boolean
}

/** A column of the PowerShell format view: a table view header from the type's format data (Get-FormatData). */
export interface FormatColumn {
  label: string
  /** Characters; 0 = takes the remaining width. */
  width: number
  align: 'left' | 'right' | 'center'
}

export interface ListFormat {
  /** The format view's name ("children", "ThumbprintTable"…), '' when the type has no table view. */
  view: string
  /** The first item's type name. */
  type: string
  columns: FormatColumn[]
  error?: string
}

/** An item of a Show-PcList popup: an Entry plus its path ('' for objects without one, such as processes). */
export interface ListItem extends Entry {
  /** File-system path, the virtual path of a zip entry (C:\a.zip\x.txt), or the provider path (PSPath). */
  p: string
}

/** Show-PcList -Actions: a key for that list only. */
export interface ListAction {
  chord: string
  title: string
  /** PowerShell typed in the session ($sel/$selPaths are the list's targets). */
  script?: string
  /** Or a UI action id / keys.ps1 command name. */
  action?: string
  /** Take the targets out of the list when the script succeeds. */
  drop: boolean
}

export interface ShowListEvent {
  t: 'list'
  /** Keys for this list only (omitted when none). */
  actions?: ListAction[]
  /** Show-PcList -Id: replaces the open list of the same id in place (omitted when none). */
  id?: string
  title: string
  /** FileSystem, Archive (zip entries, possibly with files), another provider's name, or '' (mixed / none). */
  provider: string
  items: ListItem[]
  /** The items' table view (as Listing.format); null when they have none or are too many to format. */
  format: ListFormat | null
}

export interface Listing {
  path: string
  provider: string
  parent: string | null
  errors: number
  items: Entry[]
  /**
   * Set when the folder is inside an archive (provider "Archive"): the archive file. Its path
   * continues past the archive's name, e.g. C:\dir\backup.zip\sub.
   */
  archive?: string
  /** The archive's format: zip, tar, tar.gz, 7z, rar, gz… */
  archiveFormat?: string
  /** write: entries can be added, replaced, renamed and removed. False for 7z, RAR, xz and files under other names. */
  archiveOps?: { write: boolean }
  /** The PowerShell format view's columns, when asked for with `format` (not inside archives). */
  format?: ListFormat | null
  /** A plugin's script drive (Register-PcDrive, provider "PcScript"): what it can do, and how often to re-list. */
  pcDrive?: PcDriveInfo
  /** Plugin columns of the normal view whose scope covers this folder (none: null). */
  columns?: PluginColumn[] | null
  /** Some cells were not computed: too many items, or the columns ran out of time. */
  columnsCut?: boolean
  /** The folder's provider registered a content store (API 1.2): copy, move, view and folder sizes work on its items. */
  content?: boolean
  /** The volume of a file-system folder (inside a zip: the archive's), in bytes; other providers: null. */
  space?: DiskSpace | null
  /** The folder's tags from folder infos' -Test (Register-PcFolderInfo, API 1.7): -Tag scopes match them. */
  tags?: string[] | null
  /** Deferred columns, colours or folder infos apply: a decorate event with this id among its ids follows. */
  decorate?: string | null
  /** Folder infos whose -Test failed: name → first error. */
  decorErrors?: Record<string, string> | null
}

/**
 * What a listing's deferred work found (API 1.7), sent after it: for every listing whose `decorate` is in ids.
 * columns: a -Folder column's cells by column name, as [index into Listing.items, text]; styles: [index, palette
 * index]; tags, status and title: from folder infos' -Folder; errors: rule or column name → first error.
 */
export interface DecorateEvent {
  t: 'decorate'
  ids: string[]
  path: string
  columns: Record<string, [number, string][]>
  palette: FileStyle[]
  styles: [number, number][]
  tags: string[]
  status: string
  title: string
  errors: Record<string, string>
}

/** Free, used and total size of a volume, in bytes (free: what the user may still write). */
export interface DiskSpace {
  free: number
  used: number
  total: number
}

/** A drive's operations: F8 (remove), Shift+F6 (rename), F7 (newItem), F5 (copy), F3 (read, API 1.3). */
export type PcDriveOp = 'remove' | 'rename' | 'newItem' | 'copy' | 'read'

export interface PcDriveInfo {
  name: string
  ops: PcDriveOp[]
  /** Re-list every this many milliseconds while a panel shows the drive; 0 = never. */
  refresh: number
}

export interface DriveInfo {
  name: string
  root: string
  provider: string
  path: string
  free: number | null
  used: number | null
  description: string | null
  /** A plugin drive's -Icon (a toolbar icon name or a glyph). */
  icon?: string | null
}

/** A row of the explain viewer's facts: text, or bytes / a time (ms) the page formats. */
export interface FactRow {
  label: string
  value: string
  bytes?: number
  time?: number
}

/** The `describe` op's reply (Describe.cs, #174). */
export interface Described {
  path: string
  kind: 'file' | 'folder' | 'item'
  /** The describer that matched: generic, image, media, archive, executable, folder, item, or a registered one (#174 PR 4). */
  describer: string
  /** Its version: part of the explain cache key. */
  version: string
  /** Size and time stamp; '' when the provider has none (never cached). */
  stamp: string
  facts: { summary: string; rows: FactRow[]; markdown?: string }
  /** The target's provider as the bridge matched it (FileSystem, Archive, Azure…). */
  provider?: string
  /** The describer's instructions for the model (Markdown); none: the page's short request for its kind. */
  instructions?: string
  /** Its `## Per part` and `## Combine` instructions, for material in parts (§4.3). */
  perPart?: string
  combine?: string
  /** The material in parts (a workbook's sheets, a long document's sections): explained one by one, then combined. */
  parts?: { title: string; text: string }[]
  /** Tools the model may use: 'read' (read_file, list_dir, find_items inside `project`). */
  tools?: string[]
  /** Code: the project folder (the nearest with .git, a solution, package.json…), and imports that are its files. */
  project?: string
  imports?: string[]
  /** The excerpt for the model: the head of the text, a hex dump of a binary, an archive's or folder's tree. */
  text?: string
  /** Images: the photo's EXIF and decoder facts (as imageInfo), formatted by the page. */
  image?: ImageInfo
  /**
   * With `vision` asked and a describer that wants images (images, -Vision): JPEGs for the model, longest side
   * ≤ 1568 px, at most 4 and 5 MB together.
   */
  images?: { mime: 'image/jpeg' | 'image/png'; data: string }[]
}

/**
 * A photo's EXIF as the bridge reads it (Exif.cs, #167): raw values, formatted by the renderer (lib/exif.ts).
 * Every field is optional.
 */
export interface ImageInfo {
  make?: string
  model?: string
  lens?: string
  software?: string
  /** mm. */
  focal?: number
  focal35?: number
  fNumber?: number
  /** Seconds as [numerator, denominator]. */
  exposure?: [number, number]
  iso?: number
  /** EV. */
  bias?: number
  /** EXIF Flash: bit 0 fired, 0x20 no flash function. */
  flash?: number
  /** "YYYY:MM:DD HH:MM:SS". */
  date?: string
  /** "+01:00". */
  offset?: string
  width?: number
  height?: number
  lat?: number
  lon?: number
  /** Fujifilm MakerNote FilmMode (0x1401). */
  filmMode?: number
  /** Fujifilm MakerNote Saturation (0x1003), also the monochrome simulations. */
  saturation?: number
  /** EXIF Orientation, 1–8. */
  orientation?: number
  /** EXIF ColorSpace: 1 sRGB, 2 Adobe RGB, 65535 uncalibrated. */
  colorSpace?: number
  /** EXIF Interoperability index: "R98" sRGB, "R03" Adobe RGB. */
  interop?: string
  // The file itself, not EXIF:
  fileSize?: number
  /** Local "YYYY-MM-DD HH:MM:SS". */
  modified?: string
  /** The decoder's own size, upright (a raw's, through the Raw Image Extension). */
  pixelWidth?: number
  pixelHeight?: number
  /** WPF's pixel format name: Bgr24, Rgba64, Gray8, Cmyk32, Indexed8… */
  pixelFormat?: string
  /** Frames or pages, when more than one. */
  frames?: number
  /** The embedded ICC profile's description. */
  colorProfile?: string
}

export interface FileHead {
  path: string
  /** -1: not known (the start of a large compressed file). */
  size: number
  truncated: boolean
  binary: boolean
  text: string | null
  /** A plugin drive's -Read language hint (`json`, `yaml`…): highlights the text when the name has no extension. */
  language?: string | null
}

export interface PanelSnapshot {
  dir: string
  provider: string
  selected: string[]
  cursor: string | null
}

/** Both panels' snapshots: what $sel, $selPaths, $cur, $other, $target… are made of. */
export interface SelectionPair {
  active: PanelSnapshot
  other: PanelSnapshot
}

export type RunKind = 'typed' | 'silent'

/** A gallery thumbnail to make (the thumbs op). */
export interface ThumbRequest {
  path: string
  kind: 'file' | 'ext' | 'dir'
}

export interface IconRequest {
  /** Cache key: ".ext", "dir", or a lower-cased full path for items with their own icon. */
  key: string
  path: string
  /** ext: any file with this extension (no disk access). dir: generic folder. path: the item's own icon. */
  kind: 'ext' | 'dir' | 'path'
}

/** A PowerShell job in the session (Get-Job), with its latest progress record. */
export interface JobInfo {
  id: number
  name: string
  command: string
  /** JobState: NotStarted, Running, Completed, Failed, Stopped, Blocked, Suspended, Stopping... */
  state: string
  /** Latest progress percentage, -1 when the job reports none. */
  percent: number
  status: string | null
  errors: number
  error: string | null
  /** unix ms, 0 = unknown */
  started: number
  ended: number
}

/** An active progress record of a command in the main session (Write-Progress & cmdlets). */
export interface ProgressBar {
  /** sourceId:activityId */
  key: string
  /** Nesting under its ParentActivityId (0 = top level). */
  depth: number
  activity: string
  status: string
  operation: string | null
  /** -1 = unknown */
  percent: number
  /** -1 = unknown */
  seconds: number
}

/** What a key, command or menu item does: a UI action id / command name, PowerShell text, or an agent prompt. */
export interface PcBinding {
  action?: string
  script?: string
  /** -Prompt: sent to the agent (with the selection and panels as context). */
  prompt?: string
  /** -Edit: the prompt goes into the agent's input to finish, not sent. */
  edit?: boolean
  title?: string | null
  /** Run quietly instead of typing it in the terminal. */
  silent?: boolean
  /** Move focus to the terminal while it runs. */
  terminal?: boolean
}

/**
 * -Provider / -Path of a key, command or menu entry: it applies only where the active panel (or the list
 * popup) has one of the providers and a folder matching one of the path wildcards (or below it). An empty
 * list does not restrict.
 */
export interface PcScope {
  provider: string[]
  path: string[]
  /** -Tag (API 1.7): the folder must have all of these tags (lower case; Register-PcFolderInfo). */
  tag?: string[]
}

export interface PcKey extends PcBinding {
  chord: string
  /** Remove-PcKey: unbinds the chord (a default binding, usually). */
  remove?: boolean
  scope?: PcScope
  /** -InTerminal: the key also works while the terminal (or the agent input) has focus, instead of PSReadLine. */
  inTerminal?: boolean
}

/** Add-PcCommand (script) or Add-PcPrompt (prompt). */
export interface PcCommand {
  name: string
  title?: string | null
  script?: string
  prompt?: string
  edit?: boolean
  silent?: boolean
  terminal?: boolean
  scope?: PcScope
}

export interface PcMenuItem extends PcBinding {
  separator?: boolean
  /** Lower-case extensions without dot; [] = any. */
  ext?: string[]
  target?: 'all' | 'file' | 'dir'
  scope?: PcScope
  /** -Menu (API 1.11): the title of the submenu the entry (or separator) is in; none = the top level. */
  menu?: string
}

/** Add-PcToolbarItem: a button in the title bar's toolbar. */
export interface PcToolbarItem extends PcBinding {
  separator?: boolean
  /** An icon name (`TOOLBAR_ICONS`), a character / emoji, or empty (the action's own icon). */
  icon?: string | null
  /** Extra hover text. */
  tooltip?: string | null
}

/** Add-PcHotlistItem: one folder (path), or a scriptblock (script) listing entries each time the hotlist opens. */
export interface PcHotlistItem {
  title: string
  path?: string
  script?: string
  /** An icon name (`TOOLBAR_ICONS`) or a character. */
  icon?: string | null
}

/**
 * Everything the default keys.ps1 and then the user's defined (Set-PcKey, Add-PcCommand, Add-PcMenuItem,
 * Add-PcToolbarItem and their Remove-), plus their errors.
 */
export interface PcKeysDef {
  /** The app's default keys.ps1. */
  defaultPath?: string
  /** The user's keys.ps1 ('' = none). */
  path: string
  keys: PcKey[]
  commands: PcCommand[]
  menu: PcMenuItem[]
  /** Missing from a bridge older than the toolbar. */
  toolbar?: PcToolbarItem[]
  /** Add-PcHotlistItem entries; missing from a bridge older than them. */
  hotlist?: PcHotlistItem[]
  /** Set-PcColor rules, in order; missing from a bridge older than them. */
  colors?: PcColorRule[]
  errors: string[]
  /** The exception type of each error, '' for a mistake in a definition; read by the app's log (applog.rs). */
  errorTypes?: string[]
}

/**
 * A Set-PcColor rule (#197), matched in the page (lib/fileColors.ts). Every condition given must hold; `style`
 * sets what the rule sets (false and colour `default` take away what an earlier rule set).
 */
export interface PcColorRule {
  /** Name wildcards (* and ?, case-insensitive); empty = every name. */
  pattern: string[]
  target: 'all' | 'file' | 'dir'
  /** Attribute letters (r h s a l) that must all be set. */
  attr?: string
  /** Size in bytes: larger / smaller than (folders have no size and never match). */
  larger?: number
  smaller?: number
  /** Last write older / newer than this many milliseconds. */
  older?: number
  newer?: number
  style: FileStyle
  scope?: PcScope
  /** What the rule matches, as text (Test-PcPlugin). */
  label?: string
}

/**
 * A plugin package found in the shipped or the user's plugins folder (Plugins.cs). ok: loaded; disabled:
 * config.disabledPlugins; overridden: a user plugin of the same name loads instead; skipped: message says why.
 */
export interface PluginInfo {
  name: string
  version: string
  description: string
  author: string
  dir: string
  source: 'shipped' | 'user'
  status: 'ok' | 'disabled' | 'overridden' | 'skipped'
  message: string | null
  /** Full paths of the binary modules the plugin imports (manifest Modules, API 1.2). */
  modules?: string[]
  /** A loaded plugin's agent.md (API 1.15; at most 8000 characters), for the agent's system prompt; null: none. */
  agent?: string | null
}

/** The `shortcut` op's reply. */
export interface ShortcutInfo {
  target: string | null
  kind: 'folder' | 'file' | 'missing' | 'other'
}

/** Requests the app sends, keyed by op, with their reply payloads. */
export interface BridgeOps {
  list: { args: { path: string; format?: boolean }; reply: Listing }
  drives: { args: Record<string, never>; reply: DriveInfo[] }
  read: { args: { path: string; max?: number }; reply: FileHead }
  /** The viewer's hex mode (#164): up to `length` (≤ 256 KiB) bytes at `offset`, base64; `size` is the file's. */
  readRange: { args: { path: string; offset: number; length: number }; reply: { path: string; size: number; offset: number; data: string } }
  /**
   * The hex view's find (#165): the nearest match of any of the patterns (base64, 1–4 of 1–256 bytes) starting at or
   * after `from`, or with `back` the last one starting before it. `ignoreCase` folds A–Z and À–Þ. `offset` null: not
   * found, or `stopped` after 10 s with the search at `reached`; `index` is the pattern that matched.
   */
  findBytes: {
    /** `budgetMs`: a shorter time budget than 10 s (tests). */
    args: { path: string; patterns: string[]; from: number; back?: boolean; ignoreCase?: boolean; budgetMs?: number }
    reply: { path: string; size: number; offset: number | null; index: number; stopped: boolean; reached: number }
  }
  /** Recursive size of a folder (no junctions followed, unreadable parts skipped). */
  dirSize: { args: { path: string }; reply: { size: number; files: number; dirs: number } }
  /**
   * The disk usage view (#33): `start` walks a folder tree in the background (events `usage`), `level` gives one of
   * its folders (with `files`: its files read again), `sync` drops subfolders the panel no longer lists and walks new
   * ones, `refresh` walks a folder again (the root: a new walk), `stop` keeps what was found, `close` drops the tree.
   */
  usage: { args: UsageArgs; reply: UsageReply }
  /**
   * Where a Windows shortcut (.lnk) points (#134). kind: folder or file (exists), missing (a path that does not
   * exist), other (no file-system path: This PC, a URL, an advertised MSI link; target null).
   */
  shortcut: { args: { path: string }; reply: ShortcutInfo }
  /**
   * Typed: replies at the next prompt; denied = the command failed with "access denied" (offer admin). sel: the
   * selection variables read this until the command ends, whatever is selected meanwhile. dir: go there first
   * (without a `loc` event); when that fails, nothing runs and the request fails.
   */
  run: { args: { script: string; kind: RunKind; sel?: SelectionPair; dir?: string }; reply: { success?: boolean; denied?: boolean; command?: string | null } | null }
  cd: { args: { path: string }; reply: { superseded?: boolean } | null }
  /** Shell icons as PNG data URLs keyed like the requests ("" = none). */
  icons: { args: { items: IconRequest[] }; reply: Record<string, string> }
  /**
   * A plain file for the media viewer: the path itself, an entry of a zip extracted to %TEMP%, and with
   * decode an image Chromium cannot show (HEIC, TIFF…) converted to PNG by Windows' codecs.
   */
  /**
   * A local file for the media viewer. `raw: 'preview'` (#166): a camera raw's embedded JPEG (its size in the
   * reply), or Windows' decode when it has none.
   */
  media: {
    args: { path: string; decode?: boolean; raw?: 'preview' | 'full' }
    /** `full`: the reply is the raw decoded (#167); `fullAvailable`: Windows has a decoder for this raw. */
    reply: { path: string; width?: number; height?: number; full?: boolean; fullAvailable?: boolean }
  }
  /** A photo's EXIF for the viewer's info panel (#167). */
  imageInfo: { args: { path: string }; reply: ImageInfo }
  /**
   * The explain viewer's facts (#174, Describe.cs): what a file, folder or item is, and the material for a model
   * (`text`, at most maxBytes, ≤ 1 MiB).
   */
  /** provider: the panel's, for matching registered describers (the bridge finds it itself when it can). */
  describe: { args: { path: string; maxBytes: number; provider?: string; vision?: boolean }; reply: Described }
  /**
   * Gallery thumbnails (#163, Thumbs.cs): one PNG file per item (null = none), at most 64 items. kind file: the
   * item's shell thumbnail (images, video frames…), else its icon; ext: the icon of files named like path (nothing is
   * read); dir: the folder icon. size is rounded up to a bucket (THUMB_BUCKETS), which the reply gives. pending: the
   * indexes whose thumbnail Windows is still making (OneDrive files not on this device): their icon now, the picture
   * when asked again shortly.
   */
  thumbs: { args: { items: ThumbRequest[]; size: number }; reply: { thumbs: (string | null)[]; size: number; pending?: number[] } }
  /**
   * Files and folders on the Windows clipboard (none when it holds something else); cut = Explorer's Cut
   * (move when pasted). With clear the clipboard is emptied instead (after a cut was pasted).
   */
  clipboard: { args: { clear?: boolean }; reply: { paths?: string[]; cut?: boolean } }
  /** Stop a job right away (Job.StopJob), without waiting for the prompt. */
  jobStop: { args: { job: number }; reply: Record<string, never> }
  /**
   * Sent by the app only (drop_target.rs, #88): a drag source's data object holding virtual files, marshaled for
   * this process (objref, base64), becomes the folder Drop:\<drop>; names are its top-level items as made safe.
   */
  dropShare: { args: { drop: number; objref: string }; reply: { names: string[] } }
  /** Sent by the app only: the drop ended (copied, moved or refused); Drop:\<drop> goes and its proxy is released. */
  dropRelease: { args: { drop: number }; reply: Record<string, never> }
  /**
   * The Windows (Explorer) context menu for items of one folder, at a point in physical screen pixels.
   * owner: the app's HWND as a decimal string (gets the foreground back). verb: the chosen command's
   * canonical verb (null if the menu was dismissed); "rename" is returned uninvoked for the app to do.
   * With verb (e.g. "properties") no menu is shown: that verb is invoked directly.
   */
  shellMenu: {
    args: { paths: string[]; x: number; y: number; owner: string; extended?: boolean; verb?: string }
    reply: { verb: string | null; invoked: boolean }
  }
  /** The answer to an `overwrite` question; sent by the app to the session that asked (`overwriteAnswer`). */
  overwrite: { args: { ask: string; answer: OverwriteAnswer }; reply: Record<string, never> }
  /** The app's answer to an index cmdlet's `indexAsk`: the open index (null: none), or what went wrong. Never sent by the page. */
  index: { args: { ask: string; index?: FileIndexInfo | null; error?: string }; reply: Record<string, never> }
  /** Find-PcItem in the background lane (the agent's find_items): at most max results (default 200), more = there were more. */
  find: { args: FindArgs; reply: { items: FindHit[]; more: boolean } }
  /** A command's syntax and Get-Help -Full text (at most 20 000 chars); fails when there is no such command. */
  help: { args: { name: string }; reply: { name: string; kind: string; text: string } }
  /** The syntax of every pwshCommander cmdlet and helper function, for the agent's system prompt. */
  agentCaps: { args: Record<string, never>; reply: { cmdlets: string } }
  /**
   * A script the agent wants to run: parse errors, and with PSScriptAnalyzer installed (analyzer true) its
   * findings: errors block the script, warnings show on its card.
   */
  checkScript: { args: { script: string }; reply: { errors: ScriptIssue[]; warnings: ScriptIssue[]; analyzer: boolean; tags: string[] } }
  /** A Show-PcDialog preview (dialog: the event's id; not id, which is the request's): its -Preview runs in the background lane with the values (stopped after 10 s). */
  dialogPreview: { args: { dialog: string; values: PcDialogValues }; reply: DialogPreview }
  /**
   * OK: the dialog's -Command builds the text in the background lane, which is then typed in the session like
   * `run` (the reply comes with the next prompt). The dialog is gone afterwards.
   */
  dialogOk: { args: { dialog: string; values: PcDialogValues; asJob?: boolean; sel?: SelectionPair; dir?: string }; reply: { success?: boolean; denied?: boolean; command?: string | null } | null }
  /** The dialog was cancelled: forget it. */
  dialogClose: { args: { dialog: string }; reply: Record<string, never> }
  /** The hotlist's common folders that exist (known folders, OneDrive, system, PowerShell, source roots). scriptsPath: the agent's scripts folder ('' = default). */
  hotlistFolders: { args: { scriptsPath?: string }; reply: HotlistFolder[] }
  /** Runs Add-PcHotlistItem -Items scriptblocks (text) in the background lane, 3 s for all: one result per script. */
  hotlistItems: { args: { scripts: string[] }; reply: HotlistItemsResult[] }
  /**
   * The tags (Register-PcFolderInfo -Test) that all of these file-system folders have themselves, of the ones asked
   * for: the item menu's -Tag entries for a folder listed in one without the tag (#327).
   */
  folderTags: { args: { paths: string[]; tags: string[] }; reply: { tags: string[] } }
  /** The installed font family names (GDI, per-user fonts included), sorted. */
  fonts: { args: Record<string, never>; reply: string[] }
}

/** A common folder of the hotlist; icon names a `TOOLBAR_ICONS` entry. */
export interface HotlistFolder {
  group: string
  name: string
  path: string
  icon: string
}

/** What one Add-PcHotlistItem -Items scriptblock gave: entries (name and icon optional), or the error that stopped it. */
export interface HotlistItemsResult {
  items: { path: string; name: string | null; icon: string | null }[]
  error: string | null
}

export type PcDialogFieldType = 'text' | 'bool' | 'choice' | 'number' | 'path' | 'multiline'

/** A Show-PcDialog field, normalized by the bridge (label defaults to the name, type to text). */
export interface PcDialogField {
  name: string
  label: string
  type: PcDialogFieldType
  default: string | number | boolean | null
  /** Choice: the options, in order. */
  options?: string[]
  /** Number: bounds. */
  min?: number
  max?: number
  /** Path: browse for a folder instead of a file. */
  folder?: boolean
  /** On the line of the field before it (never the first field). */
  inline?: boolean
  /** Text, Multiline: entries of a menu next to the field; choosing one inserts its text at the caret. */
  insert?: { text: string; label: string }[]
}

/** A preview row's state (Show-PcDialog: the row's PcState), which colours it. */
export type PcDialogRowState = 'error' | 'warning' | 'changed' | 'muted'

/** A dialog's values by field name: text, path, multiline and choice as strings, bool, number. */
export type PcDialogValues = Record<string, string | number | boolean>

/** A preview's rows as text: at most 1000 rows (more = there were more) and 8 columns. */
export interface DialogPreview {
  columns: string[]
  rows: string[][]
  more: boolean
  /** Each row's state, by index; only when some row has one. */
  states?: (PcDialogRowState | null)[]
}

/** A plugin's form (Show-PcDialog): the app shows it; preview, OK and close go back to the session that sent it. */
export interface DialogEvent {
  t: 'dialog'
  id: string
  title: string
  fields: PcDialogField[]
  /** It has a -Preview. */
  preview: boolean
  /** Shift+Enter runs it as a job (-Job). */
  job: boolean
  /** The OK button's label. */
  ok: string
}

/** A parse error or analyzer finding; line and column count from 1. */
export interface ScriptIssue {
  line: number
  column: number
  message: string
  /** The analyzer's rule (none for parse errors). */
  rule?: string
}

/** Find-PcItem's parameters, as the find op takes them. */
export interface FindArgs {
  paths: string[]
  names?: string[]
  exclude?: string[]
  regex?: boolean
  depth?: number
  text?: string
  textRegex?: boolean
  caseSensitive?: boolean
  wholeWord?: boolean
  notContaining?: boolean
  archives?: boolean
  files?: boolean
  dirs?: boolean
  max?: number
  /** Stops the search after this long (default 100 000 ms, under the op's 120 s timeout). */
  timeoutMs?: number
}

/** One find result: path (a zip entry's virtual path inside archives), container, size (-1 for folders), last write (unix ms). */
export interface FindHit {
  p: string
  d: boolean
  s: number
  m: number
}

/** The newest error of the last command, sent with the prompt that follows it (each field at most 4000 chars). */
export interface LastError {
  message: string
  /** The exception's type name. */
  type: string
  category: string
  /** FullyQualifiedErrorId. */
  id: string
  /** The command line it came from (InvocationInfo.Line). */
  line: string
  position: string
  stack: string
}
export type BridgeOp = keyof BridgeOps

/** Answers to "overwrite this existing item?"; the "All" ones last for the rest of the operation. */
export const OVERWRITE_ANSWERS = ['overwrite', 'skip', 'overwriteAll', 'skipAll', 'cancel'] as const
export type OverwriteAnswer = (typeof OVERWRITE_ANSWERS)[number]

/** Size (bytes) and last write time (ms since epoch) of the new or the existing item; null when unknown. */
export interface OverwriteFacts {
  size: number | null
  time: number | null
}

/**
 * Copy-PcItem, Move-PcItem, the archive cmdlets and Start-PcJob jobs found an existing file at the target and
 * wait for an answer (the overwrite op). job: the job's name when a background job asks.
 */
export interface OverwriteEvent {
  t: 'overwrite'
  ask: string
  target: string
  src: OverwriteFacts
  dst: OverwriteFacts
  job: string | null
}

/** PSReadLine token colours as escape sequences (`\x1b[93m`), by token. */
export type PsColorToken = 'command' | 'comment' | 'keyword' | 'string' | 'operator' | 'variable' | 'parameter' | 'type' | 'number' | 'member'
export type PsColors = Partial<Record<PsColorToken, string>>

/**
 * The session culture's short date and time patterns (.NET custom formats, Windows regional settings with
 * the user's changes) and what their "/", ":", "tt", "MMM"… stand for.
 */
export interface DateFormat {
  date: string
  time: string
  dateSep: string
  timeSep: string
  am: string
  pm: string
  /** Abbreviated and full month names (January first), and day names (Sunday first). */
  months?: string[]
  monthNames?: string[]
  days?: string[]
  dayNames?: string[]
}

/** Unsolicited events from the bridge. */
/** New-PcSession: open a terminal tab in cwd ('' = home) that types `command` once ready; title replaces its location. */
/**
 * Show-PcViewer (#41): text in the viewer (`text`, with a title and a language id or extension for highlighting), or
 * a file as F3 shows it (`path`, `provider`, `size`). `window`: a viewer window of its own.
 */
export type ViewEvent =
  | { t: 'view'; text: string; title: string; language: string | null; truncated: boolean; window: boolean }
  | { t: 'view'; path: string; provider: string; size: number; window: boolean }

export interface NewSessionEvent {
  t: 'newSession'
  command: string
  title: string
  cwd: string
}

/** A folder of a disk usage walk: sizes on disk (`size`) and logical (`length`) of everything below it. */
export interface UsageNode {
  n: string
  size: number
  length: number
  files: number
  folders: number
  /** Folders below that could not be read. */
  inaccessible: number
  /** Everything below has been read. */
  done: boolean
}

/** A walk's progress: its root's totals so far. */
export interface UsageEvent {
  t: 'usage'
  walk: number
  /** The walk read everything (not stopped). */
  done: boolean
  /** The walk, or a folder walked again, is running. */
  running: boolean
  stopped: boolean
  size: number
  length: number
  files: number
  folders: number
  inaccessible: number
  ms: number
}

export type UsageArgs =
  | { action: 'start'; path: string }
  | { action: 'level'; walk: number; path: string; files?: boolean }
  | { action: 'sync'; walk: number; path: string; names: string[] }
  | { action: 'refresh'; walk: number; path: string }
  | { action: 'stop' | 'close'; walk: number }

export interface UsageLevel {
  walk: number
  path: string
  /** false: the path is not in the walk's tree (start a new walk there). */
  inside: boolean
  ev?: UsageEvent
  node?: UsageNode
  dirs?: UsageNode[]
  /** The folder's files, read again (only when asked for). */
  files?: { n: string; size: number; length: number }[] | null
}

export type UsageReply = { walk: number; path?: string; changed?: boolean; started?: boolean } & Partial<UsageLevel>

/** The open index of Go to file (src-tauri/src/search/host.rs Info); unused: seconds since its last use. */
export interface FileIndexInfo {
  root: string
  kind: string
  files: number
  busy: boolean
  text: boolean
  unused: number
}

export type BridgeEvent =
  | UsageEvent
  | DecorateEvent
  /** dateFormat: the session's culture (Windows regional settings); missing from an older bridge. */
  | { t: 'hello'; pid: number; psVersion: string; location: string; dateFormat?: DateFormat }
  /** lastError: the last command's newest error (none when it had none). */
  | { t: 'prompt'; location: string; success: boolean; lastError?: LastError | null }
  /** A command line was accepted; command: its first line (at most 200 characters). Never logged. */
  | { t: 'busy'; command?: string }
  /** The 10 most recent jobs, sent whenever their state or progress changes. */
  | { t: 'jobs'; jobs: JobInfo[] }
  /** All active progress bars of the running command; [] when it completes or the prompt returns. */
  | { t: 'progress'; bars: ProgressBar[] }
  | { t: 'loc'; path: string; provider: string }
  /** keys.ps1 was loaded (at startup and on "Reload key mappings"). */
  | { t: 'keys'; def: PcKeysDef }
  /** The plugins the session found and which of them loaded (sent before 'keys', at start and on reload). */
  | { t: 'plugins'; plugins: PluginInfo[] }
  /** PSReadLine's token colours (sent after 'keys'): the app highlights code in them. */
  | { t: 'colors'; colors: PsColors }
  /** The colour mode chosen in Show-PcIntro (config.appTheme). */
  | { t: 'theme'; theme: AppTheme }
  /** The elevated helper of Invoke-PcAdmin started or ended. */
  | { t: 'admin'; running: boolean }
  /** Show-PcList: a collection to show as an item list in a popup (Find Files shows $found with it). */
  | ShowListEvent
  /**
   * Select-PcItem: select these names in the active or inactive panel (replacing its selection unless add);
   * with dir, the panel first goes to that folder (none of the items was in the panel's folder).
   */
  /** Select-PcItem; cursor (-Cursor, API 1.17): the cursor goes to names[0], now or when a listing shows it. */
  | { t: 'select'; side: 'active' | 'other'; names: string[]; dir: string | null; add: boolean; cursor?: boolean }
  /** An error outside a request. The app's log takes area, errorType and errorCode, never the message. */
  | { t: 'log'; level: string; message: string; area?: string; errorType?: string; errorCode?: number }
  /** A network scan (NetworkProvider) found other computers than before: panels on Network:\ reload. */
  | { t: 'network' }
  | DialogEvent
  | NewSessionEvent
  | ViewEvent
  /** An operation waits for "overwrite this existing item?". */
  | OverwriteEvent
  /** Edit-PcItem sent a save of a file to its drive (`SFTP:\web01\etc\hosts`), or could not (error). */
  | { t: 'saved'; path: string; error: string | null }
  /** After an app update: skills folders whose edited copy of the plugin skill was left as it is. One event per folder, once per app version. */
  | { t: 'skill'; outdated: string[] }
  /** The question was withdrawn (the command was stopped): close its dialog. */
  | { t: 'overwriteDone'; ask: string }
  /** An index cmdlet (Start-PcFileIndex…) asks the app, which answers with the `index` op; the page never sees it. */
  | { t: 'indexAsk'; ask: string; op: 'get' | 'start' | 'update' | 'stop' | 'clear'; path: string | null }
  /** Sent by the app: a cmdlet opened the index of Go to file for this folder, or closed it (null). */
  | { t: 'index'; root: string | null }
  | { t: 'exit'; code: number }

export interface BridgeReply {
  t: 'res'
  id: string
  ok: boolean
  data: unknown
  error: string | null
  /** A failure's exception type and HResult, for the app's log. */
  errorType?: string
  errorCode?: number
}
