// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Key chords, the Total Commander default keymap, and the keymap keys.ps1 defines.
import type { PcBinding, PcKey, PcScope } from '@shared/protocol'
import { isScoped, type KeyContext, sameScope, scopeMatches } from './scope'

export interface KeyLike {
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey?: boolean
}

const NAMED: Record<string, string> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ' ': 'Space',
  Escape: 'Esc',
  Delete: 'Del',
  Insert: 'Ins',
}

const NUMPAD: Record<string, string> = {
  NumpadAdd: 'Num+',
  NumpadSubtract: 'Num-',
  NumpadMultiply: 'Num*',
  NumpadDivide: 'Num/',
  NumpadEnter: 'Enter',
}

/** "Ctrl+Alt+Shift+Key". Letters are upper-case; numpad operators are Num+, Num-, Num*. */
export function chord(e: KeyLike): string {
  let k = NUMPAD[e.code] ?? NAMED[e.key] ?? e.key
  if (k.length === 1) k = k.toUpperCase()
  if (k === 'Control' || k === 'Shift' || k === 'Alt' || k === 'Meta') return ''
  const mods: string[] = []
  if (e.ctrlKey) mods.push('Ctrl')
  if (e.altKey) mods.push('Alt')
  // Shift is part of printable characters ("+", "A"), so only record it for named keys and Ctrl/Alt chords.
  if (e.shiftKey && (k.length > 1 || e.ctrlKey || e.altKey)) mods.push('Shift')
  return [...mods, k].join('+')
}

/** Printable text the panel forwards to the command line (TC: typing goes to the command line). */
export function printable(e: KeyLike): string | null {
  if (e.ctrlKey || e.altKey || e.metaKey) return null
  if (e.key.length !== 1 || e.key === ' ') return null
  if (e.code.startsWith('Numpad') && NUMPAD[e.code]) return null
  return e.key
}

/**
 * Alt+<character> (with or without Shift) starts a quick search with that character, TC style.
 * Not with Ctrl: Ctrl+Alt is AltGr on many layouts (Swiss/German "@", "\"…). Not the numpad (Alt codes).
 */
export function altSearchChar(e: KeyLike): string | null {
  if (!e.altKey || e.ctrlKey || e.metaKey) return null
  if (e.key.length !== 1 || e.key === ' ' || e.code.startsWith('Numpad')) return null
  return e.key
}

export const DEFAULT_KEYS: Record<string, string> = {
  Up: 'cursorUp',
  Down: 'cursorDown',
  PageUp: 'pageUp',
  PageDown: 'pageDown',
  Home: 'home',
  End: 'end',
  Left: 'cursorLeft',
  Right: 'cursorRight',
  Enter: 'open',
  'Shift+Enter': 'openWith',
  Backspace: 'parent',
  'Ctrl+PageUp': 'parent',
  'Ctrl+PageDown': 'openArchive',
  'Ctrl+\\': 'root',
  Tab: 'switchPanel',
  'Shift+Tab': 'switchPanel',
  'Ctrl+Tab': 'focusNext',
  'Ctrl+Shift+Tab': 'focusPrev',
  'Ctrl+Up': 'cursorUp',
  'Ctrl+Down': 'cursorDown',
  'Ctrl+Shift+Up': 'pageUp',
  'Ctrl+Shift+Down': 'pageDown',
  Ins: 'toggleSelect',
  Space: 'toggleSelectSize',
  'Shift+Up': 'selectUp',
  'Shift+Down': 'selectDown',
  'Shift+PageUp': 'selectPageUp',
  'Shift+PageDown': 'selectPageDown',
  'Shift+Home': 'selectHome',
  'Shift+End': 'selectEnd',
  'Num+': 'selectMask',
  'Num-': 'deselectMask',
  'Num*': 'invertSelection',
  '+': 'selectMask',
  '-': 'deselectMask',
  '*': 'invertSelection',
  'Ctrl+A': 'selectAll',
  'Ctrl+Num+': 'selectAll',
  'Ctrl+Num-': 'deselectAll',
  F2: 'reread',
  'Ctrl+R': 'reread',
  F3: 'view',
  'Alt+F3': 'viewWindow',
  'Ctrl+Shift+F3': 'explain',
  F4: 'edit',
  F5: 'copy',
  'Shift+F5': 'copyHere',
  F6: 'move',
  'Shift+F6': 'rename',
  F7: 'mkdir',
  F8: 'delete',
  Del: 'delete',
  'Shift+F8': 'deletePermanent',
  'Shift+Del': 'deletePermanent',
  'Alt+F1': 'drivesLeft',
  'Alt+F2': 'drivesRight',
  'Alt+F7': 'find',
  'Ctrl+G': 'goToFile',
  'Ctrl+Left': 'openInOther',
  'Ctrl+Right': 'openInOther',
  'Ctrl+U': 'swapPanels',
  'Alt+Left': 'back',
  'Alt+Right': 'forward',
  'Alt+Down': 'folderHistory',
  'Ctrl+Enter': 'nameToCmd',
  'Ctrl+Shift+Enter': 'pathToCmd',
  'Ctrl+P': 'dirToCmd',
  'Ctrl+C': 'clipboardCopy',
  'Ctrl+X': 'clipboardCut',
  'Ctrl+Shift+C': 'copyPaths',
  'Ctrl+V': 'paste',
  'Ctrl+F3': 'sortName',
  'Ctrl+F4': 'sortExt',
  'Ctrl+F5': 'sortTime',
  'Ctrl+F6': 'sortSize',
  'Ctrl+D': 'hotlist',
  'Ctrl+Shift+D': 'hotlistAdd',
  'Ctrl+H': 'toggleHidden',
  'Ctrl+Shift+F1': 'galleryView',
  'Ctrl+Shift+Num+': 'thumbBigger',
  'Ctrl+Shift+Num-': 'thumbSmaller',
  'Ctrl+O': 'toggleTerminal',
  'Ctrl+Shift+P': 'commandPalette',
  F1: 'commandPalette',
  'Ctrl+,': 'settings',
  'Ctrl+J': 'jobs',
  'Ctrl+N': 'newSession',
  'Ctrl+Shift+A': 'toggleAgent',
  'Ctrl+Shift+E': 'agentExplainError',
  'Ctrl+S': 'quickFilter',
  Esc: 'clearFilter',
  'Shift+F10': 'contextMenu',
  ContextMenu: 'contextMenu',
  'Ctrl+Shift+F10': 'shellMenu',
  'Alt+Enter': 'properties',
  'Alt+F5': 'pack',
  'Alt+F6': 'unpack',
}

