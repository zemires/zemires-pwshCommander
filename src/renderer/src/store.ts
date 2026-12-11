import type {
  BridgeEvent,
  DriveInfo,
  Entry,
  FileHead,
  JobInfo,
  ListFormat,
  ListItem,
  PanelSnapshot,
  PcBinding,
  PcKeysDef,
  ProgressBar,
} from '@shared/protocol'
import { isJobActive } from './lib/jobs'
import type { Config } from '@shared/config'
import type { LastPaths } from '@shared/ipc'
import type { FindOptions } from './lib/ps'
import { mediaType, mediaUrl, type MediaKind } from '@shared/media'
import { DEFAULT_CONFIG } from '@shared/config'
import { updateText, type UpdateState } from '@shared/update'
import {
  UP,
  findMatch,
  itemProvider,
  joinPath,
  maskToRegExp,
  nextSort,
  quickPattern,
  samePath,
  sortEntries,
  splitPath,
  type QuickMode,
  type SortKey,
  type SortSpec,
} from './lib/entries'
import { defaultKeymap, keyHints, keymapFromDef } from './lib/keys'
import { menuFor } from './lib/menu'
import * as cursorModel from './lib/cursor'
import type { CursorModel, CursorMove } from './lib/cursor'
import * as ps from './lib/ps'

export type Side = 'left' | 'right'
export const other = (s: Side): Side => (s === 'left' ? 'right' : 'left')

export interface Panel {
  path: string
  provider: string
  parent: string | null
  /** The zip file when the panel shows a folder inside an archive (provider "Archive"), else ''. */
  archive: string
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
  /** 'format': the items as PowerShell formats them (the type's table view from Get-FormatData). */
  view: PanelView
  /** The format view's columns from the last listing; null in the normal view, inside archives or on failure. */
  format: ListFormat | null
}

export type PanelView = 'normal' | 'format'

export interface MenuItem {
  label: string
  hint?: string
  run: () => void
}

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
      onSubmit: (v: string) => void
      onJob?: (v: string) => void
    }
  | { kind: 'menu'; title: string; items: MenuItem[]; filter: boolean }
  | {
      kind: 'viewer'
      title: string
      head: FileHead | null
      error: string | null
      /** Images, video and audio: shown from a pcmedia: URL instead of as text. */
      media?: { kind: MediaKind; url: string | null; size: number }
    }
  | { kind: 'settings'; title: string }
  | { kind: 'about'; title: string }
  | {
      kind: 'find'
      title: string
      /** The active panel's folder, and its selection (for "Only search in selected"). */
      folder: string
      selected: number
      options: FindOptions
      onSubmit: (o: FindOptions, onlySelected: boolean) => void
    }

export interface State {
  ready: boolean
  psVersion: string
  active: Side
  left: Panel
  right: Panel
  focus: 'panel' | 'terminal'
  busy: boolean
  dialog: Dialog | null
  config: Config
  terminalHeight: number
  showHidden: boolean
  message: string | null
  /** The session's 10 most recent PowerShell jobs, newest first. */
  jobs: JobInfo[]
  jobsOpen: boolean
  /** Progress bars of the command running in the terminal, shown bottom right. */
  progress: ProgressBar[]
  /** What keys.ps1 defined (null until it has loaded). */
  keysDef: PcKeysDef | null
  /** chord → Set-PcKey -Title, for the F-key bar. */
  keyTitles: ReadonlyMap<string, string>
  /** The open item context menu (right click, Shift+F10). */
  contextMenu: ContextMenuState | null
  /** The elevated helper (Invoke-PcAdmin) is running: commands run as administrator without a UAC prompt. */
  admin: boolean
  /** Automatic updates (src/main/updater.ts): the top bar offers a restart once one is downloaded. */
  update: UpdateState
  /** The Show-PcList popup (Find Files results), shown over the panels. */
  list: ListPopup | null
  /**
   * The pwsh sessions (terminal tabs). ready, busy, psVersion, admin, jobs and progress above mirror the
   * active one's.
   */
  sessions: SessionInfo[]
  /** The id (main's) of the session the terminal shows and the panels talk to; 0 until the first starts. */
  activeSession: number
}

/** One pwsh session (a terminal tab). */
export interface SessionInfo {
  /** Stable React key: the first session's terminal exists before main has given it an id. */
  key: number
  /** main's session id (0 until started). */
  id: number
  /** pwsh's current location (the tab's title). */
  location: string
  ready: boolean
  busy: boolean
  psVersion: string
  admin: boolean
  jobs: JobInfo[]
  progress: ProgressBar[]
}

type Mirrored = Pick<SessionInfo, 'ready' | 'busy' | 'psVersion' | 'admin' | 'jobs' | 'progress'>

const mirrored = (s: Mirrored): Mirrored => ({
  ready: s.ready,
  busy: s.busy,
  psVersion: s.psVersion,
  admin: s.admin,
  jobs: s.jobs,
  progress: s.progress,
})

const newSessionInfo = (key: number, id: number, location = ''): SessionInfo => ({
  key,
  id,
  location,
  ready: false,
  busy: false,
  psVersion: '',
  admin: false,
  jobs: [],
  progress: [],
})

/** A Show-PcList popup: items from anywhere, with the panel's commands on their full paths. */
export interface ListPopup {
  title: string
  provider: string
  items: ListItem[]
  format: ListFormat | null
  cursor: number
  /** Selected item indexes. */
  selected: ReadonlySet<number>
}

export interface ContextMenuItem {
  label: string
  hint?: string
  separator?: boolean
  run?: () => void
}

export interface ContextMenuState {
  /** Viewport position of the top-left corner (clamped to the window by the component). */
  x: number
  y: number
  items: ContextMenuItem[]
}

const emptyPanel = (): Panel => ({
  path: '',
  provider: '',
  parent: null,
  archive: '',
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
  format: null,
})

/** Labels for the command palette. */
export const ACTION_TITLES: Record<string, string> = {
  view: 'View file',
  edit: 'Edit file',
  copy: 'Copy',
  move: 'Move / rename',
  pack: 'Pack into zip archive',
  unpack: 'Unpack zip archives',
  rename: 'Rename in place',
  toggleSelectSize: 'Select and calculate folder size',
  mkdir: 'New folder',
  delete: 'Delete (as set in Settings)',
  deletePermanent: 'Delete the other way (Shift)',
  drivesLeft: 'Drives: left panel',
  drivesRight: 'Drives: right panel',
  find: 'Find files',
  swapPanels: 'Swap panels',
  openInOther: 'Open in other panel',
  reread: 'Reread',
  selectMask: 'Expand selection (by mask)',
  deselectMask: 'Shrink selection (by mask)',
  invertSelection: 'Invert selection',
  selectAll: 'Select all',
  deselectAll: 'Deselect all',
  sortName: 'Sort by name',
  sortExt: 'Sort by extension',
  sortTime: 'Sort by time',
  sortSize: 'Sort by size',
  hotlist: 'Directory hotlist',
  toggleHidden: 'Show / hide hidden files',
  toggleView: 'Switch view: normal / PowerShell format',
  toggleTerminal: 'Focus terminal / panels',
  settings: 'Settings',
  about: 'About pwshCommander',
  jobs: 'Background jobs',
  quickFilter: 'Quick filter',
  quickSearch: 'Quick search',
  clearFilter: 'Clear quick filter',
  clearJobs: 'Clear finished jobs',
  contextMenu: 'Item menu',
  shellMenu: 'Windows context menu',
  properties: 'Properties (Windows)',
  editKeys: 'Edit key mappings and menu (keys.ps1)',
  viewDefaultKeys: 'View default key mappings and menu',
  reloadKeys: 'Reload key mappings and menu',
  openConfig: 'Open config.json',
  root: 'Go to root',
  adminRun: 'Run as administrator… (Invoke-PcAdmin)',
  stopAdmin: 'Stop administrator helper',
  checkUpdate: 'Check for updates',
  installUpdate: 'Restart to update',
  newSession: 'New PowerShell session (terminal tab)',
  closeSession: 'Close PowerShell session',
  nextSession: 'Next PowerShell session',
  prevSession: 'Previous PowerShell session',
}

/** Keep calculated folder sizes for folders that still exist after a re-list. */
function keepExisting(sizes: ReadonlyMap<string, number | null>, items: Entry[]): ReadonlyMap<string, number | null> {
  if (sizes.size === 0) return sizes
  const dirs = new Set(items.filter((i) => i.d).map((i) => i.n))
  return new Map([...sizes].filter(([n]) => dirs.has(n)))
}

class Store {
  state: State = {
    ready: false,
    psVersion: '',
    active: 'left',
    left: emptyPanel(),
    right: emptyPanel(),
    focus: 'panel',
    busy: false,
    dialog: null,
    config: DEFAULT_CONFIG,
    terminalHeight: DEFAULT_CONFIG.terminalHeight,
    showHidden: DEFAULT_CONFIG.showHidden,
    message: null,
    jobs: [],
    jobsOpen: false,
    progress: [],
    keysDef: null,
    keyTitles: new Map(),
    contextMenu: null,
    admin: false,
    update: { status: 'disabled' },
    list: null,
    sessions: [newSessionInfo(1, 0)],
    activeSession: 0,
  }
  /** chord → UI action id, keys.ps1 command name, or "ps:<n>" (PowerShell from Set-PcKey). */
  keymap = defaultKeymap()
  private keyScripts: PcBinding[] = []
  /** Rows visible per panel; set by the panel component, used for PageUp/PageDown. */
  pageSize: Record<Side, number> = { left: 20, right: 20 }
  private listeners = new Set<() => void>()
  private loadToken: Record<Side, number> = { left: 0, right: 0 }
  private pendingFocus: Record<Side, string | null> = { left: null, right: null }
  /** Names Select-PcItem selects once the panel has gone to their folder. */
  private pendingSelect: Record<Side, string[] | null> = { left: null, right: null }
  /** pwsh's location per session id, set optimistically by our own cd (unlike SessionInfo.location). */
  private shells = new Map<number, string>()
  /** The active session's location as far as generated commands are concerned. */
  private get shellLocation(): string {
    return this.shells.get(this.state.activeSession) ?? ''
  }
  private set shellLocation(v: string) {
    this.shells.set(this.state.activeSession, v)
  }
  /** Terminal output by session id, for the xterm showing it; buffered until that terminal registers. */
  private terminals = new Map<number, (data: string) => void>()
  private termBuffers = new Map<number, string[]>()
  private sessionKey = 1
  /** The terminal's size in cells, for new sessions. */
  private termSize = { cols: 120, rows: 30 }
  /** The start folders have been opened (on the first session's hello). */
  private started = false
  private returnFocusOnPrompt = false
  /** Text was put on the command line from a panel (Ctrl+Enter...): Enter in the panel runs it. */
  private cmdDirty = false
  private selectionScheduled = false
  /** The user's home folder (from main, once the first session started). */
  home = ''

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  get = (): State => this.state

