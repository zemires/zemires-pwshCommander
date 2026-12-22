// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Dialog accelerators: Alt+<letter> acts on the control whose label has that letter underlined, as in Windows.
import type { KeyLike } from './keys'

export interface Mnemonic {
  before: string
  ch: string
  after: string
  /** Lower-case letter or digit; '' when the label has none. */
  key: string
}

/**
 * Splits a label at its mnemonic: the character after `&` ("Find &text"; "&&" is a literal &), or else the
 * first occurrence of `key` (case-insensitive). Without either the whole label is `before`.
 */
export function mnemonic(label: string, key?: string): Mnemonic {
  for (let i = 0; i < label.length - 1; i++) {
    if (label[i] !== '&') continue
    if (label[i + 1] === '&') {
      i++
      continue
    }
    const plain = (s: string): string => s.replaceAll('&&', '&')
    return { before: plain(label.slice(0, i)), ch: label[i + 1], after: plain(label.slice(i + 2)), key: label[i + 1].toLowerCase() }
  }
  const text = label.replaceAll('&&', '&')
  const at = key ? text.toLowerCase().indexOf(key.toLowerCase()) : -1
  if (at < 0) return { before: text, ch: '', after: '', key: key?.toLowerCase() ?? '' }
  return { before: text.slice(0, at), ch: text[at], after: text.slice(at + 1), key: key!.toLowerCase() }
}

/**
 * The accelerator an Alt+<key> press asks for (lower case), or null. Ctrl+Alt is AltGr, so it is not one.
 * The character comes from the layout (`key`), or from the physical key when Alt yields none.
 */
export function accelKey(e: KeyLike): string | null {
  if (!e.altKey || e.ctrlKey || e.metaKey) return null
  if (/^[a-z0-9]$/i.test(e.key)) return e.key.toLowerCase()
  const m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(e.code)
  return m ? (m[1] ?? m[2]).toLowerCase() : null
}
