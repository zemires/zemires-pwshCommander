// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { samePath } from './entries'

/**
 * A terminal tab's title: the session's location, with the home folder as "~" and no trailing
 * separator (except on a root). "pwsh" until the session has said where it is.
 */
/** A terminal tab's label: the title it was opened with (New-PcSession -Title), else its location. */
export function tabTitle(s: { title?: string; location: string }, home: string): string {
  return s.title || sessionLabel(s.location, home)
}

export function sessionLabel(location: string, home: string): string {
  if (!location) return 'pwsh'
  let loc = location
  if (loc.length > 3 && /[\\/]$/.test(loc) && !/^[^\\/]*:[\\/]$/.test(loc)) loc = loc.slice(0, -1)
  if (home) {
    if (samePath(loc, home)) return '~'
    const h = home.replace(/[\\/]$/, '')
    if (loc.length > h.length && /[\\/]/.test(loc[h.length]) && samePath(loc.slice(0, h.length), h)) return '~' + loc.slice(h.length)
  }
  return loc
}

export type TitleSource = { focus: string; panelPath: string; sessionLocation: string; listTitle: string | null }

/**
 * What the title bar names: the list popup's title while it is open, the active session's location while
 * the terminal has focus, else the active panel's folder, as a full path; '' while there is none yet.
 */
export function titleLocation(t: TitleSource): string {
  if (t.listTitle) return t.listTitle
  return (t.focus === 'terminal' && t.sessionLocation) || t.panelPath || t.sessionLocation
}

/** The window's title (taskbar, Alt+Tab, Task Manager): "<location> - pwshCommander", or the name alone. */
export function windowTitle(t: TitleSource): string {
  const loc = titleLocation(t)
  return loc ? `${loc} - pwshCommander` : 'pwshCommander'
}
