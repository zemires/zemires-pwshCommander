// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { connectionFolder, isAzureRoot } from '../lib/azureRoot'
import { joinPath, samePath, UP } from '../lib/entries'
import { cycleFocus as cycleFocusStop, nextFocus } from '../lib/agent'
import { bindingLabel, keyHints } from '../lib/keys'
import type { PcBinding } from '@shared/protocol'
import { isArchiveName } from '@shared/archives'
import { TOOLBAR_STYLES, type ToolbarStyle } from '@shared/config'
import * as cursorModel from '../lib/cursor'
import * as ps from '../lib/ps'
import { driveOpBlocked } from '../lib/scriptDrive'
import { isShortcut } from '../lib/shortcut'
import { commandFor, commandsFor, type KeyContext } from '../lib/scope'
import { type MenuItem, other } from './types'
import type { Store } from './index'

/** Labels for the command palette. */
export const ACTION_TITLES: Record<string, string> = {
  view: 'View file',
  viewWindow: 'View file in its own window',
  explain: 'Explain with the agent',
  explainFactsOnly: 'Explain: facts only (toggle)',
  edit: 'Edit file',
  copy: 'Copy',
  copyHere: 'Copy within this folder (new name)',
  move: 'Move / rename',
  clipboardCopy: 'Copy to clipboard',
  clipboardCut: 'Cut to clipboard (move when pasted)',
  copyPaths: 'Copy full paths as text',
  paste: 'Paste files (or text to the command line)',
  pack: 'Pack into an archive',
  unpack: 'Unpack archives',
  openArchive: 'Open as archive',
  rename: 'Rename in place',
  toggleSelectSize: 'Select and calculate folder size',
  mkdir: 'New folder',
  delete: 'Delete (as set in Settings)',
  deletePermanent: 'Delete the other way (Shift)',
  drivesLeft: 'Drives: left panel',
  drivesRight: 'Drives: right panel',
  find: 'Find files',
  goToFile: 'Go to file (indexed search with preview)',
  swapPanels: 'Swap panels',
  equalPanels: 'Panels: 50:50',
  columnsDialog: 'Columns…',
  fitColumns: 'Columns: fit all to their texts',
  resetColumns: 'Columns: reset order, widths and hidden ones',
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
  hotlistAdd: 'Add the current folder to the hotlist (or remove it)',
  back: 'Back (previous folder)',
  forward: 'Forward (next folder)',
  folderHistory: 'Folder history',
  toggleHidden: 'Show / hide hidden files',
  toggleView: 'Switch view: normal / PowerShell format',
  normalView: 'View: normal list',
  formatView: 'View: PowerShell format',
  galleryView: 'View: gallery (thumbnails) / normal',
  usageView: 'View: disk usage (folder sizes) / normal',
  thumbBigger: 'Gallery: larger thumbnails',
  thumbSmaller: 'Gallery: smaller thumbnails',
  toolbarStyle: 'Toolbar: icons, icons and text, text or hidden',
  toggleTerminal: 'Focus terminal / panels',
  focusNext: 'Focus next: terminal, left panel, right panel, agent',
  focusPrev: 'Focus previous: agent, right panel, left panel, terminal',
  settings: 'Settings',
  about: 'About pwshCommander',
  intro: 'Introduction (features, keys, plugins, setup)',
  registerLicence: 'Register licence key…',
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
  reloadPlugins: 'Reload plugins',
  openPlugins: 'Open plugins folder',
  openConfig: 'Open config.json',
  openLogs: 'Open log folder',
  root: 'Go to root',
  adminRun: 'Run as administrator… (Invoke-PcAdmin)',
  stopAdmin: 'Stop administrator helper',
  checkUpdate: 'Check for updates',
  installUpdate: 'Restart to update',
  newSession: 'New PowerShell session (terminal tab)',
  closeSession: 'Close PowerShell session',
  nextSession: 'Next PowerShell session',
  prevSession: 'Previous PowerShell session',
  toggleAgent: 'Agent: open / focus / close',
  agentDockRight: 'Agent: dock right of the terminal',
  agentDockBottom: 'Agent: dock below the terminal',
  agentNewChat: 'Agent: new conversation',
  agentExplainError: 'Agent: explain the last error',
  agentSettings: 'Agent: settings (providers, keys, model)',
  pluginSettings: 'Plugins: settings (enable, disable)',
  editAgentInstructions: 'Agent: edit my instructions (agent.md)',
  viewAgentInstructions: 'Agent: view default instructions',
}