  private set(patch: Partial<State>): void {
    this.state = { ...this.state, ...patch }
    for (const fn of this.listeners) fn()
  }

  private setPanel(side: Side, patch: Partial<Panel>): void {
    this.set({ [side]: { ...this.state[side], ...patch } } as Partial<State>)
    this.scheduleSelection()
    if (patch.path !== undefined || patch.sort !== undefined || patch.view !== undefined) this.rememberPaths()
  }

  /** The panels' folders from the last run; null once the start folders are open. */
  private lastPaths: LastPaths | null = { left: '', right: '' }
  private savedPaths = ''

  /** Saves the panels' folders and sort orders for the next start (only after the start folders are open). */
  private rememberPaths(): void {
    if (this.lastPaths) return
    const { left, right } = this.state
    const paths: LastPaths = {
      left: left.path,
      right: right.path,
      leftSort: left.sort,
      rightSort: right.sort,
      leftView: left.view,
      rightView: right.view,
    }
    const key = JSON.stringify(paths)
    if (key === this.savedPaths) return
    this.savedPaths = key
    window.pc.saveLastPaths(paths)
  }

  /** Opens the first folder that lists: the last run's, the configured start folder, then home. */
  private async openStart(side: Side, candidates: string[], opts: { cd?: boolean } = {}): Promise<void> {
    const seen = new Set<string>()
    for (const path of candidates) {
      if (!path || seen.has(path.toLowerCase())) continue
      seen.add(path.toLowerCase())
      if (await this.load(side, path, { ...opts, quiet: true })) return
    }
  }

  panel(side: Side = this.state.active): Panel {
    return this.state[side]
  }

  // ------------------------------------------------------------------ startup & bridge events

  async init(): Promise<void> {
    const [config, last] = await Promise.all([window.pc.getConfig(), window.pc.lastPaths()])
    this.lastPaths = last
    this.set({ config, terminalHeight: config.terminalHeight, showHidden: config.showHidden })
    // The last run's sort orders and views apply before the first listing arrives.
    if (last.leftSort) this.setPanel('left', { sort: last.leftSort })
    if (last.rightSort) this.setPanel('right', { sort: last.rightSort })
    if (last.leftView) this.setPanel('left', { view: last.leftView })
    if (last.rightView) this.setPanel('right', { view: last.rightView })
    window.pc.onEvent((id, e) => this.onEvent(id, e))
    window.pc.onPtyData((id, data) => {
      const write = this.terminals.get(id)
      if (write) write(data)
      else {
        const buf = this.termBuffers.get(id) ?? []
        buf.push(data)
        this.termBuffers.set(id, buf)
      }
    })
    window.pc.onUpdate((update) => this.set({ update }))
    void window.pc.updateState().then((update) => this.set({ update }))
  }

  /** Called by the first session's terminal once it knows its size. Resolves with the session's id. */
  async startSession(cols: number, rows: number): Promise<number> {
    this.termSize = { cols, rows }
    const { home, id } = await window.pc.start(cols, rows)
    this.home = home
    const first = this.state.sessions[0]
    this.set({ sessions: [{ ...first, id }], activeSession: id })
    return id
  }

  /** A terminal shows session id's output from now on (buffered output first). Returns the unregister. */
  attachTerminal(id: number, write: (data: string) => void, size: { cols: number; rows: number }): () => void {
    this.termSize = size
    this.terminals.set(id, write)
    const buf = this.termBuffers.get(id)
    this.termBuffers.delete(id)
    if (buf) write(buf.join(''))
    return () => {
      if (this.terminals.get(id) === write) this.terminals.delete(id)
    }
  }

  /** The terminal was resized (cells), for sessions started later. */
  noteTerminalSize(cols: number, rows: number): void {
    this.termSize = { cols, rows }
  }

  private session(id: number): SessionInfo | undefined {
    return this.state.sessions.find((s) => s.id === id)
  }

  /** Updates a session's record; the active one's also shows at the top level of the state. */
  private updateSession(id: number, patch: Partial<SessionInfo>): void {
    const cur = this.session(id)
    if (!cur) return
    const next = { ...cur, ...patch }
    const sessions = this.state.sessions.map((s) => (s.id === id ? next : s))
    this.set(id === this.state.activeSession ? { sessions, ...mirrored(next) } : { sessions })
  }

  private onEvent(id: number, e: BridgeEvent): void {
    const isActive = id === this.state.activeSession
    switch (e.t) {
      case 'hello': {
        this.shells.set(id, e.location)
        this.updateSession(id, { ready: true, psVersion: e.psVersion, location: e.location })
        if (this.started) {
          // A later session: it starts in the panel's folder when that is on disk; cd it there otherwise
          // (registry, archives…).
          if (isActive) this.syncShell()
          break
        }
        this.started = true
        const c = this.state.config
        const last = this.lastPaths ?? { left: '', right: '' }
        const home = this.home || e.location
        void Promise.all([
          this.openStart('right', [last.right, c.rightPath, home], { cd: false }),
          this.openStart('left', [last.left, c.leftPath, home]),
        ]).then(() => {
          this.lastPaths = null
          this.rememberPaths()
        })
        break
      }
      case 'prompt':
        this.shells.set(id, e.location)
        // The command ended: bars it never completed (Ctrl+C, errors) go too.
        this.updateSession(id, { busy: false, progress: [], location: e.location })
        // Location changes arrive as 'loc' events; here we only refresh what the command may have changed.
        void this.reload('left')
        void this.reload('right')
        if (!isActive) break
        this.cmdDirty = false
        if (this.returnFocusOnPrompt) {
          this.returnFocusOnPrompt = false
          this.setFocus('panel')
        }
        break
      case 'busy':
        if (isActive) this.cmdDirty = false
        this.updateSession(id, { busy: true })
        break
      case 'loc': {
        // Our own cd (set optimistically) is no news; that matters inside an archive, where the shell
        // stays in the archive's folder and the panel must not follow it there.
        const own = samePath(e.path, this.shells.get(id) ?? '')
        this.shells.set(id, e.path)
        this.updateSession(id, { location: e.path })
        if (isActive && !own && !samePath(this.panel().path, e.path)) void this.load(this.state.active, e.path, { cd: false })
        break
      }
      case 'exit':
        // A session we closed ourselves is already gone: its exit is no news.
        if (!this.session(id)) break
        if (this.state.sessions.length > 1) this.removeSession(id)
        else this.set({ ready: false, message: `pwsh exited (code ${e.code}). Close the window or restart the app.` })
        break
      case 'log':
        console.warn('[bridge]', e.message)
        break
      case 'jobs':
        this.onJobs(id, e.jobs)
        break
      case 'network':
        for (const side of ['left', 'right'] as const) if (this.state[side].provider === 'Network') void this.reload(side)
        break
      case 'progress':
        this.updateSession(id, { progress: e.bars })
        break
      case 'keys':
        // Every session loads keys.ps1; the active one's (the one just started or reloaded) counts.
        if (isActive) this.onKeys(e.def)
        break
      case 'admin':
        this.updateSession(id, { admin: e.running })
        break
      case 'list':
        this.closeContextMenu()
        this.set({
          list: { title: e.title, provider: e.provider, items: e.items, format: e.format, cursor: 0, selected: new Set() },
          focus: 'panel',
        })
        this.scheduleSelection()
        break
      case 'select':
        if (isActive) this.onSelect(e.side === 'other' ? other(this.state.active) : this.state.active, e.names, e.dir, e.add)
        break
    }
  }

  /** Select-PcItem: selects the names in a panel, after going to their folder when dir is given. */
  private onSelect(side: Side, names: string[], dir: string | null, add: boolean): void {
    if (dir && !samePath(this.state[side].path, dir)) {
      this.pendingSelect[side] = names
      void this.load(side, dir, { cd: side === this.state.active, focusName: names[0] }).then((ok) => {
        if (!ok) this.pendingSelect[side] = null
      })
      return
    }
    this.selectNames(side, names, add)
  }

  /** Selects the panel's entries with these names (case-insensitive); flashes how many it did not find. */
  private selectNames(side: Side, names: string[], add: boolean): void {
    const p = this.state[side]
    const byName = new Map(p.entries.filter((e) => e !== UP).map((e) => [e.n.toLowerCase(), e.n]))
    const selected = new Set(add ? p.selected : [])
    let missing = 0
    for (const n of names) {
      const real = byName.get(n.toLowerCase())
      if (real) selected.add(real)
      else missing++
    }
    this.setPanel(side, { selected })
    if (missing > 0) this.flash(`Select-PcItem: ${missing} of ${names.length} items not found in the panel`)
  }

