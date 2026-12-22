// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The list of a Combo (a text field with a themed dropdown, in place of <datalist>): opened by its button or
// Alt+Down it shows every option; while the user types it shows those containing the text, the ones starting
// with it first. A datalist only ever showed the options matching the field's current value.

/** The options to show: all of them unless `typed`, else the matches of `text` (case-insensitive). */
export function comboOptions(options: readonly string[], text: string, typed: boolean): string[] {
  const all = [...new Set(options)]
  const t = text.trim().toLowerCase()
  if (!typed || !t) return all
  const starts: string[] = []
  const inside: string[] = []
  for (const o of all) {
    const l = o.toLowerCase()
    if (l.startsWith(t)) starts.push(o)
    else if (l.includes(t)) inside.push(o)
  }
  return [...starts, ...inside]
}

/** Where the highlight starts: the option equal to the text (case-insensitive), else the first; -1 for none. */
export function comboStart(shown: readonly string[], text: string): number {
  if (!shown.length) return -1
  const i = shown.findIndex((o) => o.toLowerCase() === text.trim().toLowerCase())
  return i < 0 ? 0 : i
}