/**
 * The default keys marked -InTerminal in the shipped keys.ps1: they act on the active panel while the terminal
 * has focus, too. Only keys PSReadLine leaves unbound in Windows mode, or binds to something that does nothing
 * under xterm (Ctrl+PageUp: ScrollDisplayUpLine; Ctrl+Shift+Enter: xterm sends it as a plain Enter).
 */
export const DEFAULT_IN_TERMINAL: readonly string[] = [
  'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+Up', 'Ctrl+Down', 'Ctrl+Shift+Up', 'Ctrl+Shift+Down', 'Ctrl+PageUp',
  'Alt+Left', 'Alt+Right', 'Alt+Down', 'Alt+F1', 'Alt+F2', 'Ctrl+U', 'Ctrl+D', 'Ctrl+Shift+D', 'Ctrl+G',
  'Ctrl+Shift+Enter', 'Ctrl+P', 'Ctrl+Shift+C', 'Ctrl+F3', 'Ctrl+F4', 'Ctrl+F5', 'Ctrl+F6', 'Ctrl+J',
]

/** Keys the app keeps even while the terminal has focus. */
export const TERMINAL_KEYS: Record<string, string> = {
  'Ctrl+O': 'toggleTerminal',
  'Ctrl+Shift+P': 'commandPalette',
  'Ctrl+,': 'settings',
}

/** Actions whose keys are taken from the terminal wherever they are bound, -InTerminal or not. */
export const IN_TERMINAL_ACTIONS: ReadonlySet<string> = new Set([
  'toggleTerminal', 'toggleAgent', 'agentExplainError', 'newSession', 'closeSession', 'nextSession', 'prevSession',
])

/**
 * What a key does while the terminal has focus: a fixed app key, a key bound to a session/agent action, or a
 * key marked -InTerminal in keys.ps1. undefined = it goes to PSReadLine.
 */
export function terminalKeyAction(chord: string, keymap: ReadonlyMap<string, string>, inTerminal: ReadonlySet<string>): string | undefined {
  const fixed = TERMINAL_KEYS[chord]
  if (fixed) return fixed
  const bound = keymap.get(chord)
  if (!bound) return undefined
  return inTerminal.has(chord) || IN_TERMINAL_ACTIONS.has(bound) ? bound : undefined
}

const NAMED_CANON = new Map(
  [
    'Up', 'Down', 'Left', 'Right', 'PageUp', 'PageDown', 'Home', 'End', 'Enter', 'Esc', 'Tab', 'Space',
    'Backspace', 'Ins', 'Del', 'ContextMenu',
  ].map((k) => [k.toLowerCase(), k]),
)

/**
 * A chord as keys.ps1 writes it, in the form `chord()` produces: modifiers as Ctrl+Alt+Shift in that
 * order, letters upper case ("ctrl+q" → "Ctrl+Q", "shift+ctrl+f5" → "Ctrl+Shift+F5"). null if malformed.
 */
export function normalizeChord(s: string): string | null {
  let rest = s.trim()
  const mods = new Set<string>()
  for (;;) {
    const m = /^(ctrl|alt|shift)\+(.+)$/i.exec(rest)
    if (!m) break
    mods.add(m[1][0].toUpperCase() + m[1].slice(1).toLowerCase())
    rest = m[2]
  }
  let key: string
  if (/^f([1-9]|1\d|2[0-4])$/i.test(rest)) key = rest.toUpperCase()
  else if (/^num[-+*/]$/i.test(rest)) key = 'Num' + rest[3]
  else if (NAMED_CANON.has(rest.toLowerCase())) key = NAMED_CANON.get(rest.toLowerCase())!
  else if (rest.length === 1 && rest !== ' ') key = rest.toUpperCase()
  else return null
  return [...['Ctrl', 'Alt', 'Shift'].filter((m) => mods.has(m)), key].join('+')
}