  /** keys.ps1 loaded: it alone defines the keys, unless it defined none (missing or broken file). */
  private onKeys(def: PcKeysDef): void {
    const km = keymapFromDef(def.keys)
    const errors = [...def.errors, ...km.errors]
    const known = new Set([...Object.keys(this.actions), ...def.commands.map((c) => c.name)])
    const check = (action: string | undefined, where: string): void => {
      if (action && !known.has(action)) errors.push(`unknown action '${action}' (${where})`)
    }
    for (const [chord, action] of km.map) if (!action.startsWith('ps:')) check(action, chord)
    for (const m of def.menu) check(m.action, `menu '${m.title}'`)

    if (km.map.size > 0) {
      this.keymap = km.map
      this.keyScripts = km.scripts
      this.set({ keysDef: def, keyTitles: km.titles })
    } else if (this.state.keysDef && this.state.keysDef.keys.length > 0) {
      // A reload of a broken file (syntax error): keep the keys that work until it is fixed.
      errors.push('no keys defined, keeping the previous ones')
    } else {
      this.keymap = defaultKeymap()
      this.keyScripts = []
      this.set({ keysDef: def, keyTitles: new Map() })
      errors.push('no keys defined, using the built-in ones')
    }
    if (errors.length > 0) {
      for (const err of errors) console.warn('[keys.ps1]', err)
      this.flash(`keys.ps1: ${errors[0]}${errors.length > 1 ? ` (+${errors.length - 1} more, see the terminal)` : ''}`)
      // The terminal shows pwsh's own errors already; list ours there too.
      const lines = errors.map((x) => `  ${x}`).join('\n')
      void this.run(`Write-Warning ${ps.q(`keys.ps1 problems:\n${lines}`)}`, { kind: 'silent' })
    }
  }

  /** A job that just finished may have changed files: refresh both panels and say how it ended. */
  private onJobs(id: number, jobs: JobInfo[]): void {
    const before = new Map((this.session(id)?.jobs ?? []).map((j) => [j.id, j]))
    const finished = jobs.filter((j) => {
      if (isJobActive(j.state)) return false
      const b = before.get(j.id)
      // A short job can finish before it is first seen.
      return b ? isJobActive(b.state) : j.ended > Date.now() - 5000
    })
    this.updateSession(id, { jobs })
    if (finished.length === 0) return
    void this.reload('left')
    void this.reload('right')
    const j = finished[0]
    const how =
      j.state === 'Completed' && j.errors > 0
        ? `completed with ${j.errors} error${j.errors > 1 ? 's' : ''}`
        : j.state === 'Stopped'
          ? 'cancelled'
          : j.state.toLowerCase()
    this.flash(`Job "${j.name}" ${how}${j.error ? `: ${j.error}` : ''}`)
  }

  toggleJobs(open = !this.state.jobsOpen): void {
    this.set({ jobsOpen: open })
  }

  stopJob(id: number): void {
    window.pc.request('jobStop', { job: id }).catch((e: Error) => this.flash(e.message))
  }

  clearJobs(): void {
    void this.run(ps.CLEAR_JOBS, { kind: 'silent' })
  }

  // ------------------------------------------------------------------ loading

  /** Lists a folder into a panel. Resolves false when it could not be listed (quiet: without a message). */
  async load(side: Side, path: string, opts: { focusName?: string; cd?: boolean; quiet?: boolean } = {}): Promise<boolean> {
    const token = ++this.loadToken[side]
    this.setPanel(side, { loading: true })
    try {
      const l = await window.pc.request('list', { path, format: this.state[side].view === 'format' })
      if (token !== this.loadToken[side]) return false
      const p = this.state[side]
      // The quick filter belongs to the folder it was typed in.
      const filter = samePath(p.path, l.path) ? p.filter : ''
      const entries = this.arrange(l.items, p.sort, l.parent, filter)
      const focus = opts.focusName ?? this.pendingFocus[side]
      this.pendingFocus[side] = null
      let cursor = 0
      if (focus) cursor = Math.max(0, entries.findIndex((x) => x.n.toLowerCase() === focus.toLowerCase()))
      this.setPanel(side, {
        path: l.path,
        provider: l.provider,
        parent: l.parent,
        archive: l.archive ?? '',
        raw: l.items,
        entries,
        cursor,
        selected: new Set(),
        loading: false,
        error: null,
        renaming: false,
        dirSizes: samePath(p.path, l.path) ? keepExisting(p.dirSizes, l.items) : new Map(),
        filter,
        quick: samePath(p.path, l.path) ? p.quick : null,
        format: l.format ?? null,
      })
      if (side === this.state.active && opts.cd !== false) this.syncShell()
      const names = this.pendingSelect[side]
      this.pendingSelect[side] = null
      if (names) this.selectNames(side, names, false)
      return true
    } catch (err) {
      if (token !== this.loadToken[side]) return false
      this.setPanel(side, { loading: false })
      if (!opts.quiet) this.flash((err as Error).message)
      return false
    }
  }

  /**
   * Switches a panel between the normal columns and the PowerShell format view (the items' table view from
   * their format data). The panel re-lists, keeping cursor and selection.
   */
  toggleView(side: Side = this.state.active): void {
    const p = this.state[side]
    const view: PanelView = p.view === 'format' ? 'normal' : 'format'
    this.setPanel(side, { view, format: view === 'normal' ? null : p.format })
    void this.reload(side)
  }

  /** Re-list keeping cursor and selection by name. Falls back to the nearest existing parent. */
  async reload(side: Side): Promise<void> {
    const p = this.state[side]
    // A listing on its way is newer anyway; re-listing the old folder would cancel it (Select-PcItem's
    // go-to-folder races the prompt's reload).
    if (!p.path || p.loading) return
    const token = ++this.loadToken[side]
    try {
      const l = await window.pc.request('list', { path: p.path, format: p.view === 'format' })
      if (token !== this.loadToken[side]) return
      const cur = this.state[side]
      const entries = this.arrange(l.items, cur.sort, l.parent, cur.filter)
      const want = this.pendingFocus[side] ?? cur.entries[cur.cursor]?.n
      this.pendingFocus[side] = null
      let cursor = want ? entries.findIndex((x) => x.n.toLowerCase() === want.toLowerCase()) : -1
      if (cursor < 0) cursor = Math.min(cur.cursor, entries.length - 1)
      const names = new Set(l.items.map((x) => x.n))
      const selected = new Set([...cur.selected].filter((n) => names.has(n)))
      this.setPanel(side, {
        raw: l.items,
        entries,
        cursor: Math.max(0, cursor),
        selected,
        parent: l.parent,
        provider: l.provider,
        archive: l.archive ?? '',
        dirSizes: keepExisting(cur.dirSizes, l.items),
        format: l.format ?? null,
      })
    } catch {
      if (token !== this.loadToken[side]) return
      if (p.parent) void this.load(side, p.parent, { cd: side === this.state.active })
    }
  }

  private arrange(items: Entry[], sort: SortSpec, parent: string | null, filter: string): Entry[] {
    let sorted = sortEntries(items, sort, this.state.showHidden)
    const re = quickPattern(filter, 'filter')
    if (re) sorted = sorted.filter((e) => re.test(e.n))
    return parent ? [UP, ...sorted] : sorted
  }

  /**
   * Keep pwsh's location on the active panel's directory (silent, coalesced in the bridge). Inside a
   * zip archive, which pwsh cannot enter, that is the folder holding the archive.
   */
  private syncShell(): void {
    const p = this.panel()
    let dir = p.archive ? p.archive.replace(/[\\/][^\\/]*$/, '') : p.path
    if (/^[a-z]:$/i.test(dir)) dir += '\\' // "C:" alone would mean the drive's current folder
    if (!dir || samePath(dir, this.shellLocation)) return
    this.shellLocation = dir
    window.pc.request('cd', { path: dir }).catch((e: Error) => this.flash(e.message))
  }

  private scheduleSelection(): void {
    if (this.selectionScheduled) return
    this.selectionScheduled = true
    requestAnimationFrame(() => {
      this.selectionScheduled = false
      const snap = (s: Side): PanelSnapshot => {
        const p = this.state[s]
        const cur = p.entries[p.cursor]
        return {
          dir: p.path,
          provider: p.provider,
          selected: [...p.selected].map((n) => joinPath(p.path, n)),
          cursor: cur && cur !== UP ? joinPath(p.path, cur.n) : null,
        }
      }
      // While the list popup is open, $sel/$selPaths/$cur are its items (its commands use $selPaths too).
      const l = this.state.list
      const active = snap(this.state.active)
      if (l) {
        const c = l.items[l.cursor]
        active.selected = [...l.selected].sort((a, b) => a - b).map((i) => l.items[i]?.p).filter((p): p is string => !!p)
        active.cursor = c?.p || null
      }
      window.pc.setSelection(active, snap(other(this.state.active)))
    })
  }

  // ------------------------------------------------------------------ helpers

  flash(message: string): void {
    this.set({ message })
    window.setTimeout(() => {
      if (this.state.message === message) this.set({ message: null })
    }, 5000)
  }

  setFocus(focus: 'panel' | 'terminal'): void {
    if (this.state.focus !== focus) this.set({ focus })
  }

  setTerminalHeight(h: number): void {
    this.set({ terminalHeight: Math.min(0.85, Math.max(0.15, h)) })
  }

  openDialog(dialog: Dialog | null): void {
    this.set({ dialog })
  }

  /** Apply settings for live preview without saving them. */
  previewConfig(patch: Partial<Config>): void {
    this.set({ config: { ...this.state.config, ...patch } })
    if (patch.showHidden !== undefined) this.applyHidden(patch.showHidden)
  }

