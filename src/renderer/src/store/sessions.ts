// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { keepListPlace, listActionMap } from '../lib/listActions'
import type { BridgeEvent, JobInfo, PcKeysDef } from '@shared/protocol'
import { isFirstStart } from '@shared/ipc'
import { shouldAskUpdate, updateText, type UpdateState } from '@shared/update'
import { startDock } from '../lib/agent'
import { samePath, setDateFormat, splitPath } from '../lib/entries'
import { compileColors, FileStyler } from '../lib/fileColors'
import { isJobActive } from '../lib/jobs'
import { defaultBaseKeymap, keymapFromDef, problemsFlash } from '../lib/keys'
import * as ps from '../lib/ps'
import { toolbarIconError } from '../lib/toolbar'
import { keysReloaded, mirrored, newSessionInfo, other, type SessionInfo } from './types'
import type { TerminalReader } from './core'
import type { Store } from './index'

/** Startup, bridge events, PowerShell sessions (terminal tabs), jobs and updates. */

export async function init(this: Store): Promise<void> {
  let [config, last] = await Promise.all([window.pc.getConfig(), window.pc.lastPaths()])
  this.lastPaths = last
  this.introDue = isFirstStart(last)
  const start = startDock(config.agentDock, config.agent.showOnStartup)
  this.lastDock = start.last
  config = { ...config, agentDock: start.dock }
  this.set({ config, terminalHeight: config.terminalHeight, showHidden: config.showHidden })
  // The last run's sort orders and views apply before the first listing arrives.
  if (last.leftSort) this.setPanel('left', { sort: last.leftSort })
  if (last.rightSort) this.setPanel('right', { sort: last.rightSort })
  if (last.leftView) this.setPanel('left', { view: last.leftView })
  if (last.rightView) this.setPanel('right', { view: last.rightView })
  if (last.leftThumbSize) this.setPanel('left', { thumbSize: last.leftThumbSize })
  if (last.rightThumbSize) this.setPanel('right', { thumbSize: last.rightThumbSize })
  if (last.leftHistory) this.setPanel('left', { history: last.leftHistory })
  if (last.rightHistory) this.setPanel('right', { history: last.rightHistory })
  this.initAgent()
  this.initLicence()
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
  window.pc.onUpdate((update) => this.onUpdate(update))
  window.pc.onDrag((e) => this.onNativeDrag(e))
  void window.pc.updateState().then((update) => this.onUpdate(update))
}

/** Called by the first session's terminal once it knows its size. Resolves with the session's id. */
export async function startSession(this: Store, cols: number, rows: number): Promise<number> {
  this.termSize = { cols, rows }
  const { home, id } = await window.pc.start(cols, rows)
  this.home = home
  const first = this.state.sessions[0]
  this.set({ sessions: [{ ...first, id }], activeSession: id })
  return id
}

/** A terminal shows session id's output from now on (buffered output first). Returns the unregister. */
export function attachTerminal(
  this: Store,
  id: number,
  write: (data: string) => void,
  size: { cols: number; rows: number },
  read?: TerminalReader,
): () => void {
  this.termSize = size
  this.terminals.set(id, write)
  if (read) this.terminalReaders.set(id, read)
  const buf = this.termBuffers.get(id)
  this.termBuffers.delete(id)
  if (buf) write(buf.join(''))
  return () => {
    if (this.terminals.get(id) === write) this.terminals.delete(id)
    if (read && this.terminalReaders.get(id) === read) this.terminalReaders.delete(id)
  }
}

/** The terminal was resized (cells), for sessions started later. */
export function noteTerminalSize(this: Store, cols: number, rows: number): void {
  this.termSize = { cols, rows }
}

export function session(this: Store, id: number): SessionInfo | undefined {
  return this.state.sessions.find((s) => s.id === id)
}

/** Updates a session's record; the active one's also shows at the top level of the state. */
export function updateSession(this: Store, id: number, patch: Partial<SessionInfo>): void {
  const cur = this.session(id)
  if (!cur) return
  const next = { ...cur, ...patch }
  const sessions = this.state.sessions.map((s) => (s.id === id ? next : s))
  this.set(id === this.state.activeSession ? { sessions, ...mirrored(next) } : { sessions })
}

