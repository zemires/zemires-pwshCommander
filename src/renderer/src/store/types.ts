// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { ColumnTarget } from '../lib/columnModel'
import type { ColumnLayout } from '@shared/columns'
import type { DateFormat, DialogEvent, DiskSpace, Entry, FileHead, JobInfo, LastError, ListAction, ListFormat, ListItem, OverwriteEvent, PcDialogValues, PcDriveInfo, PcKeysDef, PluginColumn, PluginInfo, ProgressBar, PsColors, SelectionPair } from '@shared/protocol'
import type { Config } from '@shared/config'
import type { MediaKind } from '@shared/media'
import type { ViewMode } from '@shared/viewer'
import type { UpdateState } from '@shared/update'
import type { DeviceJoin, LicenceInfo } from '@shared/licence'
import { type GalleryContent, type PanelHistory, type SearchItem, type SearchPlace, THUMB_DEFAULT } from '@shared/ipc'
import type { QuickMode, SortSpec } from '../lib/entries'
import type { FindOptions } from '../lib/ps'
import type { AgentView, Focus } from '../lib/agent'
import type { ToolbarIcon } from '../lib/toolbar'
import type { JumpTarget } from '../lib/driveJump'
import type { DropHover } from '../lib/drop'
import type { ExplainAnswer, ExplainItem } from '../lib/explain'
import type { UsageState } from '../lib/usage'

export type Side = 'left' | 'right'
/** What has columns of its own to change (#198): a panel, or the list popup. */
export type ColumnPlace = Side | 'list'
export const other = (s: Side): Side => (s === 'left' ? 'right' : 'left')

export interface Panel {
  path: string
  provider: string
  parent: string | null
  /** The archive file when the panel shows a folder inside one (provider "Archive"), else ''. */
  archive: string
  /** Whether that archive can be changed (7z, RAR… and archives under another name cannot). */
  archiveWrite: boolean
  /** A plugin drive's name, operations and refresh interval (Register-PcDrive), else null. */
  pcDrive: PcDriveInfo | null
  /** A content-store drive (Listing.content): copy, move, view and size work like on files. */
  content: boolean
  /** Plugin columns (Register-PcColumn) of the normal view, after Ext. */
  columns: PluginColumn[]
  /** Some of their cells were not computed (too many items, or too slow). */
  columnsCut: boolean
  /** The folder's tags (API 1.7): the listing's (`listTags`, from -Test) and its decorate event's; -Tag scopes match them. */
  tags: string[]
  listTags: string[]
  /** The listing's decorate id: the event with it among its ids belongs to this panel; null when none follows. */
  decorate: string | null
  /** Folder infos' status text, right in the status line ('' none), and its tooltip. */
  status: string
  statusTitle: string
  /** The folder's volume (Listing.space): free and total size in the header; null for other providers. */
  space: DiskSpace | null
  raw: Entry[]
  /** Sorted and filtered; includes the ".." row first when there is a parent. */
  entries: Entry[]
  cursor: number
  selected: ReadonlySet<string>
  sort: SortSpec
  loading: boolean
  error: string | null
  renaming: boolean
  /** Folder sizes calculated with Space, by name: null while calculating. Cleared on navigation. */
  dirSizes: ReadonlyMap<string, number | null>
  /** Quick filter (Ctrl+S) applied to `entries`; '' = none. Cleared when the panel changes folder. */
  filter: string
  /** The open quick filter / quick search box, if any. */
  quick: { mode: QuickMode; text: string } | null
  /** 'format': the items as PowerShell formats them (the type's table view from Get-FormatData); 'gallery': tiles. */
  view: PanelView
  /** The gallery's thumbnail size in px (saved in session.json, per panel). */
  thumbSize: number
  /** The format view's columns from the last listing; null in the normal view, inside archives or on failure. */
  format: ListFormat | null
  /** Folders visited (Alt+Left / Alt+Right, the history menu), saved in session.json. */
  history: PanelHistory
  /** The disk usage view's walk and shown folder (#33); null outside that view. */
  usage: UsageState | null
}

/** 'usage': disk usage (#33), sizes on disk with bars; never saved, so a restart starts no walk. */
export type PanelView = 'normal' | 'format' | 'gallery' | 'usage'

export interface MenuItem {
  label: string
  hint?: string
  /** An icon left of the label (the drive menu: a plugin drive's -Icon). */
  icon?: ToolbarIcon
  /** Muted text after the label (the hotlist: a folder's path); the filter matches it too. */
  detail?: string
  /** A section title: not selectable, hidden while filtering. */
  heading?: boolean
  /** A muted line (loading, an error): not selectable, hidden while filtering. */
  note?: boolean
  /** The drive menu: the drive its keys open (lib/driveJump.ts); a menu with these types drive names. */
  jump?: JumpTarget
  /** The drive menu: the shortest keys that open the row, shown faintly at the right. */
  keys?: string
  run: () => void
}