  async saveConfig(patch: Partial<Config>): Promise<void> {
    try {
      const config = await window.pc.saveConfig(patch)
      this.set({ config })
      this.applyHidden(config.showHidden)
    } catch (e) {
      this.flash(`Could not save settings: ${(e as Error).message}`)
    }
  }

  /** Shows or hides hidden items in both panels, keeping the cursor on its item. */
  private applyHidden(show: boolean): void {
    if (show === this.state.showHidden) return
    this.set({ showHidden: show })
    for (const s of ['left', 'right'] as const) {
      const p = this.state[s]
      const name = p.entries[p.cursor]?.n
      const entries = this.arrange(p.raw, p.sort, p.parent, p.filter)
      this.setPanel(s, { entries, cursor: Math.max(0, entries.findIndex((x) => x.n === name)) })
    }
  }

  private cursorEntry(side: Side = this.state.active): Entry | undefined {
    const p = this.state[side]
    return p.entries[p.cursor]
  }

  /** Selected names, or the cursor item (never ".."). */
  private targets(side: Side = this.state.active): string[] {
    const p = this.state[side]
    if (p.selected.size > 0) return p.entries.filter((e) => p.selected.has(e.n)).map((e) => e.n)
    const c = p.entries[p.cursor]
    return c && c !== UP ? [c.n] : []
  }

  private pathsArg(names: string[]): string {
    const p = this.panel()
    return ps.pathsArg(
      names,
      names.map((n) => joinPath(p.path, n)),
      samePath(p.path, this.shellLocation),
    )
  }

  /** Run in the user's session as a typed command (echoed, in history). */
  run(script: string, opts: { terminal?: boolean; kind?: 'typed' | 'silent' } = {}): Promise<boolean> {
    if (!this.state.ready) return Promise.resolve(false)
    if (opts.terminal) {
      this.returnFocusOnPrompt = true
      this.setFocus('terminal')
    }
    return window.pc
      .request('run', { script, kind: opts.kind ?? 'typed' })
      .then((r) => (r?.denied && !ps.isAdminCmd(script) ? this.offerAdmin(script) : r?.success !== false))
      .catch((e: Error) => {
        this.flash(e.message)
        return false
      })
  }

  /** The command failed with "access denied": offer to run it again in the elevated helper (like TC). */
  private offerAdmin(script: string): Promise<boolean> {
    return new Promise((resolve) => {
      this.openDialog({
        kind: 'confirm',
        title: 'Access denied',
        message: this.state.admin
          ? 'This needs administrator rights. Run it again as administrator? (The administrator helper is running: no UAC prompt.)'
          : 'This needs administrator rights. Run it again as administrator? Windows asks once (UAC); the helper then stays for this session.',
        detail: script,
        confirmLabel: 'Retry as administrator',
        onConfirm: () => resolve(this.run(ps.adminCmd(script))),
        onCancel: () => resolve(false),
      })
    })
  }

  /** Palette "Check for updates": the result flashes in the top bar. */
  private async checkUpdate(): Promise<void> {
    const update = await window.pc.checkUpdate()
    this.set({ update })
    if (update.status === 'ready') this.installUpdate()
    else this.flash(updateText(update))
  }

  /** A downloaded update: confirm, since the restart ends the pwsh session and whatever runs in it. */
  installUpdate(): void {
    const u = this.state.update
    if (u.status !== 'ready') return this.flash(updateText(u))
    this.openDialog({
      kind: 'confirm',
      title: 'Restart to update',
      message: `pwshCommander ${u.version} is ready. Restart now to install it? The PowerShell sessions end, with anything still running in them, and a new one starts in the new version.`,
      confirmLabel: 'Restart',
      onConfirm: () => void window.pc.installUpdate(),
    })
  }

  /** Run a file operation on the selection; like TC, clear the selection when it succeeds. */
  private runOnSelection(side: Side, script: string): void {
    void this.run(script).then((ok) => {
      if (ok && this.state[side].selected.size > 0) this.setPanel(side, { selected: new Set() })
    })
  }

  pasteToCommandLine(): void {
    void navigator.clipboard.readText().then((t) => t && this.typeToTerminal(t.replace(/\r?\n$/, '')))
  }

  /** Text typed while a panel has focus goes to the command line (like TC). */
  typeToTerminal(text: string): void {
    this.returnFocusOnPrompt = true
    this.setFocus('terminal')
    window.pc.ptyWrite(this.state.activeSession, text)
  }

  /** The app put text on the command line (Ctrl+Enter…) that is not run yet: typed characters go there too. */
  get commandLinePending(): boolean {
    return this.cmdDirty
  }

  private putOnCommandLine(text: string): void {
    this.cmdDirty = true
    window.pc.ptyWrite(this.state.activeSession, text + ' ')
  }

  // ------------------------------------------------------------------ sessions (terminal tabs)

  /** A new pwsh session in the active panel's folder; it becomes the active one. */
  async newSession(): Promise<void> {
    if (!this.started) return
    const p = this.panel()
    const cwd = p.provider === 'FileSystem' ? p.path : p.archive ? p.archive.replace(/[\\/][^\\/]*$/, '') : ''
    try {
      const id = await window.pc.newSession(this.termSize.cols, this.termSize.rows, cwd)
      this.shells.set(id, '')
      this.set({ sessions: [...this.state.sessions, newSessionInfo(++this.sessionKey, id, p.path)] })
      this.switchSession(id)
    } catch (e) {
      this.flash((e as Error).message)
    }
  }

  /** Shows session id in the terminal; the active panel goes to its location, the other stays. */
  switchSession(id: number, focusTerminal = true): void {
    const s = this.session(id)
    if (!s) return
    if (id !== this.state.activeSession) {
      window.pc.activateSession(id)
      this.cmdDirty = false
      this.returnFocusOnPrompt = false
      this.set({ activeSession: id, ...mirrored(s) })
      const loc = this.shells.get(id) || s.location
      if (loc && !samePath(this.panel().path, loc)) void this.load(this.state.active, loc, { cd: false })
      // $sel, $cur… live in each session: the new one gets the current selection.
      this.scheduleSelection()
    }
    if (focusTerminal) this.setFocus('terminal')
  }

  /** The next (1) or previous (-1) session, wrapping around. */
  cycleSession(step: 1 | -1): void {
    const list = this.state.sessions
    if (list.length < 2) return
    const i = list.findIndex((s) => s.id === this.state.activeSession)
    this.switchSession(list[(i + step + list.length) % list.length].id)
  }

  /** Ends a session (asks first while a command runs in it). The last one cannot be closed. */
  closeSession(id: number = this.state.activeSession): void {
    const s = this.session(id)
    if (!s) return
    if (this.state.sessions.length < 2) return this.flash('The last PowerShell session cannot be closed')
    const close = (): void => {
      void window.pc.closeSession(id)
      this.removeSession(id)
    }
    if (!s.busy) return close()
    this.openDialog({
      kind: 'confirm',
      title: 'Close session',
      message: 'A command is still running in this PowerShell session. Close it anyway? The command is stopped.',
      detail: s.location,
      confirmLabel: 'Close session',
      danger: true,
      onConfirm: close,
    })
  }

  /** Drops a session that is gone (closed or exited); a neighbour takes over if it was active. */
  private removeSession(id: number): void {
    const list = this.state.sessions
    const i = list.findIndex((s) => s.id === id)
    if (i < 0) return
    if (id === this.state.activeSession && list.length > 1) this.switchSession(list[i + 1 < list.length ? i + 1 : i - 1].id, false)
    this.set({ sessions: this.state.sessions.filter((s) => s.id !== id) })
    this.shells.delete(id)
    this.terminals.delete(id)
    this.termBuffers.delete(id)
  }

  // ------------------------------------------------------------------ cursor & selection

  /** A panel's cursor and selection for lib/cursor: selection by name, ".." not selectable. */
  private panelModel(side: Side): CursorModel<string> {
    const p = this.state[side]
    return {
      count: p.entries.length,
      cursor: p.cursor,
      selected: p.selected,
      key: (i) => {
        const e = p.entries[i]
        return e && e !== UP ? e.n : undefined
      },
    }
  }

  moveCursor(to: number, side: Side = this.state.active): void {
    const p = this.state[side]
    const cursor = cursorModel.clampCursor(to, p.entries.length)
    if (cursor !== p.cursor) this.setPanel(side, { cursor })
  }

  /** Where a cursor key takes the active panel's cursor (not clamped). */
  private moveTarget(move: CursorMove): number {
    const p = this.panel()
    return cursorModel.moveTarget(move, p.cursor, p.entries.length, this.pageSize[this.state.active])
  }

  /** cursorUp…end in the active panel. */
  private moveBy(move: CursorMove): void {
    this.moveCursor(this.moveTarget(move))
  }

  /** Ctrl+click toggles the item; Shift+click selects from the cursor item to the clicked one. */
  clickRow(side: Side, index: number, toggle: boolean, range = false): void {
    if (side !== this.state.active) this.activate(side)
    if (range) this.selectRange(side, this.state[side].cursor, index)
    this.moveCursor(index, side)
    if (toggle && !range) this.toggle(side, index)
    this.setFocus('panel')
  }

  /** Shift+Home/End/PgUp/PgDn: selects from the cursor item to `index` and moves the cursor there. */
  private selectTo(index: number): void {
    const side = this.state.active
    const r = cursorModel.selectTo(this.panelModel(side), index)
    if (!r) return
    this.setPanel(side, { selected: r.selected })
    this.moveCursor(r.cursor)
  }

  /** Adds the items from `from` to `to` (both included, ".." skipped) to the panel's selection. */
  private selectRange(side: Side, from: number, to: number): void {
    this.setPanel(side, { selected: cursorModel.selectRange(this.panelModel(side), from, to) })
  }

  private toggle(side: Side, index: number): void {
    const selected = cursorModel.toggleAt(this.panelModel(side), index)
    if (selected) this.setPanel(side, { selected })
  }