export function onEvent(this: Store, id: number, e: BridgeEvent): void {
  const isActive = id === this.state.activeSession
  switch (e.t) {
    case 'hello': {
      this.shells.set(id, e.location)
      this.updateSession(id, { ready: true, psVersion: e.psVersion, location: e.location })
      if (e.dateFormat && !this.state.dateFormat) {
        setDateFormat(e.dateFormat)
        this.set({ dateFormat: e.dateFormat })
      }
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
        this.startIntro()
      })
      break
    }
    case 'prompt':
      this.shells.set(id, e.location)
      // The command ended: bars it never completed (Ctrl+C, errors) go too.
      // A new error (or none) replaces the last one, and the terminal's "Ask agent" chip shows again.
      this.updateSession(id, { busy: false, command: '', busySince: 0, progress: [], location: e.location, lastError: e.lastError ?? null, errorAsked: false })
      // Location changes arrive as 'loc' events; here we only refresh what the command may have changed.
      void this.reload('left')
      void this.reload('right')
      if (this.gotoEchoes > 0) this.gotoEchoes--
      else this.gotoStale = true
      this.shellBack(id, e.location)
      this.runNext(id)
      if (!isActive) break
      this.flushIndexEcho()
      this.cmdDirty = false
      if (this.returnFocusOnPrompt) {
        this.returnFocusOnPrompt = false
        // Only from the terminal: the user may have moved on to the agent meanwhile.
        if (this.state.focus === 'terminal') this.setFocus('panel')
      }
      this.prompted = true
      this.startIntro()
      this.tellSkill()
      break
    case 'busy':
      if (this.focusOnBusy === id) {
        this.focusOnBusy = 0
        if (isActive) {
          this.returnFocusOnPrompt = true
          this.setFocus('terminal')
        }
      }
      if (isActive) this.cmdDirty = false
      this.updateSession(id, { busy: true, command: e.command ?? '', busySince: Date.now() })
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
      else {
        this.dropBusyAsks(id)
        this.set({ ready: false, message: `pwsh exited (code ${e.code}). Close the window or restart the app.` })
      }
      break
    case 'log':
      console.warn('[bridge]', e.message)
      break
    case 'jobs':
      this.onJobs(id, e.jobs)
      break
    case 'usage':
      // Walks run in the session that started them; panels ask the active one.
      if (isActive) this.onUsage(e)
      break
    case 'decorate':
      // Ids are unique across sessions: each panel takes the answer to its own listing.
      this.onDecorate(e)
      break
    case 'index':
      this.onIndex(e.root)
      break
    case 'network':
      for (const side of ['left', 'right'] as const) if (this.state[side].provider === 'Network') void this.reload(side)
      break
    case 'progress':
      this.updateSession(id, { progress: e.bars })
      break
    case 'keys':
      // Every session loads keys.ps1; the active one's (the one just started or reloaded) counts.
      if (isActive) {
        this.onKeys(e.def)
        // The agent's list of commands includes keys.ps1's.
        void this.sendAgentCaps()
      }
      break
    case 'plugins':
      this.updateSession(id, { plugins: e.plugins })
      // Their agent.md goes into the agent's list of commands (plugin API 1.15).
      if (isActive) void this.sendAgentCaps()
      break
    case 'colors':
      // Every session sends them with its keys; the active one's count (they share the profile anyway).
      if (isActive) this.set({ psColors: e.colors })
      break
    case 'theme':
      void this.saveConfig({ appTheme: e.theme })
      break
    case 'admin':
      this.updateSession(id, { admin: e.running })
      break
    case 'newSession':
      // A plugin's terminal tab (from any session): it opens and becomes active, as Ctrl+N.
      void this.newSession({ cwd: e.cwd, command: e.command, title: e.title })
      break
    case 'list':
      this.closeContextMenu()
      // A list from our own search: files viewed from it start with its text in the viewer's find box.
      const find = this.findList?.title === e.title ? this.findList.text || undefined : undefined
      // The same list shown again (Show-PcList -Id): its cursor and selection stay where they were.
      const open = this.state.list
      const place = e.id && open?.id === e.id ? keepListPlace(open, e.items) : { cursor: 0, selected: new Set<number>() }
      this.set({
        list: { title: e.title, id: e.id, provider: e.provider, items: e.items, format: e.format, ...place, find: find ?? (e.id && open?.id === e.id ? open.find : undefined), actions: listActionMap(e.actions) },
        focus: 'panel',
      })
      this.scheduleSelection()
      break
    case 'select':
      if (isActive) this.onSelect(e.side === 'other' ? other(this.state.active) : this.state.active, e.names, e.dir, e.add, e.cursor)
      break
    case 'overwrite':
      this.askOverwrite({ session: id, e })
      break
    case 'overwriteDone':
      this.dropOverwriteAsks((a) => a.session === id && a.e.ask === e.ask)
      break
    case 'saved':
      this.flash(e.error ? `${e.path} was not saved: ${e.error}` : `Saved ${e.path}`)
      // No prompt follows a save in an editor's window, so the panels showing the file reload here.
      if (!e.error) for (const side of ['left', 'right'] as const) if (samePath(this.state[side].path, splitPath(e.path)[0])) void this.reload(side)
      break
    case 'skill':
      if (e.outdated.length) this.skillDue = true
      this.tellSkill()
      break
    case 'dialog':
      this.showForm({ session: id, e })
      break
    case 'view':
      // Show-PcViewer, from any session (like a list): text or a file in the viewer.
      this.closeContextMenu()
      this.onView(e)
      break
  }
}

