// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { HotlistFolder, PanelSnapshot, PcBinding, SelectionPair } from '@shared/protocol'
import { DEFAULT_CONFIG, LIMITS } from '@shared/config'
import { type LastPaths, THUMB_DEFAULT } from '@shared/ipc'
import { joinPath, samePath, selectedInOrder, UP } from '../lib/entries'
import { emptyAgentView, type Focus } from '../lib/agent'
import { defaultBaseKeymap, type Keymap, keymapFor } from '../lib/keys'
import { FileStyler } from '../lib/fileColors'
import { contextKey, type KeyContext, keyContextOf } from '../lib/scope'
import type { FolderItem } from '../lib/folderItem'
import type { FindOptions } from '../lib/ps'
import * as ps from '../lib/ps'
import type { ExplainRunState } from './explain'
import { type BusyAsk, type ColumnPlace, type Dialog, emptyPanel, newSessionInfo, other, type FormAsk, type OverwriteAsk, type Panel, type RunStart, type RunTarget, type Side, type State } from './types'

/**
 * The core every store module shares: the state and its listeners, set/setPanel, run, flash, dialogs,
 * focus, and pwsh's location and selection. Module functions take `this: Store` (store/index.ts).
 */
/** A session's terminal buffer as text lines (wrapped rows joined). */
export interface TerminalReader {
  lines(): string[]
  /** Marks the cursor's line; the function reads the lines from there on (null once the mark scrolled out). */
  mark(): () => string[] | null
}

/** What the user did with a card. */
export type CardDecision = { kind: 'run'; script: string; job: boolean } | { kind: 'decline'; reason: string } | { kind: 'cancel' }

export class StoreCore {
  state: State = {
    ready: false,
    psVersion: '',
    active: 'left',
    left: emptyPanel(),
    right: emptyPanel(),
    focus: 'panel',
    agent: emptyAgentView(),
    agentAllowChanges: false,
    agentDraft: null,
    busy: false,
    dialog: null,
    config: DEFAULT_CONFIG,
    terminalHeight: DEFAULT_CONFIG.terminalHeight,
    showHidden: DEFAULT_CONFIG.showHidden,
    message: null,
    jobs: [],
    jobsOpen: false,
    dropHover: null,
    progress: [],
    keysDef: null,
    plugins: [],
    psColors: null,
    licence: null,
    dateFormat: null,
    contextMenu: null,
    admin: false,
    update: { status: 'disabled' },
    list: null,
    goto: null,
    sessions: [newSessionInfo(1, 0)],
    activeSession: 0,
  }
  /** chord → UI action id, keys.ps1 command name, or "ps:<n>" (PowerShell from Set-PcKey). */
  /** All keys keys.ps1 and plugins defined, scoped ones included; `keymap` is the view for the current context. */
  baseKeymap: Keymap = defaultBaseKeymap()
  keyScripts: PcBinding[] = []
  /** Set-PcColor rules (keys.ps1, plugins) with Register-PcColor's script styles: an item's style (Panel, Gallery, list popup). */
  fileStyler = new FileStyler(null)
  private resolved: { km: Keymap; ctx: string; map: Map<string, string>; titles: Map<string, string>; inTerminal: Set<string> } | null = null

  /** Where keys, commands and menu entries resolve: the list popup, else the active panel. */
  get keyContext(): KeyContext {
    return keyContextOf(this.state)
  }

  private resolvedKeys(): { map: Map<string, string>; titles: Map<string, string>; inTerminal: Set<string> } {
    const ctx = this.keyContext
    const k = contextKey(ctx)
    if (!this.resolved || this.resolved.km !== this.baseKeymap || this.resolved.ctx !== k) {
      this.resolved = { km: this.baseKeymap, ctx: k, ...keymapFor(this.baseKeymap, ctx) }
    }
    return this.resolved
  }

  /** chord → action in the current context (scoped keys of the active panel or list popup on top). */
  get keymap(): Map<string, string> {
    return this.resolvedKeys().map
  }

  /** chord → Set-PcKey -Title in the current context (the F-key bar). */
  get keyTitles(): ReadonlyMap<string, string> {
    return this.resolvedKeys().titles
  }