  // ------------------------------------------------------------------ quick filter (Ctrl+S) & quick search (Alt+<character>)

  /**
   * Open the box under the active panel. The filter box starts with the current filter to edit it;
   * the search box starts with `text` (Alt+<character>) and jumps to its first match.
   */
  openQuick(mode: QuickMode, text = ''): void {
    const p = this.panel()
    this.setPanel(this.state.active, { quick: { mode, text: mode === 'filter' ? p.filter : text } })
    if (mode === 'search' && text) this.searchStep(0)
  }

  setQuickText(text: string): void {
    const side = this.state.active
    const p = this.panel()
    if (!p.quick) return
    this.setPanel(side, { quick: { ...p.quick, text } })
    if (p.quick.mode === 'filter') this.applyFilter(side, text)
    else this.searchStep(0)
  }

  /** Quick search: jump to the next (1) or previous (-1) match; 0 = from the cursor itself, while typing. */
  searchStep(step: 0 | 1 | -1): void {
    const p = this.panel()
    const re = quickPattern(p.quick?.text ?? '', 'search')
    if (!re || p.entries.length === 0) return
    const i = findMatch(p.entries, re, p.cursor + step, step === -1 ? -1 : 1)
    if (i >= 0) this.moveCursor(i)
  }

  /** Close the box; the filter stays unless `clear`. */
  closeQuick(clear = false): void {
    const side = this.state.active
    if (clear && this.panel().quick?.mode === 'filter') this.applyFilter(side, '')
    if (this.panel().quick) this.setPanel(side, { quick: null })
  }

  /** Re-filter keeping the cursor on its item; selected items that get hidden are deselected. */
  private applyFilter(side: Side, filter: string): void {
    const p = this.state[side]
    if (filter === p.filter) return
    const name = p.entries[p.cursor]?.n
    const entries = this.arrange(p.raw, p.sort, p.parent, filter)
    const visible = new Set(entries.map((x) => x.n))
    const selected = new Set([...p.selected].filter((n) => visible.has(n)))
    let cursor = entries.findIndex((x) => x.n === name)
    // Cursor item filtered out: go to the first match rather than "..".
    if (cursor < 0) cursor = entries[0] === UP && entries.length > 1 ? 1 : 0
    this.setPanel(side, { filter, entries, cursor, selected })
  }

  /** Space on a folder: calculate its total size in the background and show it in the Size column. */
  private calcDirSize(side: Side, index: number): void {
    const p = this.state[side]
    const e = p.entries[index]
    if (!e || e === UP || !e.d || (p.provider !== 'FileSystem' && p.provider !== 'Archive') || p.dirSizes.get(e.n) === null) return
    const dir = p.path
    const put = (size: number | null | undefined): void => {
      const cur = this.state[side]
      if (!samePath(cur.path, dir)) return // navigated away meanwhile
      const dirSizes = new Map(cur.dirSizes)
      if (size === undefined) dirSizes.delete(e.n)
      else dirSizes.set(e.n, size)
      this.setPanel(side, { dirSizes })
    }
    put(null)
    window.pc
      .request('dirSize', { path: joinPath(dir, e.n) })
      .then((r) => put(r.size))
      .catch((err: Error) => {
        put(undefined)
        this.flash(err.message)
      })
  }

  private selectWhere(pred: (e: Entry) => boolean, on: boolean): void {
    const p = this.panel()
    const selected = new Set(p.selected)
    for (const e of p.entries) {
      if (e === UP || !pred(e)) continue
      if (on) selected.add(e.n)
      else selected.delete(e.n)
    }
    this.setPanel(this.state.active, { selected })
  }

  activate(side: Side): void {
    if (this.state.active === side) return
    this.closeQuick()
    this.set({ active: side })
    this.scheduleSelection()
    this.syncShell()
  }

  // ------------------------------------------------------------------ actions

  /** A UI action id, a keys.ps1 command name, or "ps:<n>" (a Set-PcKey scriptblock). */
  dispatch(action: string): void {
    if (action.startsWith('ps:')) {
      const b = this.keyScripts[Number(action.slice(3))]
      if (b) this.runBinding(b)
      return
    }
    const fn = (this.actions as Record<string, (() => void) | undefined>)[action]
    if (fn) return fn()
    const c = this.state.keysDef?.commands.find((x) => x.name === action)
    if (c) this.runBinding(c)
    else this.flash(`Unknown action: ${action}`)
  }

  /** PowerShell from keys.ps1: typed in the terminal (history), or silent. */
  runBinding(b: { script?: string; action?: string; silent?: boolean; terminal?: boolean }): void {
    if (b.action) return this.dispatch(b.action)
    if (b.script) void this.run(b.script, { terminal: b.terminal, kind: b.silent ? 'silent' : 'typed' })
  }

  // ------------------------------------------------------------------ item context menu

  /**
   * What an item menu acts on ([] = the panel's folder, for ".."; null = nothing).
   * - Mouse (index = the clicked row): an unselected item becomes the only target (selection cleared,
   *   cursor moved), so $sel means what was clicked; a selected one targets the selection.
   * - Keyboard (index undefined): the selection if there is one, else the item at the cursor, as F5/F8 do.
   */
  private menuTargets(side: Side, index?: number): Entry[] | null {
    this.activate(side)
    const p = this.state[side]
    if (index === undefined) {
      if (p.selected.size > 0) return p.entries.filter((x) => p.selected.has(x.n))
      const e = p.entries[p.cursor]
      return !e ? null : e === UP ? [] : [e]
    }
    const e = p.entries[index]
    if (!e) return null
    if (e === UP) return []
    if (!p.selected.has(e.n)) this.setPanel(side, { selected: new Set(), cursor: index })
    else if (p.cursor !== index) this.setPanel(side, { cursor: index })
    const cur = this.state[side]
    return cur.selected.size > 0 ? cur.entries.filter((x) => cur.selected.has(x.n)) : [e]
  }

  /** The keys.ps1 item menu at (x, y); index = the right-clicked row, undefined from the keyboard. */
  openContextMenu(side: Side, index: number | undefined, x: number, y: number): void {
    const targets = this.menuTargets(side, index)
    if (!targets || targets.length === 0) return
    const hints = keyHints(this.keymap)
    const items = menuFor(this.state.keysDef?.menu ?? [], targets).map((m) =>
      m.separator
        ? { label: '', separator: true }
        : { label: m.title ?? '', hint: m.action ? hints.get(m.action) : undefined, run: () => this.runBinding(m) },
    )
    if (items.length === 0) return this.flash('No menu entries for this item (keys.ps1: Add-PcMenuItem)')
    this.set({ contextMenu: { x, y, items } })
  }

  /**
   * The Windows (Explorer) context menu, with the same targets as openContextMenu (index undefined =
   * from the keyboard); on ".." it is the panel's folder. extended = Shift's extra verbs. Rename is
   * done in place by the app. With verb ("properties") no menu is shown and that verb runs on the targets.
   */
  async openShellMenu(side: Side, index: number | undefined, x: number, y: number, extended = false, verb?: string): Promise<void> {
    this.closeContextMenu()
    if (this.state[side].provider !== 'FileSystem') {
      this.activate(side)
      return this.flash('The Windows menu is only available for files and folders')
    }
    const targets = this.menuTargets(side, index)
    if (!targets) return
    const dir = this.state[side].path
    const paths = targets.length === 0 ? [dir] : targets.map((t) => joinPath(dir, t.n))
    const r = await this.shellMenuFor(paths, x, y, extended, verb)
    if (r?.verb === 'rename' && !r.invoked) this.actions.rename()
  }

  /** The Windows menu (or one verb) for file-system paths; the panels reread when a verb ran. */
  private async shellMenuFor(
    paths: string[],
    x: number,
    y: number,
    extended = false,
    verb?: string,
  ): Promise<{ verb?: string | null; invoked?: boolean } | null> {
    try {
      const r = await window.pc.shellMenu(paths, x, y, extended, verb)
      if (r.invoked && r.verb?.toLowerCase() !== 'properties') this.actions.reread()
      return r
    } catch (err) {
      this.flash(`Windows menu: ${err instanceof Error ? err.message.replace(/^.*?Error: /, '') : String(err)}`)
      return null
    }
  }

  closeContextMenu(): void {
    if (this.state.contextMenu) this.set({ contextMenu: null })
  }

  // ------------------------------------------------------------------ list popup (Show-PcList)

  /** Rows per page of the list popup (set by the component). */
  listPage = 10

  setList(patch: Partial<ListPopup>): void {
    const l = this.state.list
    if (!l) return
    this.set({ list: { ...l, ...patch } })
    if (patch.cursor !== undefined || patch.selected !== undefined || patch.items !== undefined) this.scheduleSelection()
  }

  closeList(): void {
    if (!this.state.list) return
    this.set({ list: null })
    this.scheduleSelection()
  }

  /** The popup's cursor and selection for lib/cursor: selection by index. */
  private listModel(l: ListPopup): CursorModel<number> {
    return { count: l.items.length, cursor: l.cursor, selected: l.selected, key: (i) => (l.items[i] ? i : undefined) }
  }

  private listMove(to: number): void {
    const l = this.state.list
    if (l) this.setList({ cursor: cursorModel.clampCursor(to, l.items.length) })
  }

  private listToggle(index: number): void {
    const l = this.state.list
    const selected = l && cursorModel.toggleAt(this.listModel(l), index)
    if (selected) this.setList({ selected })
  }

  /** Ctrl+click toggles the item; Shift+click selects from the cursor item to the clicked one. */
  listClick(index: number, toggle: boolean, range = false): void {
    const l = this.state.list
    if (range && l && l.items.length > 0) this.setList({ selected: cursorModel.selectRange(this.listModel(l), l.cursor, index) })
    this.listMove(index)
    if (toggle && !range) this.listToggle(index)
  }

