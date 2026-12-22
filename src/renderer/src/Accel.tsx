// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { accelKey, mnemonic } from './lib/accel'

/** A label with its accelerator letter underlined: `<Mn>Find &text</Mn>`, or `<Mn k="o">{label}</Mn>`. */
export function Mn({ children, k }: { children: string; k?: string }): React.JSX.Element {
  const m = mnemonic(children, k)
  // One element: labels and buttons are flex containers whose gap would split the text around the letter.
  if (!m.ch) return <span>{m.before}</span>
  return (
    <span>
      {m.before}
      <u className="accel">{m.ch}</u>
      {m.after}
    </span>
  )
}

/** The accelerator a label declares, for the control's `data-accel`. */
export const accelOf = (label: string, k?: string): string => mnemonic(label, k).key

/**
 * Alt+<letter> in a dialog (its onKeyDown): the enabled control marked `data-accel="<letter>"` inside it is used.
 * A checkbox toggles (focus stays where it is), a button is clicked, an input or select gets the focus.
 * Returns whether the key was handled (then the event is consumed).
 */
export function handleAccel(e: React.KeyboardEvent<HTMLElement>): boolean {
  const k = accelKey(e)
  if (!k) return false
  const el = e.currentTarget.querySelector<HTMLElement>(`[data-accel="${k}"]`)
  if (!el || (el as HTMLInputElement).disabled) return false
  e.preventDefault()
  e.stopPropagation()
  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
    el.click()
    // The toggle may disable the focused field ("Only search in selected…"): the focus then stays in the dialog.
    setTimeout(() => {
      const a = document.activeElement
      if (el.isConnected && (!a || a === document.body || (a as HTMLInputElement).disabled)) el.focus()
    })
  } else if (el instanceof HTMLButtonElement) el.click()
  else {
    el.focus()
    if (el instanceof HTMLInputElement) el.select()
  }
  return true
}