/** The UI actions by id: what keys, menus and the palette run. */
export function createActions(s: Store): Record<string, () => void> {
  return {
    cursorUp: () => s.moveBy('cursorUp'),
    cursorDown: () => s.moveBy('cursorDown'),
    cursorLeft: () => s.moveBy('cursorLeft'),
    cursorRight: () => s.moveBy('cursorRight'),
    pageUp: () => s.moveBy('pageUp'),
    pageDown: () => s.moveBy('pageDown'),
    home: () => s.moveBy('home'),
    end: () => s.moveBy('end'),
    switchPanel: () => s.activate(other(s.state.active)),

    toggleSelect: () => {
      s.toggle(s.state.active, s.panel().cursor)
      s.moveCursor(s.panel().cursor + 1)
    },
    /** Space (TC): like Ins, and a folder under the cursor also gets its size calculated. */
    toggleSelectSize: () => {
      const side = s.state.active
      const cursor = s.panel().cursor
      s.toggle(side, cursor)
      s.calcDirSize(side, cursor)
      s.moveCursor(cursor + 1)
    },
    // In the gallery, a row down / up.
    selectDown: () => {
      s.toggle(s.state.active, s.panel().cursor)
      s.moveCursor(s.moveTarget('cursorDown'))
    },
    selectUp: () => {
      s.toggle(s.state.active, s.panel().cursor)
      s.moveCursor(s.moveTarget('cursorUp'))
    },
    selectPageUp: () => s.selectTo(s.moveTarget('pageUp')),
    selectPageDown: () => s.selectTo(s.moveTarget('pageDown')),
    selectHome: () => s.selectTo(s.moveTarget('home')),
    selectEnd: () => s.selectTo(s.moveTarget('end')),
    selectAll: () => s.selectWhere(() => true, true),
    deselectAll: () => s.setPanel(s.state.active, { selected: new Set() }),
    invertSelection: () => s.setPanel(s.state.active, { selected: cursorModel.invertSelection(s.panelModel(s.state.active)) }),
    selectMask: () => s.maskDialog(true),
    deselectMask: () => s.maskDialog(false),

    open: () => {
      if (s.cmdDirty) {
        s.cmdDirty = false
        window.pc.ptyWrite(s.state.activeSession, '\r')
        return
      }
      const p = s.panel()
      const e = s.cursorEntry()
      if (!e) return
      if (e === UP) return s.actions.parent()
      // Folders, and archives, which open like folders.
      if (e.d || (p.provider === 'FileSystem' && isArchiveName(e.n))) return void s.load(s.state.active, joinPath(p.path, e.n))
      if (p.provider === 'Archive') return void s.run(ps.archiveOpenCmd(joinPath(p.path, e.n)))
      if (p.provider !== 'FileSystem') return s.actions.view()
      const { script, terminal } = ps.openCmd(e.n, samePath(p.path, s.shellLocation) ? null : p.path)
      const run = (): void => void s.run(script, { terminal })
      if (isShortcut(e.n)) return void s.openShortcut(joinPath(p.path, e.n), run)
      if (!p.pcDrive && !p.content) s.noteOpened(joinPath(p.path, e.n))
      run()
    },
    openWith: () => {
      const e = s.cursorEntry()
      if (!e || e === UP || e.d) return
      const path = joinPath(s.panel().path, e.n)
      s.run(s.panel().provider === 'Archive' ? ps.archiveOpenCmd(path) : `Invoke-Item -LiteralPath ${ps.q(path)}`)
    },
    // Any file whose content is an archive (a docx or jar is a zip); the bridge says no to the others.
    openArchive: () => {
      const p = s.panel()
      const e = s.cursorEntry()
      if (!e || e === UP) return
      if (p.provider === 'Archive' && !e.d) return s.flash('An archive inside an archive cannot be opened: copy it out first (F5)')
      if (p.provider !== 'FileSystem' && !e.d) return s.flash('Only files on disk can be opened as archives')
      void s.load(s.state.active, joinPath(p.path, e.n))
    },
    parent: () => {
      const p = s.panel()
      if (!p.parent) return
      const leaf = p.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
      void s.load(s.state.active, p.parent, { focusName: leaf })
    },
    root: () => {
      const p = s.panel()
      const m = /^(.*?:\\|\\\\[^\\]+\\[^\\]+\\?)/.exec(p.path)
      if (m) void s.load(s.state.active, m[1])
    },
    // In the disk usage view the active panel's folder is also walked again.
    reread: () => {
      for (const side of ['left', 'right'] as const) {
        if (side === s.state.active && s.state[side].view === 'usage') void s.usageRefresh(side)
        else void s.reload(side)
      }
    },

    view: () => s.viewItem(),
    viewWindow: () => s.viewItem(true),
    explain: () => s.explain(),
    explainFactsOnly: () => s.toggleExplainFactsOnly(),
    edit: () => {
      const e = s.cursorEntry()
      if (!e || e === UP || e.d) return
      if (s.panel().provider === 'Archive') return s.flash('Files inside an archive cannot be edited: copy them out first (F5)')
      if (s.panel().pcDrive) return s.flash(`${s.panel().pcDrive?.name}: items of a plugin drive cannot be edited`)
      const c = s.state.config
      const path = joinPath(s.panel().path, e.n)
      if (s.panel().provider === 'FileSystem' && !s.panel().content) s.noteOpened(path)
      const remote = s.panel().provider !== 'FileSystem' && s.panel().content
      s.run(remote ? ps.editRemoteCmd(path) : ps.editCmd(c.editor, path), { terminal: c.editorInTerminal })
    },

    copy: () => s.transfer('copy'),
    copyHere: () => s.copyHere(),
    move: () => s.transfer('move'),
    pack: () => s.pack(),
    unpack: () => s.unpack(),
    delete: () => s.remove(s.permanentDelete(false)),
    deletePermanent: () => s.remove(s.permanentDelete(true)),
    mkdir: () => {
      const blocked = driveOpBlocked(s.panel().pcDrive, 'newItem') ?? s.archiveReadOnly(s.state.active)
      if (blocked) return s.flash(blocked)
      const side = s.state.active
      const connection = isAzureRoot(s.panel())
      s.openDialog({
        kind: 'input',
        title: connection ? 'New Azure connection' : 'New folder',
        label: connection ? 'Connection name (the terminal then asks for its URL or connection string)' : 'Folder name',
        value: '',
        onSubmit: (name) => {
          if (!name.trim()) return
          const p = s.state[side]
          s.pendingFocus[side] = connection ? connectionFolder(name) : name.trim().split(/[\\/]/)[0]
          if (p.provider === 'Archive') return void s.run(ps.archiveMkdirCmd(joinPath(p.path, name.trim())))
          const target = samePath(p.path, s.shellLocation) ? name.trim() : joinPath(p.path, name.trim())
          // A connection's prompts are answered in the terminal.
          s.run(ps.mkdirCmd(target), { terminal: connection })
        },
      })
    },
    rename: () => {
      const e = s.cursorEntry()
      if (!e || e === UP) return
      const blocked = driveOpBlocked(s.panel().pcDrive, 'rename') ?? s.archiveReadOnly(s.state.active)
      if (blocked) return s.flash(blocked)
      s.setPanel(s.state.active, { renaming: true })
    },
    find: () => s.find(),
    goToFile: () => void s.goToFile(),

    drivesLeft: () => s.drives('left'),
    drivesRight: () => s.drives('right'),
    openInOther: () => {
      const p = s.panel()
      const e = s.cursorEntry()
      const path = e && e.d ? (e === UP ? p.parent ?? p.path : joinPath(p.path, e.n)) : p.path
      void s.load(other(s.state.active), path, { cd: false })
    },
    swapPanels: () => {
      const { left, right } = s.state
      s.set({ left: right, right: left })
      s.scheduleSelection()
      s.syncShell()
      s.rememberPaths()
    },
    equalPanels: () => s.setPanelSplit(0.5, true),
    columnsDialog: () => s.openColumnsDialog(),
    fitColumns: () => s.fitAllColumns(),
    resetColumns: () => s.changeColumns(s.state.active, () => []),
    back: () => s.historyStep(-1),
    forward: () => s.historyStep(1),
    folderHistory: () => s.historyMenu(),

    nameToCmd: () => {
      const e = s.cursorEntry()
      if (e && e !== UP) s.putOnCommandLine(ps.cmdLineToken(e.n))
    },
    pathToCmd: () => {
      const e = s.cursorEntry()
      if (e && e !== UP) s.putOnCommandLine(ps.cmdLineToken(joinPath(s.panel().path, e.n)))
    },
    dirToCmd: () => s.putOnCommandLine(ps.cmdLineToken(s.panel().path)),
    // Files on the clipboard are pasted into the panel's folder; text goes to the command line.
    paste: () => void s.pasteFiles(),
    clipboardCopy: () => s.toClipboard(false),
    clipboardCut: () => s.toClipboard(true),
    copyPaths: () => s.copyPaths(),

    sortName: () => s.sortBy('name'),
    sortExt: () => s.sortBy('ext'),
    sortTime: () => s.sortBy('time'),
    sortSize: () => s.sortBy('size'),
    // The choice is saved, like the Settings checkbox.
    toggleHidden: () => void s.saveConfig({ showHidden: !s.state.showHidden }),
    toggleView: () => s.toggleView(),
    normalView: () => s.setView('normal'),
    formatView: () => s.setView('format'),
    galleryView: () => s.toggleGallery(),
    usageView: () => s.toggleUsage(),
    thumbBigger: () => s.stepThumbSize(1),
    thumbSmaller: () => s.stepThumbSize(-1),
    toolbarStyle: () => s.openDialog({ kind: 'menu', title: 'Toolbar', items: toolbarStyleItems(s), filter: false }),

    hotlist: () => s.openHotlist(),
    hotlistAdd: () => void s.toggleHotlist(),
    toggleTerminal: () => s.setFocus(nextFocus(s.state.focus, s.state.config.agentDock !== 'hidden')),
    focusNext: () => s.cycleFocus(1),
    focusPrev: () => s.cycleFocus(-1),
    openConfig: () => void window.pc.openConfig(),
    settings: () => s.openDialog({ kind: 'settings', title: 'Settings' }),
    about: () => s.openDialog({ kind: 'about', title: 'About pwshCommander' }),
    intro: () => s.showIntro(),
    registerLicence: () => s.registerLicence(),
    jobs: () => s.toggleJobs(),
    quickFilter: () => s.openQuick('filter'),
    quickSearch: () => s.openQuick('search'),
    // Esc: stops a disk usage walk that is counting, else clears the quick filter.
    clearFilter: () => {
      if (!s.stopUsage()) s.applyFilter(s.state.active, '')
    },
    clearJobs: () => s.clearJobs(),
    contextMenu: () => {
      const side = s.state.active
      const row = document.querySelector(`.panel[data-side="${side}"] .is-cursor[data-index]`)?.getBoundingClientRect()
      void s.openContextMenu(side, undefined, row ? row.left + 24 : 100, row ? row.bottom : 100)
    },
    shellMenu: () => {
      const side = s.state.active
      const row = document.querySelector(`.panel[data-side="${side}"] .is-cursor[data-index]`)?.getBoundingClientRect()
      void s.openShellMenu(side, undefined, row ? row.left + 24 : 100, row ? row.bottom : 100)
    },
    properties: () => void s.openShellMenu(s.state.active, undefined, 0, 0, false, 'properties'),
    editKeys: () => void window.pc.openKeys(),
    viewDefaultKeys: () => {
      const p = s.state.keysDef?.defaultPath
      if (p) s.viewPath(p, 'FileSystem', -1)
      else s.flash('The default keys.ps1 has not loaded yet')
    },
    // Both reload keys.ps1 and the plugins, with the disabled plugins of the current config.
    reloadKeys: () => s.reloadKeys(),
    reloadPlugins: () => s.reloadKeys(),
    openPlugins: () => void window.pc.openPlugins(),
    openLogs: () => void window.pc.openLogs(),
    adminRun: () => s.typeToTerminal('Invoke-PcAdmin {  }\x1b[D\x1b[D'),
    stopAdmin: () => void s.run('Stop-PcAdmin'),
    checkUpdate: () => void s.checkUpdate(),
    installUpdate: () => s.installUpdate(),
    newSession: () => void s.newSession(),
    closeSession: () => s.closeSession(),
    nextSession: () => s.cycleSession(1),
    prevSession: () => s.cycleSession(-1),
    toggleAgent: () => s.toggleAgent(),
    agentDockRight: () => s.setAgentDock('right'),
    agentDockBottom: () => s.setAgentDock('bottom'),
    agentNewChat: () => s.agentReset(),
    agentExplainError: () => s.agentExplainError(),
    pluginSettings: () => {
      s.settingsTab = 'plugins'
      s.openDialog({ kind: 'settings', title: 'Settings' })
    },
    agentSettings: () => {
      s.settingsTab = 'agent'
      s.openDialog({ kind: 'settings', title: 'Settings' })
    },
    editAgentInstructions: () => void window.pc.openAgentInstructions(),
    viewAgentInstructions: () => void window.pc.agentInstructionsPath().then((p) => s.viewPath(p, 'FileSystem', -1)),
    commandPalette: () => {
      const keyFor = keyHints(s.keymap)
      const scripted = [...s.keymap].filter(([, a]) => a.startsWith('ps:'))
      const items: MenuItem[] = [
        ...commandsFor(s.state.keysDef?.commands ?? [], s.keyContext).map((c) => ({
          label: c.title || c.name,
          hint: keyFor.get(c.name) ?? (c.prompt ? 'agent prompt' : 'command'),
          run: () => s.runBinding(c),
        })),
        ...scripted.map(([chord, a]) => ({
          label: bindingLabel(s.keyScripts[Number(a.slice(3))], chord),
          hint: chord,
          run: () => s.dispatch(a),
        })),
        ...Object.entries(ACTION_TITLES).map(([id, label]) => ({ label, hint: keyFor.get(id), run: () => s.dispatch(id) })),
      ]
      s.openDialog({ kind: 'menu', title: 'Commands', items, filter: true })
    },
  }
}