  /** Chords bound with Set-PcKey -InTerminal in the current context: taken from the terminal too. */
  get terminalKeys(): ReadonlySet<string> {
    return this.resolvedKeys().inTerminal
  }
  /** Rows visible per panel; set by the panel component, used for PageUp/PageDown. */
  pageSize: Record<Side, number> = { left: 20, right: 20 }
  /** Items per row: 1 in the list views, the tiles per row in the gallery (set by the panel as it lays out). */
  gridCols: Record<Side, number> = { left: 1, right: 1 }
  listeners = new Set<() => void>()
  loadToken: Record<Side, number> = { left: 0, right: 0 }
  /** Fits all of a view's columns to their texts: set by the view, which measures them; null: it has none to fit. */
  columnFitter: Record<ColumnPlace, (() => void) | null> = { left: null, right: null, list: null }
  /** Ends a drag with the mouse that Esc cancels (a panel's column header); null: none is going on. */
  cancelDrag: (() => void) | null = null
  /** The newest item menu asked for (openContextMenu). */
  menuToken = 0
  /**
   * The panel's own folder while its item menu (right click on the path) is open or an entry of it runs: $sel, $selPaths
   * and $cur are that folder. chosen: an entry runs, so the closing menu leaves it (store/panels.ts openPathMenu).
   */
  folderTarget: (FolderItem & { side: Side; chosen: boolean }) | null = null
  /** An action of that menu is being started: panel() is the parent folder's, with the folder at the cursor. */
  folderActing = false
  /** The disk usage view (store/usage.ts): the newest walk start, a level request on its way, one more wanted. */
  usageToken: Record<Side, number> = { left: 0, right: 0 }
  usageBusy: Record<Side, boolean> = { left: false, right: false }
  usagePending: Record<Side, 'none' | 'level' | 'files'> = { left: 'none', right: 'none' }
  /** When each panel last started a listing (Date.now()): a focus reload right after another one is skipped. */
  listedAt: Record<Side, number> = { left: 0, right: 0 }
  focusTimer: ReturnType<typeof setTimeout> | null = null
  pendingFocus: Record<Side, string | null> = { left: null, right: null }
  /** Re-lists a panel showing a plugin drive with -Refresh (scheduleDriveRefresh). */
  driveTimers: Record<Side, ReturnType<typeof setTimeout> | null> = { left: null, right: null }
  /** The last folder either panel listed on each drive (`driveKey`), for the drive menu. */
  lastDirs = new Map<string, string>()
  /** Decoration errors already shown (name and message), so each flashes once per run. */
  decorErrorsSeen = new Set<string>()
  /** Names Select-PcItem selects once the panel has gone to their folder. */
  pendingSelect: Record<Side, string[] | null> = { left: null, right: null }
  /** The last drag started from a panel: a drop of the same paths is a panel-to-panel drag. */
  dragSource: { side: Side; paths: string[] } | null = null
  /** Puts dropped paths at the active terminal's cursor (set by Terminal.tsx; store/drops.ts). */
  terminalDrop: ((paths: string[]) => void) | null = null
  /** pwsh's location per session id, set optimistically by our own cd (unlike SessionInfo.location). */
  shells = new Map<number, string>()
  /** The active session's location as far as generated commands are concerned. */
  get shellLocation(): string {
    return this.shells.get(this.state.activeSession) ?? ''
  }
  set shellLocation(v: string) {
    this.shells.set(this.state.activeSession, v)
  }
  /** Terminal output by session id, for the xterm showing it; buffered until that terminal registers. */
  terminals = new Map<number, (data: string) => void>()
  termBuffers = new Map<number, string[]>()
  sessionKey = 1
  /** The terminal's size in cells, for new sessions. */
  termSize = { cols: 120, rows: 30 }
  /** The start folders have been opened (on the first session's hello). */
  started = false
  returnFocusOnPrompt = false
  /** Text was put on the command line from a panel (Ctrl+Enter...): Enter in the panel runs it. */
  cmdDirty = false
  selectionScheduled = false
  /** Where the agent pane comes back when Ctrl+Shift+A opens it again. */
  lastDock: 'right' | 'bottom' = 'right'
  /** The Settings tab shown last (Settings opens there again). */
  settingsTab: 'general' | 'agent' | 'plugins' = 'general'
  /** The user's home folder (from main, once the first session started). */
  home = ''
  /** Each session's terminal as text, for the agent's read_terminal and a card's output. */
  terminalReaders = new Map<number, TerminalReader>()
  /** Cards waiting for the user, by tool call id. */
  cardWaiters = new Map<string, (d: CardDecision) => void>()
  /** Counts each card's edit checks: Undo edit, Dismiss or a newer check makes an older one's result void. */
  cardChecks = new Map<string, number>()
  /** Counts agent conversations and messages: a tool result from an earlier one is dropped. */
  agentGen = 0
  /** The bridge's cmdlet syntax for the agent (agentCaps op), fetched once per run. */
  agentCmdlets: Promise<string> | null = null
  /** The capability list was sent to main (or is being sent). */
  agentCapsReady: Promise<void> | null = null
  /** A message waits for agentCapsReady and has not gone to main yet. */
  agentWaiting = false

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  get = (): State => this.state

