// Key chords and the Total Commander default keymap.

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
  Enter: 'open',
  'Shift+Enter': 'openWith',
  Backspace: 'parent',
  'Ctrl+PageUp': 'parent',
  'Ctrl+\\': 'root',
  Tab: 'switchPanel',
  'Shift+Tab': 'switchPanel',
  Ins: 'toggleSelect',
  Space: 'toggleSelectSize',
  'Shift+Up': 'selectUp',
  'Shift+Down': 'selectDown',
  'Num+': 'selectMask',
  'Num-': 'deselectMask',
  'Num*': 'invertSelection',
  'Ctrl+A': 'selectAll',
  'Ctrl+Num+': 'selectAll',
  'Ctrl+Num-': 'deselectAll',
  F2: 'reread',
  'Ctrl+R': 'reread',
  F3: 'view',
  F4: 'edit',
  F5: 'copy',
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
  'Ctrl+Left': 'openInOther',
  'Ctrl+Right': 'openInOther',
  'Ctrl+U': 'swapPanels',
  'Ctrl+Enter': 'nameToCmd',
  'Ctrl+Shift+Enter': 'pathToCmd',
  'Ctrl+P': 'dirToCmd',
  'Ctrl+V': 'paste',
  'Ctrl+F3': 'sortName',
  'Ctrl+F4': 'sortExt',
  'Ctrl+F5': 'sortTime',
  'Ctrl+F6': 'sortSize',
  'Ctrl+D': 'hotlist',
  'Ctrl+H': 'toggleHidden',
  'Ctrl+O': 'toggleTerminal',
  'Ctrl+Shift+P': 'commandPalette',
  'Ctrl+,': 'settings',
  'Ctrl+J': 'jobs',
  'Ctrl+S': 'quickFilter',
  Esc: 'clearFilter',
}

/** Keys the app keeps even while the terminal has focus. */
export const TERMINAL_KEYS: Record<string, string> = {
  'Ctrl+O': 'toggleTerminal',
  'Ctrl+Shift+P': 'commandPalette',
  'Ctrl+,': 'settings',
}

export function buildKeymap(user: Record<string, string>): Map<string, string> {
  const map = new Map(Object.entries(DEFAULT_KEYS))
  for (const [k, v] of Object.entries(user)) {
    if (v) map.set(k, v)
    else map.delete(k)
  }
  return map
}