/** The built-in keymap: used until keys.ps1 has loaded, and when it defines no keys at all. */
export function defaultKeymap(): Map<string, string> {
  return new Map(Object.entries(DEFAULT_KEYS))
}

/** The built-in keys as a whole keymap (no scripts, nothing scoped). */
export function defaultBaseKeymap(): Keymap {
  return { map: defaultKeymap(), scripts: [], titles: new Map(), scoped: [], inTerminal: new Set(DEFAULT_IN_TERMINAL), errors: [] }
}

/** A key that applies only in some panels (Set-PcKey -Provider / -Path). */
export interface ScopedKey {
  chord: string
  /** UI action id, command name, or "ps:<index into scripts>" */
  action: string
  title?: string | null
  scope: PcScope
  inTerminal?: boolean
}

export interface Keymap {
  /** chord → UI action id, command name, or "ps:<index into scripts>" (PowerShell or an agent prompt): the unscoped keys */
  map: Map<string, string>
  scripts: PcBinding[]
  /** chord → title given with Set-PcKey -Title */
  titles: Map<string, string>
  /** Scoped keys in definition order; a later one of the same chord and scope replaced the earlier. */
  scoped: ScopedKey[]
  /** Unscoped chords bound with -InTerminal: they work while the terminal has focus, too. */
  inTerminal: Set<string>
  errors: string[]
}

/**
 * The keymap keys.ps1 defined. A later Set-PcKey for the same chord (and scope) wins, its -InTerminal included;
 * Remove-PcKey unbinds it, within its scope only.
 */
export function keymapFromDef(keys: PcKey[]): Keymap {
  const km: Keymap = { map: new Map(), scripts: [], titles: new Map(), scoped: [], inTerminal: new Set(), errors: [] }
  for (const k of keys) {
    const chord = normalizeChord(k.chord)
    if (!chord) {
      km.errors.push(`'${k.chord}' is not a key chord`)
      continue
    }
    const scope = isScoped(k.scope) ? k.scope! : null
    if (scope) km.scoped = km.scoped.filter((s) => !(s.chord === chord && sameScope(s.scope, scope)))
    if (k.remove) {
      if (!scope) {
        km.map.delete(chord)
        km.titles.delete(chord)
        km.inTerminal.delete(chord)
      }
      continue
    }
    let action: string
    if (k.script || k.prompt) {
      km.scripts.push(k.prompt ? { prompt: k.prompt, edit: k.edit, title: k.title } : { script: k.script, silent: k.silent, terminal: k.terminal, title: k.title })
      action = `ps:${km.scripts.length - 1}`
    } else if (k.action) action = k.action
    else continue
    if (scope) {
      km.scoped.push({ chord, action, title: k.title, scope, inTerminal: !!k.inTerminal })
      continue
    }
    km.map.set(chord, action)
    if (k.title) km.titles.set(chord, k.title)
    else km.titles.delete(chord)
    if (k.inTerminal) km.inTerminal.add(chord)
    else km.inTerminal.delete(chord)
  }
  return km
}

/** The keys in a context: the unscoped ones, with every matching scoped key on top (later ones win). */
export function keymapFor(km: Keymap, ctx: KeyContext): { map: Map<string, string>; titles: Map<string, string>; inTerminal: Set<string> } {
  const map = new Map(km.map)
  const titles = new Map(km.titles)
  const inTerminal = new Set(km.inTerminal)
  for (const s of km.scoped) {
    if (!scopeMatches(s.scope, ctx)) continue
    map.set(s.chord, s.action)
    if (s.title) titles.set(s.chord, s.title)
    else titles.delete(s.chord)
    if (s.inTerminal) inTerminal.add(s.chord)
    else inTerminal.delete(s.chord)
  }
  return { map, titles, inTerminal }
}
/** A key binding in the palette: its -Title, else the prompt's start or "PowerShell on <chord>". */
export function bindingLabel(b: PcBinding | undefined, chord: string): string {
  if (b?.title) return b.title
  if (!b?.prompt) return `PowerShell on ${chord}`
  const t = b.prompt.replace(/\s+/g, ' ').trim()
  return `Agent: ${t.length > 60 ? `${t.slice(0, 59)}…` : t}`
}

/** Action → its first chord, for hints in menus. */
export function keyHints(map: Map<string, string>): Map<string, string> {
  const hints = new Map<string, string>()
  for (const [chord, action] of map) if (!hints.has(action)) hints.set(action, chord)
  return hints
}

/**
 * The flash for problems of keys.ps1 and plugins: the first one, named by its source (errors from the loader
 * start with "keys.ps1…" or "plugin …"; the app's own checks are about keys.ps1), and how many more.
 */
export function problemsFlash(errors: string[]): string {
  const first = /^(keys\.ps1\b|plugin )/.test(errors[0]) ? errors[0] : `keys.ps1: ${errors[0]}`
  return errors.length > 1 ? `${first} (+${errors.length - 1} more, see the terminal)` : first
}