  set(patch: Partial<State>): void {
    this.state = { ...this.state, ...patch }
    for (const fn of this.listeners) fn()
  }

  setPanel(side: Side, patch: Partial<Panel>): void {
    this.set({ [side]: { ...this.state[side], ...patch } } as Partial<State>)
    this.scheduleSelection()
    if (patch.path !== undefined || patch.sort !== undefined || patch.view !== undefined || patch.thumbSize !== undefined || patch.history !== undefined)
      this.rememberPaths()
  }

  /** The panels' folders from the last run; null once the start folders are open. */
  lastPaths: LastPaths | null = { left: '', right: '' }
  savedPaths = ''

  /** Saves the panels' folders and sort orders for the next start (only after the start folders are open). */
  rememberPaths(): void {
    if (this.lastPaths) return
    const { left, right } = this.state
    const paths: LastPaths = {
      left: left.path,
      right: right.path,
      leftSort: left.sort,
      rightSort: right.sort,
      // The usage view is not saved (#33): a restart would start a walk by itself.
      leftView: left.view === 'usage' ? 'normal' : left.view,
      rightView: right.view === 'usage' ? 'normal' : right.view,
      // Only a size someone chose: panels left at the default follow it when it changes.
      leftThumbSize: left.thumbSize === THUMB_DEFAULT ? undefined : left.thumbSize,
      rightThumbSize: right.thumbSize === THUMB_DEFAULT ? undefined : right.thumbSize,
      leftHistory: left.history,
      rightHistory: right.history,
    }
    const key = JSON.stringify(paths)
    if (key === this.savedPaths) return
    this.savedPaths = key
    window.pc.saveLastPaths(paths)
  }

  panel(side: Side = this.state.active): Panel {
    const f = this.folderTarget
    return this.folderActing && f?.side === side ? f.panel : this.state[side]
  }

  /**
   * Keep pwsh's location on the active panel's directory (silent, coalesced in the bridge). Inside an
   * archive, which pwsh cannot enter, that is the folder holding the archive.
   */
  syncShell(): void {
    const p = this.panel()
    let dir = p.archive ? p.archive.replace(/[\\/][^\\/]*$/, '') : p.path
    if (/^[a-z]:$/i.test(dir)) dir += '\\' // "C:" alone would mean the drive's current folder
    if (!dir || samePath(dir, this.shellLocation)) return
    this.shellLocation = dir
    window.pc.request('cd', { path: dir }).catch((e: Error) => this.flash(e.message))
  }

  scheduleSelection(): void {
    if (this.selectionScheduled) return
    this.selectionScheduled = true
    requestAnimationFrame(() => {
      this.selectionScheduled = false
      const sel = this.selectionNow()
      window.pc.setSelection(sel.active, sel.other)
    })
  }

