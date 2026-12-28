// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The keyboard stays in the open popup (#321): Tab goes round within it, and a focus that lands behind it
// (the terminal, the agent's input) comes back.

/** The state's popups: null, or false for the jobs dropdown, while closed. */
export interface PopupState {
  contextMenu: unknown
  dialog: unknown
  goto: unknown
  list: unknown
  jobsOpen: boolean
}

/** The topmost open popup as a selector of its element (each submenu of the item menu is one); null when none is open. */
export function popupSelector(s: PopupState): string | null {
  if (s.contextMenu !== null) return '.ctx-menu'
  if (s.dialog !== null) return '.overlay > .dialog'
  if (s.goto !== null || s.list !== null) return '.list-popup'
  return s.jobsOpen ? '.jobs-menu' : null
}

export const popupOpen = (s: PopupState): boolean => popupSelector(s) !== null

/**
 * Where Tab goes when it would leave the popup: its other end. Null when a stop follows in that direction, which
 * the browser then moves to itself. `stops` are in document order; `side` tells where a stop is relative to the
 * focused element (< 0 before, > 0 after, 0 itself), and is null when the focus is not in the popup.
 */
export function wrapStop<T>(stops: readonly T[], back: boolean, side: ((stop: T) => number) | null): T | null {
  if (side && stops.some((x) => (back ? side(x) < 0 : side(x) > 0))) return null
  return stops[back ? stops.length - 1 : 0] ?? null
}

/**
 * Whether the panels take the focus when nothing else owns the keyboard: not from their own text fields (rename,
 * quick filter). A menu entry that opens one closes the menu in the same render, so the field already has the
 * focus then, and leaving the rename field cancels it (#357).
 */
export function panelsTakeFocus(panels: Pick<Element, 'contains'>, active: Element | null): boolean {
  return !(active?.matches('input') && panels.contains(active))
}

const STOPS = 'a[href], button, input, select, textarea, summary, iframe, audio[controls], video[controls], [tabindex]'

/** What Tab stops at in the popup. Of a radio group only the checked button is a stop, as in the browser. */
function tabStops(root: Element): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(STOPS)].filter((el) => {
    if (el.tabIndex < 0 || el.matches(':disabled') || !el.checkVisibility({ visibilityProperty: true })) return false
    if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || el.checked || !el.name) return true
    return !root.querySelector(`input[type="radio"][name="${CSS.escape(el.name)}"]:checked`)
  })
}

/** Keeps the focus in the topmost popup while one is open; returns the function that stops it. */
export function trapFocus(state: () => PopupState): () => void {
  /** What last had the focus in a popup: a focus that got out returns there. */
  let last: HTMLElement | null = null

  const popup = (): { selector: string; root: HTMLElement } | null => {
    const selector = popupSelector(state())
    // Not rendered yet (the state changes first): it takes the focus itself when it is.
    const root = selector ? [...document.querySelectorAll<HTMLElement>(selector)].at(-1) : undefined
    return selector && root ? { selector, root } : null
  }
  /** A popup without tab stops has its keys on its own element or on one in it (`tabIndex={-1}`). */
  const keyElement = (root: HTMLElement): HTMLElement | null =>
    root.matches('[tabindex]') ? root : (tabStops(root)[0] ?? root.querySelector<HTMLElement>('[tabindex]'))

  const onFocusIn = (e: FocusEvent): void => {
    const p = popup()
    if (!p || !(e.target instanceof HTMLElement)) return
    if (e.target.closest(p.selector)) last = e.target
    else (last?.isConnected && last.closest(p.selector) ? last : keyElement(p.root))?.focus()
  }

  // In the capture phase, since popups stop their keys from bubbling. The popup still gets the key (a
  // dropdown closes on Tab); Ctrl+Tab and the like are its own.
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey) return
    const p = popup()
    if (!p) return
    const active = document.activeElement
    const inside = active !== null && active.closest(p.selector) !== null
    const stops = tabStops(p.root)
    const side = (x: HTMLElement): number => {
      const pos = active!.compareDocumentPosition(x)
      return pos & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : pos & Node.DOCUMENT_POSITION_PRECEDING ? -1 : 0
    }
    const to = wrapStop(stops, e.shiftKey, inside ? side : null)
    if (to) to.focus()
    else if (stops.length > 0) return
    else if (!inside) keyElement(p.root)?.focus()
    e.preventDefault()
  }

  window.addEventListener('focusin', onFocusIn)
  window.addEventListener('keydown', onKeyDown, true)
  return () => {
    window.removeEventListener('focusin', onFocusIn)
    window.removeEventListener('keydown', onKeyDown, true)
  }
}