/** The F3 viewer dialog. */
export type ViewerDialog = Extract<Dialog, { kind: 'viewer' }>

export type Dialog =
  | {
      kind: 'confirm'
      title: string
      message: string
      confirmLabel: string
      danger?: boolean
      /** Shown under the message in the terminal font (a command). */
      detail?: string
      onConfirm: () => void
      /** Esc or Cancel. */
      onCancel?: () => void
      /** Offers "As job" (Shift+Enter): run the operation as a background job instead. */
      onJob?: () => void
    }
  | {
      kind: 'input'
      title: string
      label: string
      value: string
      select?: [number, number]
      /** A dropdown under the input that follows its text and changes it (Alt+<key> focuses it). of: the option the text stands for, '' for none. */
      choice?: { label: string; key: string; none: string; options: { value: string; label: string }[]; of: (v: string) => string; apply: (v: string, option: string) => string }
      /** A checkbox under the input (Alt+O toggles it); its state is passed to onSubmit/onJob. */
      option?: { label: string; checked: boolean }
      /** A second checkbox (Alt+<key> toggles it; key is a letter of the label); its state is the third argument. */
      option2?: { label: string; checked: boolean; key: string }
      onSubmit: (v: string, option: boolean, option2: boolean) => void
      onJob?: (v: string, option: boolean, option2: boolean) => void
    }
  /** An operation waits: overwrite this existing item? (Overwrite / Skip / Overwrite all / Skip all / Cancel) */
  | { kind: 'overwrite'; title: string; ask: OverwriteAsk }
  /** An action was started while a command runs in the terminal (store/busy.ts). */
  | { kind: 'busy'; title: string; ask: BusyAsk }
  /** A plugin's form (Show-PcDialog). */
  | { kind: 'form'; title: string; form: FormAsk }
  | { kind: 'menu'; title: string; items: MenuItem[]; filter: boolean }
  | {
      kind: 'viewer'
      title: string
      head: FileHead | null
      error: string | null
      /** Images, video and audio: shown from a pcmedia: URL instead of as text. */
      media?: { kind: MediaKind; url: string | null; size: number; fullAvailable?: boolean }
      /** What the find box starts with (the search of the list it was opened from). */
      find?: string
      /** The path's provider, so the refresh button reads it the same way again. */
      provider?: string
      /** The path is in a content store (Az:…): media are downloaded by the bridge first. */
      content?: boolean
      /** How it opens (#164): text (or media) or hex; none: hex for a binary file. */
      mode?: ViewMode
      /** The line text opens at, with `find` its first match from there (a result of Go to file). */
      line?: number
      /** Where a Markdown document opens: the anchor of the link that opened it (viewer windows). */
      anchor?: string
      /** Show-PcViewer's text (#41): no file behind it, so no previous/next file. */
      standalone?: boolean
    }
  /** Ctrl+Shift+F3 (#174): what the targets are, their facts (store/explain.ts). */
  | {
      kind: 'explain'
      title: string
      items: ExplainItem[]
      /** Several items: the combining summary written once their explanations are done (design §1). */
      summary?: ExplainAnswer | null
      /** The consent bar: this provider would get file content for the first time. */
      consent?: { id: string; name: string; kb: number } | null
      /** Save found this file: the next Save replaces it. */
      saveAsk?: string | null
    }
  /** F3 on a folder (#163): its files as thumbnails; Enter views one, Esc there comes back. title = the folder. */
  | { kind: 'gallery'; title: string; gallery: GalleryContent; content?: boolean }
  | { kind: 'settings'; title: string }
  /** A view's columns (#198). target: where the layout is stored, and the columns the view had when it was opened. */
  | { kind: 'columns'; title: string; target: ColumnTarget; layout: ColumnLayout | undefined }
  | { kind: 'about'; title: string }
  /** A new version: Download and install / Skip this version / Later, then the download's progress. */
  | { kind: 'update'; title: string }
  /** First start: how is pwshCommander used, personal or at work (store/licence.ts). */
  | { kind: 'usage'; title: string; join?: DeviceJoin | null }
  /** Personal mode on a company device (#58): keep personal or switch to business (store/licence.ts). */
  | { kind: 'companyDevice'; title: string; join: DeviceJoin }
  | {
      kind: 'find'
      title: string
      /** The active panel's folder, and its selection (for "Only search in selected"). */
      folder: string
      selected: number
      options: FindOptions
      onSubmit: (o: FindOptions, onlySelected: boolean) => void
    }