  /** Shift+Home/End/PgUp/PgDn in the popup: selects from the cursor item to `index` and moves there. */
  private listSelectTo(index: number): void {
    const l = this.state.list
    const r = l && cursorModel.selectTo(this.listModel(l), index)
    if (r) this.setList({ selected: r.selected, cursor: r.cursor })
  }

  /** The selected items, or the item at the cursor. */
  private listTargets(): ListItem[] {
    const l = this.state.list
    if (!l) return []
    if (l.selected.size > 0) return [...l.selected].sort((a, b) => a - b).flatMap((i) => (l.items[i] ? [l.items[i]] : []))
    const c = l.items[l.cursor]
    return c ? [c] : []
  }

  /** What the commands treat an item as: a zip entry, a file-system item, or the list's provider. */
  private listProvider(items: ListItem[]): string {
    const l = this.state.list
    const kinds = new Set(items.map((it) => itemProvider(it.p, l?.provider ?? '')))
    if (kinds.size === 1) return [...kinds][0]
    return kinds.has('Archive') && kinds.has('FileSystem') && kinds.size === 2 ? 'Archive' : ''
  }

  /** Items the commands can act on; flashes when none has a path (processes, numbers…). */
  private listPathTargets(): ListItem[] {
    const t = this.listTargets().filter((it) => it.p)
    if (t.length === 0) this.flash('These items have no path to act on')
    return t
  }

  /** Ctrl+Enter: the active panel goes to the item's folder with the cursor on it, and the popup closes. */
  listGoTo(): void {
    const it = this.state.list?.items[this.state.list.cursor]
    if (!it?.p) return
    const [dir, leaf] = splitPath(it.p)
    if (!dir) return
    this.closeList()
    this.setFocus('panel')
    void this.load(this.state.active, dir, { focusName: leaf })
  }

  /** Runs a command on list items; a successful move or delete takes them out of the list. */
  private listRun(script: string, items: ListItem[], drop: boolean): void {
    void this.run(script).then((ok) => {
      const l = this.state.list
      if (!ok || !l) return
      if (!drop) return this.setList({ selected: new Set() })
      const gone = new Set(items)
      const rest = l.items.filter((it) => !gone.has(it))
      this.setList({ items: rest, selected: new Set(), cursor: Math.min(l.cursor, Math.max(0, rest.length - 1)) })
    })
  }

  /** A UI action id (from the keymap) on the list popup; false when it means nothing there. */
  listAction(action: string): boolean {
    const l = this.state.list
    if (!l) return false
    const cur = l.items[l.cursor]
    const target = (move: CursorMove): number => cursorModel.moveTarget(move, l.cursor, l.items.length, this.listPage)
    switch (action) {
      case 'cursorUp':
      case 'cursorDown':
      case 'pageUp':
      case 'pageDown':
      case 'home':
      case 'end':
        this.listMove(target(action))
        return true
      case 'toggleSelect':
      case 'toggleSelectSize':
      case 'selectDown':
        this.listToggle(l.cursor)
        this.listMove(l.cursor + 1)
        return true
      case 'selectUp':
        this.listToggle(l.cursor)
        this.listMove(l.cursor - 1)
        return true
      case 'selectPageUp':
        this.listSelectTo(target('pageUp'))
        return true
      case 'selectPageDown':
        this.listSelectTo(target('pageDown'))
        return true
      case 'selectHome':
        this.listSelectTo(target('home'))
        return true
      case 'selectEnd':
        this.listSelectTo(target('end'))
        return true
      case 'selectAll':
        this.setList({ selected: cursorModel.allKeys(this.listModel(l)) })
        return true
      case 'deselectAll':
        this.setList({ selected: new Set() })
        return true
      case 'invertSelection':
        this.setList({ selected: cursorModel.invertSelection(this.listModel(l)) })
        return true
      case 'open':
        this.listOpen()
        return true
      case 'view': {
        if (!cur?.p || cur.d) return true
        this.viewPath(cur.p, itemProvider(cur.p, l.provider), cur.s)
        return true
      }
      case 'edit': {
        if (!cur?.p || cur.d) return true
        if (itemProvider(cur.p, l.provider) !== 'FileSystem') {
          this.flash('Only files on disk can be edited')
          return true
        }
        const c = this.state.config
        this.run(ps.editCmd(c.editor, cur.p), { terminal: c.editorInTerminal })
        return true
      }
      case 'copy':
      case 'move': {
        const items = this.listPathTargets()
        if (items.length === 0) return true
        const names = items.map((it) => splitPath(it.p)[1])
        const paths = items.map((it) => it.p)
        const dest = this.panel()
        this.transferDialog(action, names, ps.pathsArg(names, paths, false), this.listProvider(items), dest.path, dest.provider, (script) =>
          this.listRun(script, items, action === 'move'),
        )
        return true
      }
      case 'delete':
      case 'deletePermanent': {
        const items = this.listPathTargets()
        if (items.length === 0) return true
        const names = items.map((it) => splitPath(it.p)[1])
        this.removeDialog(this.permanentDelete(action === 'deletePermanent'), names, ps.pathsArg(names, items.map((it) => it.p), false), this.listProvider(items), (script) =>
          this.listRun(script, items, true),
        )
        return true
      }
      case 'contextMenu':
      case 'shellMenu':
      case 'properties': {
        const row = document.querySelector('.list-popup .row.is-cursor')?.getBoundingClientRect()
        void this.listShellMenu(row ? row.left + 24 : 100, row ? row.bottom : 100, false, action === 'properties' ? 'properties' : undefined)
        return true
      }
      default:
        return false
    }
  }

  /** The Windows menu for the list's targets (files and folders only). */
  async listShellMenu(x: number, y: number, extended = false, verb?: string): Promise<void> {
    const items = this.listPathTargets()
    if (items.length === 0) return
    if (this.listProvider(items) !== 'FileSystem') {
      this.flash('The Windows menu is only available for files and folders')
      return
    }
    await this.shellMenuFor(items.map((it) => it.p), x, y, extended, verb)
  }

  /** Enter: a folder (or zip file) opens in the active panel; a file opens like Enter in a panel. */
  private listOpen(): void {
    const l = this.state.list
    const it = l?.items[l.cursor]
    if (!l || !it) return
    if (!it.p) return this.flash('This item has no path')
    const provider = itemProvider(it.p, l.provider)
    if (it.d || (provider === 'FileSystem' && /\.zip$/i.test(it.p))) {
      this.closeList()
      this.setFocus('panel')
      void this.load(this.state.active, it.p)
      return
    }
    if (provider === 'Archive') return void this.run(ps.archiveOpenCmd(it.p))
    if (provider !== 'FileSystem') return this.listGoTo()
    const [dir, leaf] = splitPath(it.p)
    const { script, terminal } = ps.openCmd(leaf, dir)
    void this.run(script, { terminal })
  }