  /** What the selection variables ($sel, $selPaths, $cur, $other, $target…) stand for now. */
  selectionNow(): SelectionPair {
    const snap = (s: Side): PanelSnapshot => {
      const p = this.state[s]
      const f = this.folderTarget
      if (f?.side === s) return { dir: p.path, provider: f.panel.provider, selected: [], cursor: f.path }
      const cur = p.entries[p.cursor]
      return {
        dir: p.path,
        provider: p.provider,
        selected: selectedInOrder(p.entries, p.selected).map((n) => joinPath(p.path, n)),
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
    return { active, other: snap(other(this.state.active)) }
  }

  flash(message: string): void {
    this.set({ message })
    window.setTimeout(() => {
      if (this.state.message !== message) return
      this.set({ message: null })
      this.onMessageGone()
    }, 5000)
  }

  setFocus(focus: Focus): void {
    if (this.state.focus !== focus) this.set({ focus })
  }

  setTerminalHeight(h: number): void {
    this.set({ terminalHeight: Math.min(0.85, Math.max(0.15, h)) })
  }

  /** The left panel's share of the width: a preview while the splitter is dragged, saved with commit. */
  setPanelSplit(share: number, commit = false): void {
    const [lo, hi] = LIMITS.panelSplit
    const panelSplit = Math.min(hi, Math.max(lo, share))
    this.set({ config: { ...this.state.config, panelSplit } })
    if (commit) void window.pc.saveConfig({ panelSplit }).catch(() => undefined)
  }

  /**
   * Overwrite questions waiting for an answer (any session, foreground commands and jobs), oldest first. The
   * first one shows as soon as no other dialog is open.
   */
  overwriteAsks: OverwriteAsk[] = []
  /** Actions held back by a running command (store/busy.ts), in the order they were started. */
  busyAsks: BusyAsk[] = []
  /** Another tab got a command that needs the keyboard: the terminal takes it once that command runs. */
  focusOnBusy = 0
  /** Sessions with a late action on its way or running: its folder, where the session was before, and whether it was answered. */
  lateDirs = new Map<number, { dir: string; back: string; done: boolean; left: boolean }>()
  /** Set while releaseIndex starts an action: a command that goes in front of the action's own. */
  runFirst = ''
  formQueue: FormAsk[] = []
  /** The update question waits until other dialogs close (store.askUpdate). */
  updateAsk = false
  /** The first-start usage question or the company-device hint waits until other dialogs close (store.initLicence). */
  licenceAsk: Dialog | null = null
  /** The first start: the introduction is still to be shown (store.startIntro). */
  introDue = false
  /** An edited, outdated copy of the plugin skill is still to be told about (store.tellSkill). */
  skillDue = false
  /** pwsh showed its first prompt; the licence question is decided (open, waiting or not needed): the introduction waits for both. */
  prompted = false
  licenceDecided = false
  /** A check the user started ("Check for updates"): asks even for a skipped or deferred version. */
  updateManual = false
  /** The version answered "Later" in this run: asked again at the next start. */
  updateDeferred = ''
  /** The hotlist's common folders from the last time it opened (shown at once, then refreshed). */
  hotlistFoldersCache: HotlistFolder[] | null = null
  /** The user chose "Download and install": install once it is downloaded. */
  updateAccepted = false

  openDialog(dialog: Dialog | null): void {
    // A closed dialog makes room for the next overwrite question: an operation is waiting for it.
    const next = this.overwriteAsks[0]
    if (dialog === null && next) dialog = { kind: 'overwrite', title: 'File exists', ask: next }
    // Then an action that found the terminal busy: the user is waiting for it.
    const held = this.busyAsks.find((a) => a.stage === 'ask')
    if (dialog === null && held) dialog = { kind: 'busy', title: 'Terminal busy', ask: held }
    // Then the next plugin form (Show-PcDialog returned at once; its dialog waits for its turn).
    const form = this.formQueue[0]
    if (dialog === null && form) dialog = { kind: 'form', title: form.e.title, form }
    // Then the first-start usage question (or the company-device hint), then a waiting update question.
    if (dialog === null && this.licenceAsk) {
      dialog = this.licenceAsk
      this.licenceAsk = null
    }
    if (dialog === null && this.updateAsk) {
      this.updateAsk = false
      dialog = { kind: 'update', title: 'pwshCommander update' }
    }
    // The viewer closes: the viewed file may have finished downloading since (a cloud file, #29).
    const was = this.state.dialog
    const viewed = was?.kind === 'viewer' && dialog?.kind !== 'viewer' && was.provider === 'FileSystem' ? was.title : null
    this.set({ dialog })
    if (viewed) this.onViewerClosed(viewed)
    if (dialog === null) this.onDialogClosed()
  }

  /** The F3 viewer dialog of a file on disk closed (`path`); the Store re-lists its folder (refreshViewedFolder). */
  protected onViewerClosed(_path: string): void {}

  /** The status message went away; the Store shows one that waited (tellSkill). */
  protected onMessageGone(): void {}

  /** No dialog is open any more; the Store shows the introduction (startIntro) and the message that waited (tellSkill). */
  protected onDialogClosed(): void {}

  /** Resolves with where an action runs once the terminal is free or the user decided; null when they cancelled (store/busy.ts). */
  protected untilFree(_script: string): Promise<RunTarget | null> {
    return Promise.resolve(null)
  }

  /** A late command was answered and no prompt follows: the next waiting one gets its turn (store/busy.ts). */
  protected lateRunEnded(_session: number): void {}

  /** What an action started now works on. */
  startNow(): RunStart {
    return { sel: this.selectionNow(), dir: this.shellLocation }
  }

  /**
   * Run in the user's session as a typed command (echoed, in history), with the selection of this moment. While a
   * command runs there, the user is asked what to do (store/busy.ts); resolves false when they cancel. queue: the
   * app's own housekeeping, which just waits its turn. start: what the action was started with, when that is not now.
   */
  run(script: string, opts: { terminal?: boolean; kind?: 'typed' | 'silent'; queue?: boolean; start?: RunStart } = {}): Promise<boolean> {
    if (!this.state.ready) return Promise.resolve(false)
    const start = opts.start ?? this.startNow()
    const first = this.runFirst
    if (opts.queue || !this.state.busy) return this.sendRun(script, opts, start, { session: this.state.activeSession, late: !!opts.start, focus: true }, first)
    return this.untilFree(script).then((target) => (target ? this.sendRun(script, opts, start, target, first) : false))
  }

  /**
   * Sends an action to the session it runs in, with what it was started with. A late one goes to its own folder, which
   * is no place for the session to stay: it goes back at the prompt (shellBack), or at once when no prompt follows.
   * Until it is back, any other action takes its folder along too (a silent one runs without a busy event).
   */
  async begin<T>(target: RunTarget, start: RunStart, send: (args: { sel: SelectionPair; dir?: string }) => Promise<T>, silent = false): Promise<T> {
    const id = target.session
    if (!target.late && !this.lateDirs.has(id)) return send({ sel: start.sel })
    const late = { dir: start.dir, back: this.shells.get(id) ?? '', done: false, left: false }
    this.lateDirs.set(id, late)
    try {
      const r = await send({ sel: start.sel, dir: start.dir })
      late.done = true
      // Its prompt came first, in a folder it went to itself: the session stays there.
      if (late.left && this.lateDirs.get(id) === late) this.lateDirs.delete(id)
      if (silent) {
        this.shells.set(id, start.dir)
        this.shellBack(id, start.dir)
        this.lateRunEnded(id)
      }
      return r
    } catch (e) {
      // It never got there.
      if (this.lateDirs.get(id) === late) this.lateDirs.delete(id)
      this.lateRunEnded(id)
      throw e
    }
  }

  /** Session `id` is at its prompt in `location`: after a late action it leaves that action's folder, unless the action went elsewhere itself. */
  shellBack(id: number, location: string): void {
    const late = this.lateDirs.get(id)
    if (!late) return
    if (!samePath(location, late.dir)) {
      if (late.done) this.lateDirs.delete(id)
      else late.left = true // the reply may still be on its way (begin)
      return
    }
    this.lateDirs.delete(id)
    if (id === this.state.activeSession) return this.syncShell()
    if (!late.back || samePath(late.back, location)) return
    this.shells.set(id, late.back)
    window.pc.request('cd', { path: late.back }, id).catch((e: Error) => this.flash(e.message))
  }

  private sendRun(script: string, opts: { terminal?: boolean; kind?: 'typed' | 'silent' }, start: RunStart, target: RunTarget, first: string): Promise<boolean> {
    if (opts.terminal && target.focus) {
      const s = this.state.sessions.find((x) => x.id === target.session)
      if (s?.ready) {
        this.returnFocusOnPrompt = true
        this.setFocus('terminal')
      } else this.focusOnBusy = target.session // a new tab: its first prompt comes before the command
    }
    const kind = opts.kind ?? 'typed'
    // The index lets go of the folder in the same line; until now it was still open (releaseIndex).
    if (first) this.gotoRoot = ''
    const line = first ? `${first}; ${script}` : script
    return this.begin(target, start, (args) => window.pc.request('run', { script: line, kind, ...args }, target.late ? target.session : undefined), kind === 'silent')
      .then((r) => (r?.denied && !ps.isAdminCmd(script) ? this.offerAdmin(script, start) : r?.success !== false))
      .catch((e: Error) => {
        this.flash(e.message)
        return false
      })
  }

  /** The command failed with "access denied": offer to run it again in the elevated helper (like TC), on the same items. */
  offerAdmin(script: string, start: RunStart): Promise<boolean> {
    return new Promise((resolve) => {
      this.openDialog({
        kind: 'confirm',
        title: 'Access denied',
        message: this.state.admin
          ? 'This needs administrator rights. Run it again as administrator? (The administrator helper is running: no UAC prompt.)'
          : 'This needs administrator rights. Run it again as administrator? Windows asks once (UAC); the helper then stays for this session.',
        detail: script,
        confirmLabel: 'Retry as administrator',
        onConfirm: () => resolve(this.run(ps.adminCmd(script), { start })),
        onCancel: () => resolve(false),
      })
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

  putOnCommandLine(text: string): void {
    this.cmdDirty = true
    window.pc.ptyWrite(this.state.activeSession, text + ' ')
  }

  /** Rows per page of the list popup (set by the component). */
  listPage = 10

  /** Go to file (store/goto.ts): counts openings and closings, so a late answer is dropped. */
  gotoToken = 0
  /** A search is on its way; another is wanted after it. */
  gotoRunning = false
  gotoAgain = false
  gotoTimer: ReturnType<typeof setTimeout> | null = null
  /** The folder of the index the app holds, as far as the page knows; '' for none. */
  gotoRoot = ''
  /** Folders outside git the user agreed to index, until the app closes. */
  gotoAgreed: string[] = []
  /** A terminal command ran since the last search: the next one renews the index. */
  gotoStale = false
  /** Index commands for the terminal that wait for the running command to end. */
  gotoHeld: string[] = []
  /** Prompts still to come from the index commands: they changed no files, so the index stays as it is. */
  gotoEchoes = 0

  viewToken = 0  /** The viewer's item menu is open: puts back the panel selection it set aside (store/viewer.ts viewerMenu). */
  viewerMenuRestore: (() => void) | null = null
  /** The viewer's last PgUp/PgDn direction, for the raw preview prefetch (#166). */
  viewDirection: 1 | -1 = 1
  /** The raw preview being prefetched (its path), at most one at a time. */
  rawPrefetch: string | null = null
  /** The explain dialog's current set of describe requests: replies of an older one are dropped. */
  explainToken = 0
  /** The explanations of the open explain dialog (store/explain.ts). */
  explainRun: ExplainRunState | null = null
  /** Explain sends nothing to the model for the rest of the session (F, "Facts only"). */
  explainFactsOnly = false
  /** `<provider id>/<model>` that answered an error about images: no images go to it again this session (#174 §7.3). */
  explainNoVision = new Set<string>()
  /** The explain dialog's consent bar is waiting for this answer. */
  explainConsentAnswer: ((ok: boolean | null) => void) | null = null

  /** Options of the last search in this session; the dialog opens with them (and the panel's folder). */
  lastFind: FindOptions = {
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

  /** The list popup the last search will open (by title) and its text, which the viewer's find box starts with. */
  findList: { title: string; text: string } | null = null
}
