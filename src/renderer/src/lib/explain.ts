// The explain viewer (#174, docs/design/specs/2026-12-18-explain-viewer-design.md): the facts of a `describe`
// reply as the dialog shows them. Pure, unit-tested.
import type { Described, FactRow } from '@shared/protocol'
import { cameraText, dimensionsText, infoFields } from './exif'
import { RAW_EXTENSIONS } from '@shared/media'
import { formatBytes, formatTime, splitPath } from './entries'

/** A row as shown: grouped under a section heading (File, Image, Camera). */
export interface ExplainRow {
  section: string
  label: string
  value: string
  /** A web link for the value (GPS: a map). */
  href?: string
}

/** One target of the explain dialog: its path and, once the bridge answered, its facts or the error. */
export interface ExplainItem {
  path: string
  /** The panel's (or list's) provider: FileSystem, Archive, a plugin drive's… */
  provider: string
  described: Described | null
  error: string | null
}

export interface RowFormat {
  bytes: (n: number) => string
  time: (ms: number) => string
}

const FORMAT: RowFormat = { bytes: formatBytes, time: formatTime }

/** A row's value: its text, or its bytes / time formatted. */
export function rowValue(r: FactRow, fmt: RowFormat = FORMAT): string {
  if (r.bytes !== undefined) return r.bytes < 1024 ? `${r.bytes.toLocaleString()} bytes` : `${fmt.bytes(r.bytes)} (${r.bytes.toLocaleString()} bytes)`
  if (r.time !== undefined) return fmt.time(r.time)
  return r.value
}

/** The image fields the generic rows already have (size, modified) or name otherwise (format). */
const IMAGE_DUPLICATES = new Set(['Format', 'File size', 'Modified'])

const isRaw = (path: string): boolean => {
  const ext = /\.([^.\\/]+)$/.exec(path)?.[1]?.toLowerCase() ?? ''
  return (RAW_EXTENSIONS as readonly string[]).includes(ext)
}

/** The facts table: the bridge's rows under "File" (or the kind's heading), then a photo's under Image and Camera. */
export function explainRows(d: Described, fmt: RowFormat = FORMAT): ExplainRow[] {
  const first = d.kind === 'folder' ? 'Folder' : d.kind === 'item' ? 'Item' : 'File'
  const rows: ExplainRow[] = d.facts.rows.map((r) => ({ section: first, label: r.label, value: rowValue(r, fmt) }))
  if (d.image) {
    for (const f of infoFields(d.image, d.path, isRaw(d.path))) {
      if (f.section === 'File' && IMAGE_DUPLICATES.has(f.label)) continue
      rows.push({ section: f.section === 'File' ? 'Image' : f.section, label: f.label, value: f.value, ...(f.href ? { href: f.href } : {}) })
    }
  }
  return rows
}

/** The one-line summary: a photo's dimensions, camera and date when there are any, else the bridge's. */
export function explainSummary(d: Described): string {
  const i = d.image
  if (!i) return d.facts.summary
  const w = i.pixelWidth ?? i.width
  const h = i.pixelHeight ?? i.height
  const parts = [
    d.facts.summary,
    w && h ? dimensionsText(w, h) : '',
    cameraText(i.make, i.model),
    i.date ? i.date.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3').slice(0, 16) : '',
  ]
  return parts.filter(Boolean).join(' · ')
}

/** The dialog's title: the path for one target; "N items in <folder>" (or "N items") for several. */
export function explainTitle(paths: string[]): string {
  if (paths.length === 1) return paths[0]
  const dirs = new Set(paths.map((p) => splitPath(p)[0].toLowerCase()))
  const dir = dirs.size === 1 ? splitPath(paths[0])[0] : ''
  return dir ? `${paths.length} items in ${dir}` : `${paths.length} items`
}

/** The heading of one target in a dialog with several: its name. */
export function itemName(path: string): string {
  return splitPath(path)[1] || path
}

/** At most this many describe requests are in flight at once. */
export const DESCRIBE_PARALLEL = 4

/** The excerpt asked for with the facts (agent.explainMaxBytes once the model run comes, #174 PR 2). */
export const EXPLAIN_MAX_BYTES = 65_536

/**
 * Runs `task` for every index, at most `limit` at a time, in order of index. Resolves when all have settled; a
 * task's failure is its own (the caller records it).
 */
export async function inBatches(count: number, limit: number, task: (i: number) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < count) {
      const i = next++
      await task(i).catch(() => undefined)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, count) }, worker))
}