/** A plugin's form and the session (terminal tab) that showed it: its preview and OK go there. */
export interface FormAsk {
  session: number
  e: DialogEvent
  /** What the form shows now, kept so it comes back with them when another dialog covered it. */
  values?: PcDialogValues
}

/** An overwrite question and the session (terminal tab) whose command or job asks it. */
export interface OverwriteAsk {
  session: number
  e: OverwriteEvent
}

export interface State {
  ready: boolean
  psVersion: string
  active: Side
  left: Panel
  right: Panel
  focus: Focus
  /** The agent pane's transcript and state (the conversation itself lives in main). */
  agent: AgentView
  /** "Allow changes for this chat": changing tools run without a card until /clear or a new conversation. */
  agentAllowChanges: boolean
  /** Text a keys.ps1 prompt with -Edit puts in the agent's input (n changes each time, so the same text applies again). */
  agentDraft: { text: string; n: number } | null
  busy: boolean
  dialog: Dialog | null
  config: Config
  terminalHeight: number
  showHidden: boolean
  message: string | null
  /** The session's 10 most recent PowerShell jobs, newest first. */
  jobs: JobInfo[]
  jobsOpen: boolean
  /** A drag over the window: the panel (folder row, move) or terminal that would take the drop (store/drops.ts). */
  dropHover: DropHover | null
  /** Progress bars of the command running in the terminal, shown bottom right. */
  progress: ProgressBar[]
  /** What keys.ps1 defined (null until it has loaded). */
  keysDef: PcKeysDef | null
  /** The plugins the active session found and which loaded (Settings → Plugins). */
  plugins: PluginInfo[]
  /** PSReadLine's token colours in the active session (null until it sent them): code highlighting uses them. */
  psColors: PsColors | null
  /** The registered licence key (#56), as the app checked it; null without one. */
  licence: LicenceInfo | null
  /** The regional date format of the first session (Date columns); null until its hello. */
  dateFormat: DateFormat | null
  /** chord → Set-PcKey -Title, for the F-key bar. */
  /** The open item context menu (right click, Shift+F10). */
  contextMenu: ContextMenuState | null
  /** The elevated helper (Invoke-PcAdmin) is running: commands run as administrator without a UAC prompt. */
  admin: boolean
  /** Automatic updates (src-tauri/src/updater.rs): the top bar offers a restart once one is downloaded. */
  update: UpdateState
  /** The Show-PcList popup (Find Files results), shown over the panels. */
  list: ListPopup | null
  /** The Go to file popup (Ctrl+G), shown over the panels. */
  goto: GoToState | null
  /**
   * The pwsh sessions (terminal tabs). ready, busy, psVersion, admin, jobs and progress above mirror the
   * active one's.
   */
  sessions: SessionInfo[]
  /** The id (Rust's, src-tauri/src/sessions.rs) of the session the terminal shows and the panels talk to; 0 until the first starts. */
  activeSession: number
}

/** What an action was started with: the selection variables, and the folder its relative names refer to. */
export interface RunStart {
  sel: SelectionPair
  dir: string
}

/** Where an action runs (store/busy.ts). */
export interface RunTarget {
  session: number
  /** It waited, or changed tab: it takes its folder along. */
  late: boolean
  /** The user is still with it, so a command that needs the terminal may take the keyboard. */
  focus: boolean
}

export type BusyAnswer = 'tab' | 'later' | 'stop' | 'cancel'
/** grace: nothing asked yet; opening: its new tab starts; waiting: until the running command ends. */
export type BusyStage = 'grace' | 'ask' | 'stopping' | 'opening' | 'waiting' | 'done'

/** An action held back by a running command. */
export interface BusyAsk {
  session: number
  /** The action's command, shown in the question. */
  script: string
  /** false: it belongs to its session, so no other tab is offered. */
  tabs: boolean
  /** The agent's command: given up when the agent is stopped. */
  agent: boolean
  stage: BusyStage
  /** Ctrl+C did not end the command. */
  stopFailed: boolean
  /** The viewer the question covers; it comes back afterwards. */
  under: Dialog | null
  timer: ReturnType<typeof setTimeout> | null
  settle: (t: RunTarget | null) => void
}

