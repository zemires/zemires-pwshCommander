// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The columns a panel's normal view shows (#198): the stored layout (config.columns) merged with what the
// listing has. The header, the rows and the grid tracks (lib/layout.ts) all follow this one list.

import { COLUMN_LIMITS, type ColumnEntry, type ColumnId, type ColumnLayout } from '@shared/columns'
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

/** The built-in columns' headers. */
export const COLUMN_LABELS: Readonly<Record<string, string>> = { name: 'Name', ext: 'Ext', size: 'Size', time: 'Date', attr: 'Attr' }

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

/** The layout with a column's width changed (undefined: back to its default). It holds every column: one that named only this column would move it. */
export function withColumnWidth(layout: ColumnLayout | undefined, extra: readonly PluginColumn[], id: ColumnId, width: number | undefined): ColumnLayout {
  return wholeLayout(layout, extra).map((c) => (c.id !== id ? c : width === undefined ? without(c, 'width') : { ...c, width }))
}

/** The layout with a column moved right after another one ('name': to the front). Name stays first. */
export function withColumnAfter(layout: ColumnLayout | undefined, extra: readonly PluginColumn[], id: ColumnId, after: ColumnId): ColumnLayout {
  const all = wholeLayout(layout, extra)
  const moved = all.find((c) => c.id === id)
  if (!moved || id === 'name' || id === after) return all
  return all.filter((c) => c !== moved).flatMap((c) => (c.id === after ? [c, moved] : [c]))
}

function without(c: ColumnEntry, key: 'width' | 'hidden'): ColumnEntry {
  const rest = { ...c }
  delete rest[key]
  return rest
}

/** The layout with a column shown or hidden, at its place and with its width. Name always shows. */
export function showColumn(layout: ColumnLayout | undefined, extra: readonly PluginColumn[], id: ColumnId, shown: boolean): ColumnLayout {
  return wholeLayout(layout, extra).map((c) => {
    if (c.id !== id || id === 'name') return c
    return shown ? without(c, 'hidden') : { ...c, hidden: true }
  })
}

/** The layout with every column at its default width; the order and what is hidden stay. */
export function resetColumnWidths(layout: ColumnLayout | undefined, extra: readonly PluginColumn[]): ColumnLayout {
  return wholeLayout(layout, extra).map((c) => without(c, 'width'))
}

/** The layout in the default order (plugin columns this folder does not have after its own); widths and what is hidden stay. */
export function resetColumnOrder(layout: ColumnLayout | undefined, extra: readonly PluginColumn[]): ColumnLayout {
  const all = wholeLayout(layout, extra)
  const own = extra.map((c) => `plugin:${c.name}`)
  const others = all.map((c) => c.id).filter((id) => id.startsWith('plugin:') && !own.includes(id))
  return ['name', 'ext', ...own, ...others, 'size', 'time', 'attr'].flatMap((id) => all.find((c) => c.id === id) ?? [])
}

/** Nothing set and in the default order: such a layout need not be stored. */
export function isDefaultLayout(layout: ColumnLayout, extra: readonly PluginColumn[]): boolean {
  const order = resetColumnOrder(layout, extra)
  return layout.every((c, i) => c.width === undefined && !c.hidden && c.id === order[i].id)
}

/** The columns the header menu shows and hides: this folder's, after Name, without those nothing here fills. */
export function columnChoices(layout: ColumnLayout | undefined, extra: readonly PluginColumn[], hide = ''): { id: ColumnId; label: string; shown: boolean }[] {
  const all = wholeLayout(layout, extra)
  return panelColumns(all.map((c) => without(c, 'hidden')), extra, hide)
    .slice(1)
    .map(({ id, def }) => ({ id, label: def?.name ?? COLUMN_LABELS[id], shown: !all.find((c) => c.id === id)?.hidden }))
}

/** The layout with a column one place further among the choices (hide as there); undefined: it is at the end. */
export function columnStep(layout: ColumnLayout | undefined, extra: readonly PluginColumn[], id: ColumnId, delta: 1 | -1, hide = ''): ColumnLayout | undefined {
  const ids = ['name', ...columnChoices(layout, extra, hide).map((c) => c.id)]
  const i = ids.indexOf(id)
  const after = delta === 1 ? ids[i + 1] : ids[i - 2]
  return i < 1 || after === undefined ? undefined : withColumnAfter(layout, extra, id, after)
}

/** A width as typed: undefined for none (the default), null when it is not a number; kept within the limits. */
export function parseWidth(text: string): number | undefined | null {
  const t = text.trim().replace(',', '.')
  if (t === '') return undefined
  if (!/^\d+(\.\d*)?$/.test(t)) return null
  const [lo, hi] = COLUMN_LIMITS.width
  return Math.min(hi, Math.max(lo, Number(t)))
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
  return longestTexts(entries.filter((e) => e !== UP).map(text))
}

/** The texts to measure of all a column shows: each once, the longest first and at most FIT_TEXTS. */
export function longestTexts(all: readonly string[]): string[] {
  const texts = new Set(all)
  texts.delete('')
  return [...texts].sort((x, y) => y.length - x.length).slice(0, FIT_TEXTS)
}

/** Without the built-in columns named by letter; the same array when that leaves out none (memoized rows compare it). */
export function withoutColumns(cols: PanelColumn[], letters: string): PanelColumn[] {
  const out = cols.filter((c) => !(c.id in LETTERS && letters.includes(LETTERS[c.id])))
  return out.length === cols.length ? cols : out
}