/** How the toolbar shows: one entry per style, the current one marked, each saved to config.json. */
export function toolbarStyleItems(s: Store): MenuItem[] {
  const current = s.state.config.toolbarStyle
  return TOOLBAR_STYLES.map((style) => ({
    label: TOOLBAR_STYLE_LABELS[style],
    hint: style === current ? '✓' : undefined,
    run: () => void s.saveConfig({ toolbarStyle: style }),
  }))
}

export const TOOLBAR_STYLE_LABELS: Record<ToolbarStyle, string> = {
  icon: 'Icons',
  iconText: 'Icons and text',
  text: 'Text',
  hidden: 'Hidden',
}

/** The toolbar's right-click menu: its styles, then editing keys.ps1. */
export function openToolbarMenu(this: Store, x: number, y: number): void {
  const items = [
    ...toolbarStyleItems(this),
    { label: '', separator: true },
    { label: 'Edit toolbar (keys.ps1)…', run: () => this.dispatch('editKeys') },
    { label: 'Reload key mappings and toolbar', run: () => this.dispatch('reloadKeys') },
  ]
  this.set({ contextMenu: { x, y, items } })
}

/** Ctrl+Tab / Ctrl+Shift+Tab: the next or previous of terminal, left panel, right panel and agent. */
export function cycleFocus(this: Store, dir: 1 | -1): void {
  const next = cycleFocusStop(this.state.focus, this.state.active, this.state.config.agentDock !== 'hidden', dir)
  if (next.active !== this.state.active) this.activate(next.active)
  this.setFocus(next.focus)
}