  private readonly actions = {
    cursorUp: () => this.moveBy('cursorUp'),
    cursorDown: () => this.moveBy('cursorDown'),
    pageUp: () => this.moveBy('pageUp'),
    pageDown: () => this.moveBy('pageDown'),
    home: () => this.moveBy('home'),
    end: () => this.moveBy('end'),
    switchPanel: () => this.activate(other(this.state.active)),

    toggleSelect: () => {
      this.toggle(this.state.active, this.panel().cursor)
      this.moveCursor(this.panel().cursor + 1)
    },
    /** Space (TC): like Ins, and a folder under the cursor also gets its size calculated. */
    toggleSelectSize: () => {
      const side = this.state.active
      const cursor = this.panel().cursor
      this.toggle(side, cursor)
      this.calcDirSize(side, cursor)
      this.moveCursor(cursor + 1)
    },
    selectDown: () => {
      this.toggle(this.state.active, this.panel().cursor)
      this.moveCursor(this.panel().cursor + 1)
    },
    selectUp: () => {
      this.toggle(this.state.active, this.panel().cursor)
      this.moveCursor(this.panel().cursor - 1)
    },
    selectPageUp: () => this.selectTo(this.moveTarget('pageUp')),
    selectPageDown: () => this.selectTo(this.moveTarget('pageDown')),
    selectHome: () => this.selectTo(this.moveTarget('home')),
    selectEnd: () => this.selectTo(this.moveTarget('end')),
    selectAll: () => this.selectWhere(() => true, true),
    deselectAll: () => this.setPanel(this.state.active, { selected: new Set() }),
    invertSelection: () => this.setPanel(this.state.active, { selected: cursorModel.invertSelection(this.panelModel(this.state.active)) }),
    selectMask: () => this.maskDialog(true),
    deselectMask: () => this.maskDialog(false),

    open: () => {
      if (this.cmdDirty) {
        this.cmdDirty = false
        window.pc.ptyWrite(this.state.activeSession, '\r')
        return
      }
      const p = this.panel()
      const e = this.cursorEntry()
      if (!e) return
      if (e === UP) return this.actions.parent()
      // Folders, and zip archives, which open like folders.
      if (e.d || (p.provider === 'FileSystem' && /\.zip$/i.test(e.n))) return void this.load(this.state.active, joinPath(p.path, e.n))
      if (p.provider === 'Archive') return void this.run(ps.archiveOpenCmd(joinPath(p.path, e.n)))
      if (p.provider !== 'FileSystem') return this.actions.view()
      const { script, terminal } = ps.openCmd(e.n, samePath(p.path, this.shellLocation) ? null : p.path)
      this.run(script, { terminal })
    },
    openWith: () => {
      const e = this.cursorEntry()
      if (!e || e === UP || e.d) return
      const path = joinPath(this.panel().path, e.n)
      this.run(this.panel().provider === 'Archive' ? ps.archiveOpenCmd(path) : `Invoke-Item -LiteralPath ${ps.q(path)}`)
    },
    parent: () => {
      const p = this.panel()
      if (!p.parent) return
      const leaf = p.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
      void this.load(this.state.active, p.parent, { focusName: leaf })
    },
    root: () => {
      const p = this.panel()
      const m = /^(.*?:\\|\\\\[^\\]+\\[^\\]+\\?)/.exec(p.path)
      if (m) void this.load(this.state.active, m[1])
    },
    reread: () => {
      void this.reload('left')
      void this.reload('right')
    },

    view: () => this.viewItem(),
    edit: () => {
      const e = this.cursorEntry()
      if (!e || e === UP || e.d) return
      if (this.panel().provider === 'Archive') return this.flash('Files inside an archive cannot be edited: copy them out first (F5)')
      const c = this.state.config
      this.run(ps.editCmd(c.editor, joinPath(this.panel().path, e.n)), { terminal: c.editorInTerminal })
    },

    copy: () => this.transfer('copy'),
    move: () => this.transfer('move'),
    pack: () => this.pack(),
    unpack: () => this.unpack(),
    delete: () => this.remove(this.permanentDelete(false)),
    deletePermanent: () => this.remove(this.permanentDelete(true)),
    mkdir: () => {
      const side = this.state.active
      this.openDialog({
        kind: 'input',
        title: 'New folder',
        label: 'Folder name',
        value: '',
        onSubmit: (name) => {
          if (!name.trim()) return
          const p = this.state[side]
          this.pendingFocus[side] = name.trim().split(/[\\/]/)[0]
          if (p.provider === 'Archive') return void this.run(ps.archiveMkdirCmd(joinPath(p.path, name.trim())))
          const target = samePath(p.path, this.shellLocation) ? name.trim() : joinPath(p.path, name.trim())
          this.run(ps.mkdirCmd(target))
        },
      })
    },
    rename: () => {
      const e = this.cursorEntry()
      if (!e || e === UP) return
      this.setPanel(this.state.active, { renaming: true })
    },
    find: () => this.find(),

    drivesLeft: () => this.drives('left'),
    drivesRight: () => this.drives('right'),
    openInOther: () => {
      const p = this.panel()
      const e = this.cursorEntry()
      const path = e && e.d ? (e === UP ? p.parent ?? p.path : joinPath(p.path, e.n)) : p.path
      void this.load(other(this.state.active), path, { cd: false })
    },
    swapPanels: () => {
      const { left, right } = this.state
      this.set({ left: right, right: left })
      this.scheduleSelection()
      this.syncShell()
    },

    nameToCmd: () => {
      const e = this.cursorEntry()
      if (e && e !== UP) this.putOnCommandLine(ps.cmdLineToken(e.n))
    },
    pathToCmd: () => {
      const e = this.cursorEntry()
      if (e && e !== UP) this.putOnCommandLine(ps.cmdLineToken(joinPath(this.panel().path, e.n)))
    },
    dirToCmd: () => this.putOnCommandLine(ps.cmdLineToken(this.panel().path)),
    paste: () => this.pasteToCommandLine(),

    sortName: () => this.sortBy('name'),
    sortExt: () => this.sortBy('ext'),
    sortTime: () => this.sortBy('time'),
    sortSize: () => this.sortBy('size'),
    // The choice is saved, like the Settings checkbox.
    toggleHidden: () => void this.saveConfig({ showHidden: !this.state.showHidden }),
    toggleView: () => this.toggleView(),

    hotlist: () => {
      const side = this.state.active
      const items: MenuItem[] = this.state.config.hotlist.map((path) => ({ label: path, run: () => void this.load(side, path) }))
      items.push({ label: 'Edit hotlist in config.json…', run: () => void window.pc.openConfig() })
      this.openDialog({ kind: 'menu', title: 'Directory hotlist', items, filter: items.length > 8 })
    },
    toggleTerminal: () => this.setFocus(this.state.focus === 'terminal' ? 'panel' : 'terminal'),
    openConfig: () => void window.pc.openConfig(),
    settings: () => this.openDialog({ kind: 'settings', title: 'Settings' }),
    about: () => this.openDialog({ kind: 'about', title: 'About pwshCommander' }),
    jobs: () => this.toggleJobs(),
    quickFilter: () => this.openQuick('filter'),
    quickSearch: () => this.openQuick('search'),
    clearFilter: () => this.applyFilter(this.state.active, ''),
    clearJobs: () => this.clearJobs(),
    contextMenu: () => {
      const side = this.state.active
      const row = document.querySelector(`.panel[data-side="${side}"] .row.is-cursor`)?.getBoundingClientRect()
      this.openContextMenu(side, undefined, row ? row.left + 24 : 100, row ? row.bottom : 100)
    },
    shellMenu: () => {
      const side = this.state.active
      const row = document.querySelector(`.panel[data-side="${side}"] .row.is-cursor`)?.getBoundingClientRect()
      void this.openShellMenu(side, undefined, row ? row.left + 24 : 100, row ? row.bottom : 100)
    },
    properties: () => void this.openShellMenu(this.state.active, undefined, 0, 0, false, 'properties'),
    editKeys: () => void window.pc.openKeys(),
    viewDefaultKeys: () => {
      const p = this.state.keysDef?.defaultPath
      if (p) this.viewPath(p, 'FileSystem', -1)
      else this.flash('The default keys.ps1 has not loaded yet')
    },
    reloadKeys: () => void this.run('. $__pcLoadKeys', { kind: 'silent' }),
    adminRun: () => this.typeToTerminal('Invoke-PcAdmin {  }\x1b[D\x1b[D'),
    stopAdmin: () => void this.run('Stop-PcAdmin'),
    checkUpdate: () => void this.checkUpdate(),
    installUpdate: () => this.installUpdate(),
    newSession: () => void this.newSession(),
    closeSession: () => this.closeSession(),
    nextSession: () => this.cycleSession(1),
    prevSession: () => this.cycleSession(-1),
    commandPalette: () => {
      const keyFor = keyHints(this.keymap)
      const scripted = [...this.keymap].filter(([, a]) => a.startsWith('ps:'))
      const items: MenuItem[] = [
        ...(this.state.keysDef?.commands ?? []).map((c) => ({
          label: c.title || c.name,
          hint: keyFor.get(c.name) ?? 'command',
          run: () => this.runBinding(c),
        })),
        ...scripted.map(([chord, a]) => ({
          label: this.keyScripts[Number(a.slice(3))]?.title || `PowerShell on ${chord}`,
          hint: chord,
          run: () => this.dispatch(a),
        })),
        ...Object.entries(ACTION_TITLES).map(([id, label]) => ({ label, hint: keyFor.get(id), run: () => this.dispatch(id) })),
      ]
      this.openDialog({ kind: 'menu', title: 'Commands', items, filter: true })
    },
  }

  commitRename(newName: string): void {
    const side = this.state.active
    const p = this.state[side]
    const e = p.entries[p.cursor]
    this.setPanel(side, { renaming: false })
    if (!e || e === UP || !newName || newName === e.n) return
    this.pendingFocus[side] = newName
    const path = joinPath(p.path, e.n)
    this.run(p.provider === 'Archive' ? ps.archiveRenameCmd(path, newName) : ps.renameCmd(path, newName))
  }

  cancelRename(): void {
    this.setPanel(this.state.active, { renaming: false })
  }

  /** A column header click or Ctrl+F3…F6: a new column sorts ascending, the same column again reverses it. */
  sortBy(key: SortKey, side: Side = this.state.active): void {
    const p = this.state[side]
    const sort = nextSort(p.sort, key)
    const name = p.entries[p.cursor]?.n
    const entries = this.arrange(p.raw, sort, p.parent, p.filter)
    this.setPanel(side, { sort, entries, cursor: Math.max(0, entries.findIndex((x) => x.n === name)) })
  }

  private maskDialog(select: boolean): void {
    this.openDialog({
      kind: 'input',
      title: select ? 'Expand Selection' : 'Shrink Selection',
      label: 'Mask (e.g. *.txt *.md)',
      value: '*.*',
      onSubmit: (mask) => {
        const re = maskToRegExp(mask === '*.*' ? '*' : mask)
        this.selectWhere((e) => re.test(e.n), select)
      },
    })
  }

  private transfer(kind: 'copy' | 'move'): void {
    const names = this.targets()
    if (names.length === 0) return
    const side = this.state.active
    const destPanel = this.panel(other(side))
    this.transferDialog(kind, names, this.pathsArg(names), this.panel().provider, destPanel.path, destPanel.provider, (script) =>
      this.runOnSelection(side, script),
    )
  }

  /**
   * F5/F6: asks for the destination, then hands the command to `run`. names label the dialog; arg is the
   * -LiteralPath argument (quoted paths or $selPaths).
   */
  private transferDialog(
    kind: 'copy' | 'move',
    names: string[],
    arg: string,
    srcProvider: string,
    dest: string,
    destProvider: string,
    run: (script: string) => void,
  ): void {
    const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
    const fs = srcProvider === 'FileSystem'
    // Into or out of a zip archive: the bridge's archive cmdlets, whose destination is always a folder.
    const archive = (to: string): boolean => srcProvider === 'Archive' || ps.isArchivePath(to)
    const viaArchive = srcProvider === 'Archive' || destProvider === 'Archive'
    this.openDialog({
      kind: 'input',
      title: kind === 'copy' ? `Copy ${what}` : `Move / rename ${what}`,
      label: 'To',
      value: names.length === 1 && kind === 'move' && !viaArchive ? joinPath(dest, names[0]) : dest,
      onSubmit: (to) => {
        to = to.trim()
        if (!to) return
        if (archive(to)) return run(ps.archiveCopyCmd(arg, to, kind === 'move'))
        run(kind === 'copy' ? ps.copyCmd(arg, to) : ps.moveCmd(arg, to))
      },
      onJob:
        fs && !viaArchive
          ? (to) => {
              to = to.trim()
              if (!to) return
              // Jobs know no archives: a typed archive destination runs in the foreground instead.
              if (archive(to)) return run(ps.archiveCopyCmd(arg, to, kind === 'move'))
              run(ps.jobCmd(kind === 'copy' ? 'Copy' : 'Move', arg, to))
            }
          : undefined,
    })
  }

