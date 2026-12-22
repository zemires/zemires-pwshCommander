// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The title bar's toolbar (keys.ps1 Add-PcToolbarItem): its icons and what each button shows.
// Icons are stroked paths on a 24×24 grid, drawn like the other title bar buttons.

import type { PcToolbarItem } from '@shared/protocol'

/** Icon name → SVG path data (stroke, no fill). The names are listed in the default keys.ps1. */
export const TOOLBAR_ICONS: Record<string, string> = {
  back: 'M19 12H5M11 18l-6-6 6-6',
  forward: 'M5 12h14M13 6l6 6-6 6',
  up: 'M12 19V5M6 11l6-6 6 6',
  home: 'M3 11l9-7 9 7M5 9.5V20h14V9.5',
  history: 'M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5M12 7v5l3 2',
  refresh: 'M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5',
  find: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  filter: 'M3 5h18l-7 8v6l-4 2v-8z',
  // A zip file (its zipper), and an open box with an arrow coming out: unlike each other and the rename field.
  pack: 'M14 3H6v18h12V7zM14 3v4h4M11 3v1.5M12 5.5V7M11 8v1.5M12 10.5V12M10 14h3v4h-3z',
  unpack: 'M4 12h16v8H4zM4 12l2-3M20 12l-2-3M12 16V3M9 6l3-3 3 3',
  swap: 'M7 4 3 8l4 4M3 8h14M17 12l4 4-4 4M21 16H7',
  star: 'M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  // The eye struck through: "Hidden" while hidden items are not shown.
  eyeOff:
    'M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.5 2 12 2 12s3.6 7 10 7c1.9 0 3.6-.6 5-1.5M9.9 9.9a3 3 0 0 0 4.2 4.2',
  table: 'M3 4h18v16H3zM3 10h18M3 15h18M9 10v10',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  move: 'M3 5h6l2 2h8v3M3 5v14h8M14 16h8M19 13l3 3-3 3',
  folderPlus: 'M3 5h6l2 2h10v12H3zM12 10v6M9 13h6',
  trash: 'M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 10v6M14 10v6',
  file: 'M14 3H6v18h12V7zM14 3v4h4',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  paste: 'M9 3h6v3H9zM7 4.5H5V21h14V4.5h-2',
  sort: 'M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01',
  windows: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  check: 'M4 4h16v16H4zM8 12l3 3 5-6',
  drive: 'M3 14h18v6H3zM5 14l2.5-9h9l2.5 9M17 17h.01',
  terminal: 'M4 17l6-5-6-5M12 19h8',
  // The agent's sparkles, as on the terminal's agent button (Terminal.tsx uses this path too).
  agent: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z',
  // A lens with the agent's spark in it and a small spark beside it (the explain viewer, #174).
  explain:
    'M10 3.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13zM14.8 14.8L20.5 20.5M10 6.6l.9 2.5 2.5.9-2.5.9-.9 2.5-.9-2.5-2.5-.9 2.5-.9zM19.5 2.5l.55 1.45 1.45.55-1.45.55-.55 1.45-.55-1.45-1.45-.55 1.45-.55z',
  // A name field with a text cursor (multi-rename, #26).
  rename: 'M14 7H3v10h11M20 7h1v10h-1M17 4v16M15 4h4M15 20h4M6.5 12h4',
  // Bars of different length on a base line (disk usage, #33).
  usage: 'M3 21h18M5 17V9M10 17V4M15 17v-5M20 17v-2',
  plus: 'M12 5v14M5 12h14',
  code: 'M8 6l-6 6 6 6M16 6l6 6-6 6',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1',

  // A common set for your own toolbar items (-Icon).
  // files and folders
  folder: 'M3 5h6l2 2h10v12H3z',
  folderOpen: 'M3 19V5h6l2 2h8v3M3 19l3-9h16l-3 9z',
  filePlus: 'M14 3H6v18h12V7zM14 3v4h4M12 11v6M9 14h6',
  fileText: 'M14 3H6v18h12V7zM14 3v4h4M9 12h6M9 16h6',
  fileCode: 'M14 3H6v18h12V7zM14 3v4h4M10 12l-2 2 2 2M14 12l2 2-2 2',
  image: 'M3 4h18v16H3zM8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM21 16l-5-5L5 20',
  music: 'M9 18V5l11-2v13M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM17 19a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  video: 'M3 6h13v12H3zM16 10l5-3v10l-5-3',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  save: 'M5 3h11l3 3v15H5zM8 3v5h7V3M8 21v-7h8v7',
  // actions
  download: 'M12 4v11M7 10l5 5 5-5M4 20h16',
  upload: 'M12 15V4M7 9l5-5 5 5M4 20h16',
  sync: 'M4 12a8 8 0 0 1 13.7-5.7L20 8.5M20 4v4.5h-4.5M20 12a8 8 0 0 1-13.7 5.7L4 15.5M4 20v-4.5h4.5',
  cut: 'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.1 7.9 20 20M8.1 16.1 20 4',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  share: 'M18 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.6 13.5l6.8 4M15.4 6.5l-6.8 4',
  compare: 'M4 4h6v16H4zM14 4h6v16h-6zM7 9v6M17 12h.01',
  play: 'M7 4l13 8-13 8z',
  stop: 'M6 6h12v12H6z',
  pause: 'M7 5h3v14H7zM14 5h3v14h-3z',
  close: 'M6 6l12 12M18 6 6 18',
  minus: 'M5 12h14',
  print: 'M7 9V3h10v6M7 17H4V9h16v8h-3M7 14h10v7H7z',
  // things
  terminalBox: 'M3 4h18v16H3zM7 9l3 3-3 3M12 15h5',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18',
  cloud: 'M7 18a5 5 0 0 1-.5-10A6 6 0 0 1 18 9a4.5 4.5 0 0 1 0 9z',
  git: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  database: 'M12 8c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3zM4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  server: 'M3 4h18v7H3zM3 13h18v7H3zM7 7.5h.01M7 16.5h.01',
  monitor: 'M3 4h18v12H3zM8 20h8M12 16v4',
  process: 'M3 4h18v16H3zM6 13h3l2-4 2 7 2-3h3',
  package: 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  unlock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 7.7-1.5',
  key: 'M8 19a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM11.5 10.5 20 2M16 6l3 3M18 4l2 2',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  mail: 'M3 5h18v14H3zM3 6l9 7 9-7',
  calendar: 'M3 5h18v16H3zM3 10h18M8 3v4M16 3v4',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  tag: 'M3 3h8l10 10-8 8L3 11zM7.5 7.5h.01',
  flag: 'M5 21V4M5 4h12l-2 4 2 4H5',
  heart: 'M12 20s-8-4.9-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 9c0 6.1-8 11-8 11z',
  bell: 'M6 9a6 6 0 0 1 12 0c0 6 2 8 2 8H4s2-2 2-8M10 21h4',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
  bug: 'M8 9h8v7a4 4 0 0 1-8 0zM9 9V7a3 3 0 0 1 6 0v2M4 13h4M16 13h4M5 8l3 2M19 8l-3 2M5 19l3-2M19 19l-3-2',
  wrench: 'M14.7 6.3a4 4 0 0 0 5 5L12 19a2.1 2.1 0 0 1-3-3l7.7-7.7a4 4 0 0 1-2-2z',
  rocket: 'M5 15c-1.5 1.3-2 5-2 5s3.7-.5 5-2M9 18l-3-3c1-4 4-9 12-12-1 8-6 11-9 12zM15 9h.01',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  columns: 'M3 4h18v16H3zM12 4v16',
  list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  hash: 'M5 9h14M5 15h14M10 3 8 21M16 3l-2 18',
  help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.7M12 17h.01',
  warning: 'M12 3 2 20h20zM12 10v4M12 17h.01',
  chat: 'M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
}

