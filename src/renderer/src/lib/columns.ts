// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The columns a panel's normal view shows (#198): the stored layout (config.columns) merged with what the
// listing has. The header, the rows and the grid tracks (lib/layout.ts) all follow this one list.

import type { ColumnEntry, ColumnId, ColumnLayout } from '@shared/columns'
import type { Entry, PcDriveInfo, PluginColumn } from '@shared/protocol'
import { formatSize, formatTime, splitExt, UP } from './entries'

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
 * The whole layout: the stored one with the columns it does not have at their default place (plugin columns after
 * Ext). Name is always first. Stored columns that this folder does not have stay in it.
 */
function wholeLayout(layout: ColumnLayout | undefined, extra: readonly PluginColumn[]): ColumnLayout {
  const out: ColumnEntry[] = [{ id: 'name' }, ...(layout ?? []).filter((c) => c.id !== 'name')]
  const put = (id: string, after: string): void => {
    if (!out.some((c) => c.id === id)) out.splice(out.findIndex((c) => c.id === after) + 1, 0, { id })
  }
  put('ext', 'name')
  let last = 'ext'
  for (const { name } of extra) {
    const id = `plugin:${name}`
    if (out.some((c) => c.id === id)) continue
    put(id, last)
    last = id
  }
  // By default Size follows the last plugin column, wherever that is.
  put('size', extra.length ? `plugin:${extra[extra.length - 1].name}` : 'ext')
  put('time', 'size')
  put('attr', 'time')
  return out
}

/**
 * The columns to show, in order: the layout's, without the hidden ones and those the folder does not have.
 * hide: built-in columns nothing here fills (`emptyColumns`).
 */
export function panelColumns(layout: ColumnLayout | undefined, extra: readonly PluginColumn[], hide = ''): PanelColumn[] {
  const plugins = new Map(extra.map((def, plugin) => [`plugin:${def.name}`, { plugin, def }]))
  const cols = wholeLayout(layout, extra)
    .filter((c) => !c.hidden && (!c.id.startsWith('plugin:') || plugins.has(c.id)))
    .map(({ id, width }): PanelColumn => ({ id, plugin: -1, ...plugins.get(id), ...(width === undefined ? {} : { width }) }))
  return withoutColumns(cols, hide)
}

/** The layout with a column's width changed. It holds every column: one that named only this column would move it. */
export function withColumnWidth(layout: ColumnLayout | undefined, extra: readonly PluginColumn[], id: ColumnId, width: number): ColumnLayout {
  return wholeLayout(layout, extra).map((c) => (c.id === id ? { ...c, width } : c))
}

/** How many of a column's texts are measured to fit it. */
const FIT_TEXTS = 300

/** The texts a column (not Name) shows, each once, the longest first and at most FIT_TEXTS: what it is fitted to. */
export function columnTexts(c: PanelColumn, entries: readonly Entry[], dirSize: (e: Entry) => number | null | undefined): string[] {
  const text = (e: Entry): string => {
    if (c.def) return e.c?.[c.plugin] ?? ''
    if (c.id === 'ext') return splitExt(e)[1]
    if (c.id === 'time') return formatTime(e.m)
    if (c.id === 'attr') return e.a.replace('a', '')
    if (!e.d) return formatSize(e.s)
    const size = dirSize(e)
    return size === undefined ? '<DIR>' : size === null ? '…' : formatSize(size)
  }
  const texts = new Set(entries.filter((e) => e !== UP).map(text))
  texts.delete('')
  return [...texts].sort((x, y) => y.length - x.length).slice(0, FIT_TEXTS)
}

/** Without the built-in columns named by letter; the same array when that leaves out none (memoized rows compare it). */
export function withoutColumns(cols: PanelColumn[], letters: string): PanelColumn[] {
  const out = cols.filter((c) => !(c.id in LETTERS && letters.includes(LETTERS[c.id])))
  return out.length === cols.length ? cols : out
}