  /**
   * F8/Del follow the setting (Recycle Bin by default); Shift+F8/Shift+Del (`deletePermanent`) always do
   * the opposite.
   */
  private permanentDelete(shift: boolean): boolean {
    return this.state.config.deleteToRecycleBin === shift
  }

  private remove(permanent: boolean): void {
    const names = this.targets()
    if (names.length === 0) return
    const side = this.state.active
    this.removeDialog(permanent, names, this.pathsArg(names), this.panel().provider, (script) => this.runOnSelection(side, script))
  }

  /** F8/Shift+F8: confirms, then hands the command to `run`. */
  private removeDialog(permanent: boolean, names: string[], arg: string, provider: string, run: (script: string) => void): void {
    const fs = provider === 'FileSystem'
    const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
    this.openDialog({
      kind: 'confirm',
      title: permanent || !fs ? 'Delete permanently' : 'Delete',
      message: permanent || !fs ? `Delete ${what} permanently? This cannot be undone.` : `Move ${what} to the Recycle Bin?`,
      confirmLabel: 'Delete',
      danger: permanent || !fs,
      onConfirm: () => run(provider === 'Archive' ? ps.archiveRemoveCmd(arg) : ps.deleteCmd(arg, permanent, fs)),
      onJob: fs ? () => run(ps.jobCmd(permanent ? 'Delete' : 'Recycle', arg)) : undefined,
    })
  }

  /** Alt+F5: pack the selection into a zip archive, proposed in the other panel's folder. */
  private pack(): void {
    const side = this.state.active
    const p = this.panel()
    const names = this.targets()
    if (names.length === 0) return
    if (p.provider !== 'FileSystem' && p.provider !== 'Archive') return this.flash('Only files and folders can be packed')
    const o = this.panel(other(side))
    // Never propose a zip inside a zip: then the archive goes next to the source.
    const dir = o.provider === 'FileSystem' ? o.path : p.archive ? p.archive.replace(/[\\/][^\\/]*$/, '') : p.path
    const items = p.entries.filter((e) => e !== UP && names.includes(e.n))
    const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
    const arg = this.pathsArg(names)
    this.openDialog({
      kind: 'input',
      title: `Pack ${what}`,
      label: 'Into zip archive (added to if it exists)',
      value: joinPath(/^[a-z]:$/i.test(dir) ? dir + '\\' : dir, ps.packName(items, p.path)),
      onSubmit: (to) => {
        to = to.trim()
        if (!to) return
        // The cursor goes to the new archive in the panel that shows its folder.
        for (const s of [other(side), side]) {
          if (samePath(this.state[s].path, to.replace(/[\\/][^\\/]*$/, ''))) {
            this.pendingFocus[s] = to.split(/[\\/]/).pop() ?? null
            break
          }
        }
        this.runOnSelection(side, ps.packCmd(arg, to))
      },
      onJob: (to) => {
        to = to.trim()
        if (to) this.runOnSelection(side, ps.jobCmd('Pack', arg, to))
      },
    })
  }

  /**
   * Alt+F6: unpack. Selected zip files are unpacked into the other panel's folder; inside an archive
   * the selected entries are copied out there.
   */
  private unpack(): void {
    const side = this.state.active
    const p = this.panel()
    const names = this.targets()
    if (names.length === 0) return
    const dest = this.panel(other(side)).path
    const arg = this.pathsArg(names)
    if (p.provider === 'Archive') {
      const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
      return this.openDialog({
        kind: 'input',
        title: `Unpack ${what}`,
        label: 'To folder',
        value: dest,
        onSubmit: (to) => to.trim() && this.runOnSelection(side, ps.archiveCopyCmd(arg, to.trim(), false)),
        onJob: (to) => to.trim() && this.runOnSelection(side, ps.jobCmd('Extract', arg, to.trim())),
      })
    }
    const zips = names.filter((n) => /\.zip$/i.test(n))
    if (p.provider !== 'FileSystem' || zips.length === 0) return this.flash('Select zip archives to unpack')
    if (zips.length < names.length) return this.flash('Only zip archives can be unpacked: deselect the other items')
    const what = zips.length === 1 ? `"${zips[0]}"` : `${zips.length} archives`
    this.openDialog({
      kind: 'input',
      title: `Unpack ${what}`,
      label: 'To folder',
      value: dest,
      onSubmit: (to) => to.trim() && this.runOnSelection(side, ps.unpackCmd(arg, to.trim())),
      onJob: (to) => to.trim() && this.runOnSelection(side, ps.jobCmd('Unpack', arg, to.trim())),
    })
  }

  private viewToken = 0

  /** F3: the cursor file as text, or as an image, video or audio player. */
  private viewItem(): void {
    const p = this.panel()
    const e = this.cursorEntry()
    if (!e || e === UP || e.d) return
    this.viewPath(joinPath(p.path, e.n), p.provider, e.s)
  }

  /** The viewer for a path: provider FileSystem, Archive (a zip entry's virtual path) or another provider's. */
  private viewPath(path: string, provider: string, size: number): void {
    const token = ++this.viewToken
    const stale = (): boolean => token !== this.viewToken || this.state.dialog?.kind !== 'viewer'
    const show = (patch: Partial<Extract<Dialog, { kind: 'viewer' }>>): void => {
      if (!stale()) this.openDialog({ kind: 'viewer', title: path, head: null, error: null, ...patch })
    }
    const media = provider === 'FileSystem' || provider === 'Archive' ? mediaType(path) : null
    if (media) {
      // Plain files load straight from disk; zip entries are extracted and HEIC/TIFF decoded by the bridge first.
      const direct = provider === 'FileSystem' && !media.decode
      this.openDialog({ kind: 'viewer', title: path, head: null, error: null, media: { kind: media.kind, url: direct ? mediaUrl(path) : null, size } })
      if (direct) return
      window.pc
        .request('media', { path, decode: media.decode })
        .then((r) => show({ media: { kind: media.kind, url: mediaUrl(r.path), size } }))
        .catch((err: Error) => show({ error: err.message }))
      return
    }
    this.openDialog({ kind: 'viewer', title: path, head: null, error: null })
    window.pc
      .request('read', { path, max: 4 * 1024 * 1024 })
      .then((head) => show({ head }))
      .catch((err: Error) => show({ error: err.message }))
  }

  /** PgUp/PgDn in the viewer: the previous/next file of the panel (folders are skipped). */
  viewStep(delta: 1 | -1): void {
    // Viewing from the list popup: its previous/next file.
    const l = this.state.list
    if (l) {
      for (let i = l.cursor + delta; i >= 0 && i < l.items.length; i += delta) {
        if (!l.items[i].d && l.items[i].p) {
          this.setList({ cursor: i })
          this.listAction('view')
          return
        }
      }
      return
    }
    const side = this.state.active
    const p = this.state[side]
    for (let i = p.cursor + delta; i >= 0 && i < p.entries.length; i += delta) {
      const e = p.entries[i]
      if (e !== UP && !e.d) {
        this.setPanel(side, { cursor: i })
        this.viewItem()
        return
      }
    }
  }

  /** Options of the last search in this session; the dialog opens with them (and the panel's folder). */
  private lastFind: FindOptions = {
    name: '',
    nameRegex: false,
    paths: '',
    depth: -1,
    archives: false,
    text: '',
    caseSensitive: false,
    wholeWord: false,
    textRegex: false,
    notContaining: false,
  }

  /**
   * Alt+F7: results are written to the terminal and kept in $found (Find-PcItem -OutVariable found), then
   * shown in the list popup (Show-PcList $found).
   */
  private find(): void {
    const side = this.state.active
    const p = this.state[side]
    if (p.provider !== 'FileSystem' && p.provider !== 'Archive') return this.flash('Find searches file-system folders and zip archives')
    this.openDialog({
      kind: 'find',
      title: 'Find files',
      folder: p.path,
      selected: p.selected.size,
      options: { ...this.lastFind, paths: p.path },
      onSubmit: (o, onlySelected) => {
        this.lastFind = o
        // "Search in" takes several folders separated by ';'.
        const typed = o.paths.split(';').map((s) => s.trim()).filter(Boolean)
        const paths = onlySelected && p.selected.size > 0 ? '$selPaths' : typed.map(ps.q).join(',') || ps.q(p.path)
        void this.run(ps.findAndShowCmd({ ...o, paths }))
      },
    })
  }

  private drives(side: Side): void {
    window.pc
      .request('drives', {})
      .then((drives: DriveInfo[]) => {
        const fsFirst = [...drives].sort((a, b) => Number(b.provider === 'FileSystem') - Number(a.provider === 'FileSystem'))
        const items: MenuItem[] = fsFirst.map((d) => ({
          label: d.provider === 'FileSystem' ? `${d.name}:  ${d.description ?? ''}`.trim() : `${d.name}:`,
          hint: d.provider === 'FileSystem' && d.free != null ? `${Math.round(d.free / 2 ** 30)} GB free` : d.provider,
          run: () => {
            this.activate(side)
            void this.load(side, d.path)
          },
        }))
        this.openDialog({ kind: 'menu', title: `Drive: ${side} panel`, items, filter: false })
      })
      .catch((e: Error) => this.flash(e.message))
  }
}

export const store = new Store()