/** A UI action id, a keys.ps1 command name, or "ps:<n>" (a Set-PcKey scriptblock). */
export function dispatch(this: Store, action: string, ctx: KeyContext = this.keyContext): void {
  // Anything else started while an entry of the path's menu still runs is about the panel's items.
  if (!this.folderActing) this.endFolderTarget()
  if (action.startsWith('ps:')) {
    const b = this.keyScripts[Number(action.slice(3))]
    if (b) this.runBinding(b)
    return
  }
  const fn = (this.actions as Record<string, (() => void) | undefined>)[action]
  if (fn) {
    // Only our own action ids: a keys.ps1 command's name is the user's.
    if (this.state.config.logLevel === 'debug') window.pc.logEvent('action', { id: action })
    return fn()
  }
  const commands = this.state.keysDef?.commands ?? []
  // A command defined for some panels (-Provider / -Path) runs its version for the active panel.
  const c = commandFor(commands, action, ctx)
  if (c) this.runBinding(c)
  else if (commands.some((x) => x.name.toLowerCase() === action.toLowerCase())) this.flash(`${action}: not available here`)
  else this.flash(`Unknown action: ${action}`)
}

/** Whether an action is a keys.ps1 agent prompt: a -Prompt key ("ps:<n>") or an Add-PcPrompt name. */
export function isPromptAction(this: Store, action: string): boolean {
  if (action.startsWith('ps:')) return !!this.keyScripts[Number(action.slice(3))]?.prompt
  return !!commandFor(this.state.keysDef?.commands ?? [], action, this.keyContext)?.prompt
}

/** A keys.ps1 binding: an action, PowerShell (typed in the terminal, or silent), or an agent prompt. ctx: where its command resolves. */
export function runBinding(this: Store, b: PcBinding, ctx?: KeyContext): void {
  if (b.action) return this.dispatch(b.action, ctx)
  if (b.prompt) return this.agentPrompt(b.prompt, b.edit)
  if (b.script) void this.run(b.script, { terminal: b.terminal, kind: b.silent ? 'silent' : 'typed' })
}