/** The icon a UI action gets when its toolbar item names none. */
export const ACTION_ICONS: Record<string, string> = {
  back: 'back',
  forward: 'forward',
  parent: 'up',
  root: 'home',
  folderHistory: 'history',
  reread: 'refresh',
  find: 'find',
  quickFilter: 'filter',
  quickSearch: 'find',
  pack: 'pack',
  unpack: 'unpack',
  swapPanels: 'swap',
  openInOther: 'swap',
  hotlist: 'star',
  hotlistAdd: 'star',
  toggleHidden: 'eye',
  toggleView: 'table',
  usageView: 'usage',
  view: 'file',
  viewWindow: 'file',
  explain: 'explain',
  edit: 'edit',
  copy: 'copy',
  copyHere: 'copy',
  move: 'move',
  rename: 'edit',
  mkdir: 'folderPlus',
  delete: 'trash',
  deletePermanent: 'trash',
  paste: 'paste',
  clipboardCopy: 'copy',
  sortName: 'sort',
  sortExt: 'sort',
  sortTime: 'sort',
  sortSize: 'sort',
  properties: 'info',
  shellMenu: 'windows',
  selectAll: 'check',
  selectMask: 'check',
  drivesLeft: 'drive',
  drivesRight: 'drive',
  toggleTerminal: 'terminal',
  newSession: 'plus',
  toggleAgent: 'agent',
  agentExplainError: 'agent',
  agentNewChat: 'agent',
  commandPalette: 'code',
  settings: 'settings',
  about: 'info',
}