/** Types Show-PcIntro (intro.ps1) in the terminal, which has the keyboard until it ends; then the panel gets it back. */
export function showIntro(this: Store): void {
  void this.run('Show-PcIntro', { terminal: true })
}

/**
 * The first start: shows the introduction once the start folders are open, pwsh is at its prompt (an earlier prompt
 * event would take the keyboard back to the panel) and no dialog is open or waiting, the licence question above all.
 * Called whenever one of these changes. It checks a moment later: a closing dialog may open the next one.
 */
export function startIntro(this: Store): void {
  if (!this.introDue) return
  setTimeout(() => {
    if (!this.introDue || !this.prompted || !this.licenceDecided || this.lastPaths || this.state.dialog || this.licenceAsk) return
    this.introDue = false
    this.showIntro()
  }, 0)
}

/**
 * Tells about an edited, outdated copy of the plugin skill (event `skill`, once per app version). It arrives while the
 * app starts, so it waits for pwsh's prompt, for dialogs and for another message, which would hide or replace it.
 * Called whenever one of these changes.
 */
export function tellSkill(this: Store): void {
  if (!this.skillDue) return
  setTimeout(() => {
    if (!this.skillDue || !this.prompted || !this.licenceDecided || this.state.dialog || this.licenceAsk || this.state.message) return
    this.skillDue = false
    this.flash('Your edited plugin skill for AI agents is outdated. Command palette: Install plugin skill for AI agents…')
  }, 0)
}

/** keys.ps1 loaded: it alone defines the keys, unless it defined none (missing or broken file). */
export function onKeys(this: Store, def: PcKeysDef): void {
  const km = keymapFromDef(def.keys)
  const errors = [...def.errors, ...km.errors]
  const known = new Set([...Object.keys(this.actions), ...def.commands.map((c) => c.name)])
  const check = (action: string | undefined, where: string): void => {
    if (action && !known.has(action)) errors.push(`unknown action '${action}' (${where})`)
  }
  for (const [chord, action] of km.map) if (!action.startsWith('ps:')) check(action, chord)
  for (const k of km.scoped) if (!k.action.startsWith('ps:')) check(k.action, k.chord)
  for (const m of def.menu) check(m.action, `menu '${m.title}'`)
  for (const t of def.toolbar ?? []) {
    check(t.action, `toolbar '${t.title}'`)
    const iconError = t.separator ? null : toolbarIconError(t)
    if (iconError) errors.push(iconError)
  }
  for (const h of def.hotlist ?? []) {
    const iconError = toolbarIconError({ title: h.title, icon: h.icon })
    if (iconError) errors.push(iconError.replace("(toolbar '", "(hotlist '"))
  }

  if (km.map.size > 0) {
    this.baseKeymap = km
    this.keyScripts = km.scripts
    this.fileStyler = new FileStyler(compileColors(def.colors))
    this.set({ keysDef: def })
  } else if (this.state.keysDef && this.state.keysDef.keys.length > 0) {
    // A reload of a broken file (syntax error): keep the keys that work until it is fixed.
    errors.push('no keys defined, keeping the previous ones')
  } else {
    this.baseKeymap = defaultBaseKeymap()
    this.keyScripts = []
    this.fileStyler = new FileStyler(compileColors(def.colors))
    this.set({ keysDef: def })
    errors.push('no keys defined, using the built-in ones')
  }
  if (errors.length > 0) {
    for (const err of errors) console.warn('[keys.ps1]', err)
    this.flash(problemsFlash(errors))
    // The terminal shows pwsh's own errors already; list ours there too.
    const lines = errors.map((x) => `  ${x}`).join('\n')
    void this.run(`Write-Warning ${ps.q(`keys.ps1 and plugin problems:\n${lines}`)}`, { kind: 'silent', queue: true })
  }
}

