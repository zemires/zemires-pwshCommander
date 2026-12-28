// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The columns a panel's normal view shows (#198): the stored layout (config.columns) merged with what the
// listing has. The header, the rows and the grid tracks (lib/layout.ts) all follow this one list.

import type { ColumnId, ColumnLayout } from '@shared/columns'
import type { PcDriveInfo, PluginColumn } from '@shared/protocol'

export interface PanelColumn {
  id: ColumnId
  /** A plugin column: its index in the listing's columns, and so in Entry.c; -1 for a built-in one. */
  plugin: number
  /** The plugin column itself. */
  def?: PluginColumn
  /** The user's width in characters; none: the default. */
  width?: number
}

/** The built-in columns after Name as letters: how `emptyColumns` and `narrowColumns` name the ones to leave out. */
const LETTERS: Readonly<Record<string, string>> = { ext: 'e', size: 's', time: 't', attr: 'a' }

/** A panel's key in config.columns: the provider, a plugin drive by name (all are PcScript), archives as folders. */
export function layoutKey(p: { provider: string; pcDrive: PcDriveInfo | null }): string {
  if (p.pcDrive) return `${p.provider}:${p.pcDrive.name}`
  return p.provider === 'Archive' ? 'FileSystem' : p.provider
}

/**
 * The columns to show, in order. Name is always first. Columns the layout does not have go to their default place
 * (plugin columns after Ext); stored ones the folder does not have are skipped (the layout keeps them).
 * hide: built-in columns nothing here fills (`emptyColumns`).
 */
export function panelColumns(layout: ColumnLayout | undefined, extra: readonly PluginColumn[], hide = ''): PanelColumn[] {
  const plugins: PanelColumn[] = extra.map((def, plugin) => ({ id: `plugin:${def.name}`, plugin, def }))
  const builtin = (id: string): PanelColumn => ({ id, plugin: -1 })
  const defaults = [builtin('name'), builtin('ext'), ...plugins, builtin('size'), builtin('time'), builtin('attr')]
  const stored = new Map((layout ?? []).map((c) => [c.id, c]))

  const out = [defaults[0]]
  for (const { id, width } of layout ?? []) {
    const c = id === 'name' ? undefined : defaults.find((d) => d.id === id)
    if (c) out.push(width === undefined ? c : { ...c, width })
  }
  // The rest, each after the one before it by default; plugin columns after Ext and those just put there.
  let before = 'name'
  let lastPlugin = 'ext'
  for (const c of defaults.slice(1)) {
    if (!stored.has(c.id)) {
      out.splice(out.findIndex((x) => x.id === (c.def ? lastPlugin : before)) + 1, 0, c)
      if (c.def) lastPlugin = c.id
    }
    before = c.id
  }
  return withoutColumns(
    out.filter((c) => !stored.get(c.id)?.hidden),
    hide,
  )
}

/** Without the built-in columns named by letter; the same array when that leaves out none (memoized rows compare it). */
export function withoutColumns(cols: PanelColumn[], letters: string): PanelColumn[] {
  const out = cols.filter((c) => !(c.id in LETTERS && letters.includes(LETTERS[c.id])))
  return out.length === cols.length ? cols : out
}