/** One pwsh session (a terminal tab). */
export interface SessionInfo {
  /** Stable React key: the first session's terminal exists before main has given it an id. */
  key: number
  /** The session's id in Rust (0 until started). */
  id: number
  /** pwsh's current location (the tab's title). */
  location: string
  ready: boolean
  busy: boolean
  /** The running command's first line ('' when idle or unknown). */
  command: string
  /** When the running command started (Date.now()); 0 when idle. */
  busySince: number
  /** Actions that wait for the running command to end (store/busy.ts). */
  waiting: number
  /** A full-screen program (vim, less) has the terminal: xterm shows the alternate buffer. */
  fullScreen: boolean
  psVersion: string
  admin: boolean
  jobs: JobInfo[]
  progress: ProgressBar[]
  /** The last command's error (from its prompt); null when it did not fail. */
  lastError: LastError | null
  /** The agent was asked about lastError already (the terminal's chip hides until the next error). */
  errorAsked: boolean
  /** The plugins this session loaded (its last `plugins` event). */
  plugins: PluginInfo[]
  /** keys.ps1 and the plugins were reloaded in another session since this one loaded them: reload on activation. */
  keysStale: boolean
  /** The tab's title (New-PcSession -Title); '' shows its location. */
  title: string
}

export type Mirrored = Pick<SessionInfo, 'ready' | 'busy' | 'psVersion' | 'admin' | 'jobs' | 'progress' | 'plugins'>

export const mirrored = (s: Mirrored): Mirrored => ({
  ready: s.ready,
  busy: s.busy,
  psVersion: s.psVersion,
  admin: s.admin,
  jobs: s.jobs,
  progress: s.progress,
  plugins: s.plugins,
})

/**
 * After keys.ps1 and the plugins were reloaded in the active session: the others are stale. Only the active session
 * serves listings and commands, so each one reloads when it becomes active (switchSession).
 */
export const keysReloaded = (sessions: SessionInfo[], activeId: number): SessionInfo[] =>
  sessions.map((s) => ({ ...s, keysStale: s.id !== activeId }))

export const newSessionInfo = (key: number, id: number, location = '', title = ''): SessionInfo => ({
  title,
  key,
  id,
  location,
  ready: false,
  busy: false,
  command: '',
  busySince: 0,
  waiting: 0,
  fullScreen: false,
  psVersion: '',
  admin: false,
  jobs: [],
  progress: [],
  lastError: null,
  errorAsked: false,
  plugins: [],
  keysStale: false,
})

/** A Show-PcList popup: items from anywhere, with the panel's commands on their full paths. */
export interface ListPopup {
  title: string
  /** Show-PcList -Id: a list shown again with the same id keeps its cursor and selection. */
  id?: string
  provider: string
  items: ListItem[]
  format: ListFormat | null
  cursor: number
  /** Selected item indexes. */
  selected: ReadonlySet<number>
  /** The text search that found the items (Alt+F7): the viewer's find box starts with it. */
  find?: string
  /** Show-PcList -Actions: keys for this list, by normalized chord, before the keymap. */
  actions: Map<string, ListAction>
}

/** The Go to file popup (store/goto.ts). */
export interface GoToState {
  /** What is searched; null while the panel's folder is looked at. */
  place: SearchPlace | null
  /** The folder is indexed only once the user agrees (Enter). */
  ask: boolean
  text: string
  items: SearchItem[]
  /** Files that match, and files in the index. */
  total: number
  files: number
  /** Text search: there may be more matches than these. */
  more: boolean
  /** The index is being built or renewed: the results may still change. */
  busy: boolean
  /** The first answer is there. */
  started: boolean
  cursor: number
  error: string | null
}

export interface ContextMenuItem {
  label: string
  hint?: string
  separator?: boolean
  run?: () => void
  /** A submenu (Add-PcMenuItem -Menu): opens to the side instead of running. */
  children?: ContextMenuItem[]
}

export interface ContextMenuState {
  /** Viewport position of the top-left corner (clamped to the window by the component). */
  x: number
  y: number
  items: ContextMenuItem[]
}

export const emptyPanel = (): Panel => ({
  path: '',
  provider: '',
  parent: null,
  archive: '',
  archiveWrite: true,
  pcDrive: null,
  content: false,
  columns: [],
  columnsCut: false,
  tags: [],
  listTags: [],
  decorate: null,
  status: '',
  statusTitle: '',
  space: null,
  raw: [],
  entries: [],
  cursor: 0,
  selected: new Set(),
  sort: { key: 'name', desc: false },
  loading: true,
  error: null,
  renaming: false,
  dirSizes: new Map(),
  filter: '',
  quick: null,
  view: 'normal',
  thumbSize: THUMB_DEFAULT,
  format: null,
  history: { paths: [], index: -1 },
  usage: null,
})
