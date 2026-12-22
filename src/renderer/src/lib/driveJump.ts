// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

/**
 * Keys in the drive menu (Alt+F1/F2). Pure.
 *
 * - A plain letter that is a disk's letter opens that disk at once (Total Commander's jump).
 * - Any other first key, or Shift+letter, starts typing a drive's name. Typing matches only the drives that are
 *   no disks (`Alias`, `Az`, `Cert`, `Env`…), against `name:`, so a colon ends a name (`az:` is Az even with
 *   AzS3). The drive opens as soon as it is the only match; until then the cursor is on the first one.
 */

export interface JumpTarget {
  /** The drive's name, without the colon. */
  name: string
  /** A single-letter FileSystem drive: its letter opens it at once. */
  disk: boolean
}

export interface JumpState {
  /** What has been typed of a name ('' when not typing). */
  typed: string
  /** The target to open now, else null. */
  open: number | null
  /** Where the cursor goes, else null (leave it). */
  cursor: number | null
}

/** A drive menu row's target: disks are FileSystem drives with a one-letter name. */
export function jumpTarget(d: { name: string; provider: string }): JumpTarget {
  return { name: d.name, disk: d.provider === 'FileSystem' && /^[a-z]$/i.test(d.name) }
}

const named = (t: JumpTarget): string => `${t.name}:`.toLowerCase()

/** The targets that are no disks and whose `name:` starts with `typed`. */
export function jumpMatches(targets: readonly (JumpTarget | undefined)[], typed: string): number[] {
  const p = typed.toLowerCase()
  const out: number[] = []
  targets.forEach((t, i) => {
    if (t && !t.disk && named(t).startsWith(p)) out.push(i)
  })
  return out
}

/**
 * A key pressed in the drive menu: `key` is one character (KeyboardEvent.key), `shift` whether Shift was held.
 * A key that matches nothing is ignored (the state stays).
 */
export function jumpKey(targets: readonly (JumpTarget | undefined)[], typed: string, key: string, shift: boolean): JumpState {
  const k = key.toLowerCase()
  if (!typed && !shift) {
    const disk = targets.findIndex((t) => t?.disk && t.name.toLowerCase() === k)
    if (disk >= 0) return { typed: '', open: disk, cursor: disk }
  }
  const next = typed + k
  const hits = jumpMatches(targets, next)
  if (hits.length === 0) return { typed, open: null, cursor: null }
  if (hits.length === 1) return { typed: '', open: hits[0], cursor: hits[0] }
  return { typed: next, open: null, cursor: hits[0] }
}

/** Backspace while typing: one letter less; the cursor on the first match left, if any. */
export function jumpBack(targets: readonly (JumpTarget | undefined)[], typed: string): JumpState {
  const next = typed.slice(0, -1)
  return { typed: next, open: null, cursor: next ? (jumpMatches(targets, next)[0] ?? null) : null }
}

/**
 * The shortest keys that open each target, as shown in the menu: a disk's letter; `⇧` before a name whose first
 * letter is also a disk's (`⇧e` for Env with an E: disk); '' for a row with no target.
 */
export function jumpKeys(targets: readonly (JumpTarget | undefined)[]): string[] {
  const disks = new Set(targets.filter((t) => t?.disk).map((t) => t!.name.toLowerCase()))
  return targets.map((t, i) => {
    if (!t) return ''
    if (t.disk) return t.name.toLowerCase()
    const full = named(t)
    let n = 1
    while (n < full.length && jumpMatches(targets, full.slice(0, n)).some((j) => j !== i)) n++
    return (disks.has(full[0]) ? '⇧' : '') + full.slice(0, n)
  })
}