export type ToolbarIcon = { path: string } | { glyph: string }

/** A short -Icon that is not a name: shown as text (one or two characters, an emoji). */
const isGlyph = (s: string): boolean => [...s].length <= 2

/**
 * What a toolbar item shows as its icon: its -Icon (a name or a glyph), else its action's icon, else a
 * generic one for PowerShell (code) and agent prompts (agent); a command name gets the code icon too.
 */
export function toolbarIcon(item: PcToolbarItem): ToolbarIcon {
  const name = item.icon?.trim()
  if (name) {
    const path = TOOLBAR_ICONS[name] ?? TOOLBAR_ICONS[Object.keys(TOOLBAR_ICONS).find((k) => k.toLowerCase() === name.toLowerCase()) ?? '']
    if (path) return { path }
    if (isGlyph(name)) return { glyph: name }
  }
  const byAction = item.action ? ACTION_ICONS[item.action] : undefined
  return { path: TOOLBAR_ICONS[byAction ?? (item.prompt ? 'agent' : 'code')] }
}

/** The state a toolbar button shows (pressed, its icon), from the settings it toggles. */
export type ToolbarState = { showHidden: boolean; agentOpen: boolean }

/**
 * Whether an item's button shows as pressed: the toggles it stands for (hidden items shown, the agent pane
 * open). Null for a button that toggles nothing.
 */
export function toolbarPressed(item: PcToolbarItem, s: ToolbarState): boolean | null {
  if (item.action === 'toggleHidden') return s.showHidden
  if (item.action === 'toggleAgent') return s.agentOpen
  return null
}

/** toolbarIcon, with the hidden toggle's eye struck through while hidden items are not shown. */
export function toolbarIconFor(item: PcToolbarItem, s: ToolbarState): ToolbarIcon {
  if (item.action === 'toggleHidden' && !item.icon?.trim() && !s.showHidden) return { path: TOOLBAR_ICONS.eyeOff }
  return toolbarIcon(item)
}

/** Icons that mark the agent's features: their buttons get the AI colour (pink), so they are easy to find. */
const AI_ICONS = new Set(['agent', 'explain'])

/** Whether a resolved icon is one of the agent's (agent, explain). */
export function isAiIcon(icon: ToolbarIcon): boolean {
  return 'path' in icon && [...AI_ICONS].some((k) => TOOLBAR_ICONS[k] === icon.path)
}

/** The problem with an item's -Icon, for the keys.ps1 errors, or null. */
export function toolbarIconError(item: PcToolbarItem): string | null {
  const name = item.icon?.trim()
  if (!name || isGlyph(name)) return null
  if (Object.keys(TOOLBAR_ICONS).some((k) => k.toLowerCase() === name.toLowerCase())) return null
  return `unknown icon '${name}' (toolbar '${item.title}')`
}

/** Hover text: the title (or the action's description when it says more), the tooltip, and the key. */
export function toolbarTip(item: PcToolbarItem, actionTitle: string | undefined, key: string | undefined): string {
  const head = actionTitle && actionTitle.toLowerCase() !== (item.title ?? '').toLowerCase() ? actionTitle : (item.title ?? '')
  const parts = [head]
  if (item.tooltip) parts.push(item.tooltip)
  return parts.join(' · ') + (key ? ` (${key})` : '')
}

/** Drops separators at the start and end and doubled ones (a removal can leave them). */
export function tidyToolbar(items: readonly PcToolbarItem[]): PcToolbarItem[] {
  const out: PcToolbarItem[] = []
  for (const it of items) {
    if (it.separator && (out.length === 0 || out[out.length - 1].separator)) continue
    out.push(it)
  }
  while (out.length > 0 && out[out.length - 1].separator) out.pop()
  return out
}