/** A job that just finished may have changed files: refresh both panels and say how it ended. */
export function onJobs(this: Store, id: number, jobs: JobInfo[]): void {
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

export function toggleJobs(this: Store, open = !this.state.jobsOpen): void {
  this.set({ jobsOpen: open })
}

export function stopJob(this: Store, id: number): void {
  window.pc.request('jobStop', { job: id }).catch((e: Error) => this.flash(e.message))
}

export function clearJobs(this: Store): void {
  void this.run(ps.CLEAR_JOBS, { kind: 'silent', queue: true })
}

/**
 * The updater's state (src-tauri/src/updater.rs). A version found by the automatic check is put to the user unless
 * they skipped it or answered "Later" in this run; once a download they agreed to is there, the app restarts
 * into it (asking first while a command runs).
 */
export function onUpdate(this: Store, update: UpdateState): void {
  this.set({ update })
  switch (update.status) {
    case 'available': {
      // A check the user started asks itself (checkUpdate).
      const ask = !this.updateManual && shouldAskUpdate(update.version, { manual: false, skipped: this.state.config.skippedUpdate, deferred: this.updateDeferred })
      if (ask) this.askUpdate()
      break
    }
    case 'ready':
      if (!this.updateAccepted) break
      this.updateAccepted = false
      if (this.state.sessions.some((s) => s.busy)) this.askUpdate()
      else {
        if (this.state.dialog?.kind === 'update') this.openDialog(null)
        void window.pc.installUpdate()
      }
      break
    case 'error':
      if (!this.updateAccepted) break
      this.updateAccepted = false
      if (this.state.dialog?.kind === 'update') this.openDialog(null)
      this.flash(updateText(update))
      break
  }
}

/** Shows the update dialog now, or once the open dialog closes. */
export function askUpdate(this: Store): void {
  const d = this.state.dialog
  if (d?.kind === 'update') return
  if (d) this.updateAsk = true
  else this.openDialog({ kind: 'update', title: 'pwshCommander update' })
}

/**
 * The user's answer in the update dialog. install: download now, then restart into it; skip: never offer this
 * version again (config); later: not again in this run; hide: close the dialog, a download goes on.
 */
export function answerUpdate(this: Store, answer: 'install' | 'skip' | 'later' | 'hide'): void {
  const u = this.state.update
  this.updateAsk = false
  if (answer === 'install' && u.status === 'available') {
    // The dialog stays and shows the download's progress.
    this.updateAccepted = true
    void window.pc.downloadUpdate()
    return
  }
  if (this.state.dialog?.kind === 'update') this.openDialog(null)
  if (u.status !== 'available') return
  if (answer === 'skip') void this.saveConfig({ skippedUpdate: u.version })
  else if (answer === 'later') this.updateDeferred = u.version
}

/** Palette "Check for updates": a new version opens the update dialog (even a skipped one); else the result flashes. */
export async function checkUpdate(this: Store): Promise<void> {
  this.updateManual = true
  let update: UpdateState
  try {
    update = await window.pc.checkUpdate()
  } finally {
    this.updateManual = false
  }
  this.set({ update })
  if (update.status === 'available') this.askUpdate()
  else if (update.status === 'ready') this.installUpdate()
  else if (update.status === 'downloading') this.askUpdate()
  else this.flash(updateText(update))
}

/** A downloaded update: confirm, since the restart ends the pwsh session and whatever runs in it. */
export function installUpdate(this: Store): void {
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

/** A new pwsh session in the active panel's folder; it becomes the active one. */
/**
 * A new terminal tab (Ctrl+N): in the active panel's folder when it is on disk. New-PcSession passes its folder,
 * a command the session types once it is ready, and a title for the tab. focus: false leaves the keyboard where it
 * is. Resolves with its id, null when it could not start.
 */
export async function newSession(this: Store, opts: { cwd?: string; command?: string; title?: string; focus?: boolean } = {}): Promise<number | null> {
  if (!this.started) return null
  const p = this.panel()
  const cwd = opts.cwd ?? (p.provider === 'FileSystem' ? p.path : p.archive ? p.archive.replace(/[\\/][^\\/]*$/, '') : '')
  try {
    const id = await window.pc.newSession(this.termSize.cols, this.termSize.rows, cwd, opts.command)
    this.shells.set(id, '')
    this.set({ sessions: [...this.state.sessions, newSessionInfo(++this.sessionKey, id, opts.cwd || p.path, opts.title ?? '')] })
    this.switchSession(id, opts.focus !== false, { keepPanel: opts.focus === false })
    return id
  } catch (e) {
    this.flash((e as Error).message)
    return null
  }
}

/** Shows session id in the terminal; the active panel goes to its location (unless keepPanel), the other stays. */
export function switchSession(this: Store, id: number, focusTerminal = true, opts: { keepPanel?: boolean } = {}): void {
  const s = this.session(id)
  if (!s) return
  if (id !== this.state.activeSession) {
    window.pc.activateSession(id)
    this.cmdDirty = false
    this.returnFocusOnPrompt = false
    this.set({ activeSession: id, ...mirrored(s) })
    // keys.ps1 or the plugins were reloaded (or plugins enabled, disabled) while this session was in the background.
    if (s.keysStale) this.reloadKeys()
    const loc = this.shells.get(id) || s.location
    if (loc && !opts.keepPanel && !samePath(this.panel().path, loc)) void this.load(this.state.active, loc, { cd: false })
    // $sel, $cur… live in each session: the new one gets the current selection.
    this.scheduleSelection()
  }
  if (focusTerminal) this.setFocus('terminal')
}

/**
 * Reloads keys.ps1 and the plugins (with config.disabledPlugins) in the active session, and marks the other sessions
 * to reload when they become active.
 */
export function reloadKeys(this: Store): void {
  this.set({ sessions: keysReloaded(this.state.sessions, this.state.activeSession) })
  void this.run(ps.loadKeysCmd(this.state.config.disabledPlugins), { kind: 'silent', queue: true })
}

/** The next (1) or previous (-1) session, wrapping around. */
export function cycleSession(this: Store, step: 1 | -1): void {
  const list = this.state.sessions
  if (list.length < 2) return
  const i = list.findIndex((s) => s.id === this.state.activeSession)
  this.switchSession(list[(i + step + list.length) % list.length].id)
}

/** Ends a session (asks first while a command runs in it). The last one cannot be closed. */
export function closeSession(this: Store, id: number = this.state.activeSession): void {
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
export function removeSession(this: Store, id: number): void {
  const list = this.state.sessions
  const i = list.findIndex((s) => s.id === id)
  if (i < 0) return
  this.dropBusyAsks(id)
  if (id === this.state.activeSession && list.length > 1) this.switchSession(list[i + 1 < list.length ? i + 1 : i - 1].id, false)
  this.set({ sessions: this.state.sessions.filter((s) => s.id !== id) })
  this.shells.delete(id)
  this.lateDirs.delete(id)
  this.terminals.delete(id)
  this.terminalReaders.delete(id)
  this.termBuffers.delete(id)
  // Nobody waits for these answers any more.
  this.dropOverwriteAsks((a) => a.session === id)
  this.dropForms((a) => a.session === id)
}
