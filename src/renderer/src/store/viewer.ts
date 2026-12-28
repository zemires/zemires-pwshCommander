// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { viewerMedia } from '@shared/media'
import type { GalleryContent, ViewerContent } from '@shared/ipc'
import type { Entry, PcMenuItem, ViewEvent } from '@shared/protocol'
import { loadViewer, mediaArgs, type ViewerRequest, type ViewMode } from '@shared/viewer'
import { folderOf, joinPath, samePath, sortEntries, UP } from '../lib/entries'
import { hasBytes } from '../lib/hex'
import { fullPath } from '../lib/goto'
import { keyHints } from '../lib/keys'
import { menuFor } from '../lib/menu'
import { commandFor } from '../lib/scope'
import { viewedEntryIn, viewerMenuNodes, viewerRunKind } from '../lib/viewerMenu'
import type { ContextMenuItem, ViewerDialog } from './types'
import type { Store } from './index'

/** The F3 viewer: text, images, video and audio, in a dialog or in a window of its own. */

/** The bridge's read, readRange and media ops, through the active session. */
export const viewerRequest: ViewerRequest = (op, args) => window.pc.request(op, args)
/** F3: the cursor file as text, or as an image, video or audio player. Alt+F3 (`inWindow`): in its own window. */
export function viewItem(this: Store, inWindow = false): void {
  const p = this.panel()
  const e = this.cursorEntry()
  if (!e || e === UP) return
  // A plugin drive's folder has properties to show too (a process with children in Proc:). Its -Read gives the
  // text when the plugin has one, else the bridge shows the item's properties.
  if (e.d && !p.pcDrive) return void this.viewFolder(joinPath(p.path, e.n), inWindow)
  if (p.provider === 'FileSystem' && !p.pcDrive && !p.content) this.noteOpened(joinPath(p.path, e.n))
  this.viewPath(joinPath(p.path, e.n), p.provider, e.s, undefined, inWindow, p.content)
}

/**
 * F3 / Alt+F3 on a folder (#163): its files as a gallery, in the viewer dialog or a window of its own; subfolders
 * are left out and it never navigates. Sorted and filtered for hidden items like the active panel; the thumbnail
 * size is that panel's.
 */
export async function viewFolder(this: Store, path: string, inWindow = false): Promise<void> {
  const p = this.panel()
  let l
  try {
    l = await window.pc.request('list', { path, format: false })
  } catch (err) {
    return this.flash(`Cannot view ${path}: ${(err as Error).message}`)
  }
  const files = sortEntries(l.items, p.sort, this.state.showHidden).filter((e) => !e.d)
  if (files.length === 0) return this.flash(`No files in ${l.path}`)
  const gallery: GalleryContent = { path: l.path, provider: l.provider, items: files.map(({ n, s, m }) => ({ n, s, m })), size: p.thumbSize }
  const content = l.content === true
  if (inWindow) return this.openViewerWindow({ title: l.path, provider: l.provider, content, head: null, media: null, find: '', gallery })
  this.openDialog({ kind: 'gallery', title: l.path, gallery, content })
}

/** The gallery dialog's detach button (Alt+F3 there): the same folder in a window of its own, at its size. */
export function detachGallery(this: Store, size: number): void {
  const d = this.state.dialog
  if (d?.kind !== 'gallery') return
  this.openDialog(null)
  this.openViewerWindow({ title: d.title, provider: d.gallery.provider, content: d.content, head: null, media: null, find: '', gallery: { ...d.gallery, size } })
}

/**
 * The viewer for a path: provider FileSystem, Archive (a zip entry's virtual path) or another provider's.
 * `find` is what the text find box starts with. With `inWindow` no dialog opens: once the content is read
 * (or the media extracted/decoded), it opens in a window of its own. Every open reads the file as it is now
 * (`loadViewer`: media get a new URL version, so Chromium does not show an image as it was viewed before).
 * `content`: the path is in a content store (Az:…), whose images, video and audio the bridge downloads first.
 * `line`: where text opens.
 */
export function viewPath(this: Store, path: string, provider: string, size: number, find?: string, inWindow = false, content = false, line?: number): void {
  const load = loadViewer(viewerRequest, path, provider, size, content)
  const settled = (): void => this.refreshViewedFolder(path)
  void load.then(settled, settled)
  if (inWindow) {
    load.then(
      ({ head, media }) => {
        // A binary file opens in the hex view (#164) where its bytes can be read; elsewhere there is nothing to show.
        if (head?.binary && !hasBytes(provider, content)) this.flash('Binary file: use F4 or Enter to open it with another program')
        else this.openViewerWindow({ title: path, provider, content, head, media, find: find ?? '', line })
      },
      (err: Error) => this.flash(`Cannot view ${path}: ${err.message}`),
    )
    return
  }
  const type = viewerMedia(path, provider, content)?.type
  const kind = type?.kind
  this.openDialog({ kind: 'viewer', title: path, head: null, error: null, find, line, provider, content, ...(kind ? { media: { kind, url: null, size } } : {}) })
  this.showViewerLoad(load, find)
  // Flipping through a card of raws: the next one's preview is extracted meanwhile, so PgDn shows a cached file.
  if (type?.raw) void load.then(() => this.prefetchRaw(), () => undefined)
}

/**
 * A link of a Markdown document to another Markdown file: that file in a window of its own, at `anchor`. The document
 * stays; what goes wrong is shown there (the promise rejects), since a dialog covers the panels' messages.
 */
export async function viewLinked(this: Store, path: string, provider: string, content = false, anchor = ''): Promise<void> {
  const { head } = await loadViewer(viewerRequest, path, provider, 0, content)
  if (!head || head.binary) throw new Error('not a text file')
  this.openViewerWindow({ title: path, provider, content, head, media: null, find: '', anchor })
}

/**
 * The next file after the viewed one, in the last step's direction (the panel's or the list popup's order):
 * when it is a camera raw, its preview is extracted in the background (#166). At most one at a time; none once
 * the viewer has closed.
 */
export function prefetchRaw(this: Store): void {
  if (this.rawPrefetch || this.state.dialog?.kind !== 'viewer') return
  const next = this.nextViewable(this.viewDirection)
  if (!next) return
  const m = viewerMedia(next.path, next.provider, next.content)
  if (!m?.type.raw) return
  this.rawPrefetch = next.path
  viewerRequest('media', mediaArgs(next.path, m.type))
    .catch(() => undefined)
    .finally(() => (this.rawPrefetch = null))
}

/**
 * Reading a file can change it in its folder: a cloud provider downloads an online-only file (#29), so a plugin
 * column showing its state is stale. After a view reads a file, and when the viewer closes (a large file or a video
 * may finish downloading later), the file-system panels showing its folder that have plugin columns re-list,
 * keeping cursor and selection. Panels without plugin columns show nothing that changes, so they are left alone.
 */
export function refreshViewedFolder(this: Store, path: string): void {
  const dir = folderOf(path)
  if (!dir) return
  for (const side of ['left', 'right'] as const) {
    const p = this.state[side]
    if (p.provider !== 'FileSystem' || p.columns.length === 0 || p.loading || p.renaming || !samePath(p.path, dir)) continue
    void this.reload(side)
  }
}

/** The file PgUp/PgDn would view next, without moving there. */
export function nextViewable(this: Store, delta: 1 | -1): { path: string; provider: string; content: boolean } | null {
  const g = this.state.goto
  if (g) {
    const it = g.items[g.cursor + delta]
    return g.place && it ? { path: fullPath(g.place.root, it), provider: 'FileSystem', content: false } : null
  }
  const l = this.state.list
  if (l) {
    for (let i = l.cursor + delta; i >= 0 && i < l.items.length; i += delta) {
      const it = l.items[i]
      if (!it.d && it.p) return { path: it.p, provider: l.provider, content: false }
    }
    return null
  }
  const p = this.panel()
  for (let i = p.cursor + delta; i >= 0 && i < p.entries.length; i += delta) {
    const e = p.entries[i]
    if (e !== UP && !e.d) return { path: joinPath(p.path, e.n), provider: p.provider, content: p.content }
  }
  return null
}

/**
 * The viewer's refresh button (F5): reads the file again. The old content stays until the new one is there;
 * the find box keeps its text.
 */
export function reloadViewer(this: Store, find: string): void {
  const d = this.state.dialog
  if (d?.kind !== 'viewer' || !d.provider) return
  this.showViewerLoad(loadViewer(viewerRequest, d.title, d.provider, d.media?.size ?? 0, d.content), find)
}

/** Puts a viewer load into the open viewer dialog, unless it closed or another file is being viewed since. */
export function showViewerLoad(this: Store, load: Promise<Awaited<ReturnType<typeof loadViewer>>>, find?: string): void {
  const token = ++this.viewToken
  const show = (patch: Partial<ViewerDialog>): void => {
    const d = this.state.dialog
    if (token === this.viewToken && d?.kind === 'viewer') this.openDialog({ ...d, find, ...patch })
  }
  load.then(
    ({ head, media }) => show({ head, error: null, ...(media ? { media } : {}) }),
    (err: Error) => show({ error: err.message }),
  )
}

/** Opens viewer content in a window of its own (src-tauri/src/viewer.rs), with the app's syntax colours. */
export function openViewerWindow(this: Store, c: Pick<ViewerContent, 'title' | 'provider' | 'content' | 'head' | 'media' | 'find' | 'gallery' | 'mode' | 'askMore' | 'anchor' | 'line'>): void {
  const content: ViewerContent = { ...c, theme: this.state.config.appTheme, syntax: this.state.config.syntaxTheme, psColors: this.state.psColors }
  window.pc.openViewerWindow(content).catch((err: Error) => this.flash(`Cannot open the viewer window: ${err.message}`))
}

/**
 * The viewer's detach button (Alt+F3 in the viewer): its content, with the find box's text and the mode it is shown
 * in (text or hex, #164), opens in a window of its own and the dialog closes. Only once the content is there (text
 * read, media URL known).
 */
export function detachViewer(this: Store, find: string, mode: ViewMode = 'text'): void {
  const d = this.state.dialog
  if (d?.kind !== 'viewer' || d.error) return
  const media = d.media?.url
    ? { kind: d.media.kind, url: d.media.url, size: d.media.size, ...(d.media.fullAvailable === undefined ? {} : { fullAvailable: d.media.fullAvailable }) }
    : null
  if (!media && !d.head) return
  this.openDialog(null)
  this.openViewerWindow({ title: d.title, provider: d.provider ?? '', content: d.content, head: media ? null : d.head, media, find, mode, line: d.line })
}

/**
 * Show-PcViewer (#41): a file as F3 shows it, or text with no file behind it (`standalone`: no refresh, no hex, no
 * previous/next file). The text's highlighting and rendering go by `head.path`: `view.<language>` when the command
 * named one, else the title (its extension).
 */
export function onView(this: Store, e: ViewEvent): void {
  if ('path' in e) return this.viewPath(e.path, e.provider, e.size, undefined, e.window)
  const head = { path: e.language ? `view.${e.language}` : e.title, size: e.text.length, truncated: e.truncated, binary: false, text: e.text }
  if (e.window) return this.openViewerWindow({ title: e.title, provider: '', head, media: null, find: '' })
  this.openDialog({ kind: 'viewer', title: e.title, head, error: null, provider: '', standalone: true })
}

/** PgUp/PgDn in the viewer: the previous/next file of the panel (folders are skipped). */
export function viewStep(this: Store, delta: 1 | -1): void {
  this.viewDirection = delta
  // Viewing from Go to file: its previous/next result.
  const g = this.state.goto
  if (g) {
    if (!g.items[g.cursor + delta]) return
    this.gotoCursor(g.cursor + delta)
    return this.gotoAction('view')
  }
  // Viewing from the list popup: its previous/next file.
  const l = this.state.list
  if (l) {
    for (let i = l.cursor + delta; i >= 0 && i < l.items.length; i += delta) {
      if (!l.items[i].d && l.items[i].p) {
        this.setList({ cursor: i })
        this.listAction('view')
        return
      }
    }
    return
  }
  const side = this.state.active
  const p = this.state[side]
  for (let i = p.cursor + delta; i >= 0 && i < p.entries.length; i += delta) {
    const e = p.entries[i]
    if (e !== UP && !e.d) {
      this.setPanel(side, { cursor: i })
      this.viewItem()
      return
    }
  }
}

/**
 * The file the viewer dialog shows, as an entry of the active panel: viewed from that panel (F3, PgUp/PgDn), not
 * from the list popup, Go to file, a gallery or Show-PcViewer. The viewer's item menu acts on it.
 */
export function viewedEntry(this: Store): Entry | null {
  const d = this.state.dialog
  if (d?.kind !== 'viewer' || !d.provider || d.standalone || this.state.list || this.state.goto) return null
  const p = this.state[this.state.active]
  return viewedEntryIn(p.entries, p.path, d.title)
}

/**
 * The viewer's item menu (its "⋯" button, Shift+F10): what a right-click on the viewed file in the panel shows,
 * without View and New folder. It acts on that file alone, as a right-click on an unselected item does: the panel's selection is
 * set aside while the menu is open (so $selPaths is the file once the snapshot reaches the session) and comes back
 * when it closes without a choice, or once a PowerShell entry ran.
 */
export function viewerMenu(this: Store, x: number, y: number): void {
  const e = this.viewedEntry()
  if (!e) return
  const side = this.state.active
  const p = this.state[side]
  const saved = p.selected
  const dir = p.path
  const restore = (): void => {
    const cur = this.state[side]
    if (saved.size === 0 || !samePath(cur.path, dir)) return
    const names = new Set(cur.entries.filter((x) => x !== UP).map((x) => x.n))
    this.setPanel(side, { selected: new Set([...saved].filter((n) => names.has(n))) })
  }
  const hints = keyHints(this.keymap)
  const item = (m: PcMenuItem): ContextMenuItem =>
    m.separator
      ? { label: '', separator: true }
      : { label: m.title ?? '', hint: m.action ? hints.get(m.action) : undefined, run: () => this.viewerMenuRun(m, restore) }
  const items = viewerMenuNodes(menuFor(this.state.keysDef?.menu ?? [], [e], this.keyContext)).map((m) =>
    m.children ? { label: m.title ?? '', children: m.children.map(item) } : item(m),
  )
  if (items.length === 0) return this.flash('No menu entries for this file (keys.ps1: Add-PcMenuItem)')
  if (saved.size > 0) this.setPanel(side, { selected: new Set() })
  this.viewerMenuRestore = restore
  this.set({ contextMenu: { x, y, items } })
}

/** The context menu closed (DialogHost): if it was the viewer's and nothing was chosen, the selection comes back. */
export function viewerMenuClosed(this: Store): void {
  const restore = this.viewerMenuRestore
  this.viewerMenuRestore = null
  restore?.()
}

/** An entry chosen in the viewer's item menu (see viewerRunKind for what happens to the viewer). */
export function viewerMenuRun(this: Store, m: PcMenuItem, restore: () => void): void {
  this.viewerMenuRestore = null
  const ui = m.action !== undefined && (this.actions as Record<string, unknown>)[m.action] !== undefined
  const binding = m.action === undefined ? m : ui ? undefined : commandFor(this.state.keysDef?.commands ?? [], m.action, this.keyContext)
  if (m.action !== undefined && !ui && !binding) return this.dispatch(m.action) // says why it cannot run
  const kind = viewerRunKind(binding)
  if (kind === 'action') {
    // The name is edited in the panel, behind the viewer.
    if (m.action === 'rename') this.openDialog(null)
    return this.runBinding(m)
  }
  const script = binding?.script ?? ''
  if (kind === 'stay') {
    // Typed in the terminal; the viewer stays and reads the file again once it ran (a turned or cleaned file shows
    // as it is now), if it still shows that file.
    const path = this.state.dialog?.kind === 'viewer' ? this.state.dialog.title : null
    return void this.run(script, { kind: 'typed' }).then(() => {
      restore()
      const d = this.state.dialog
      if (d?.kind === 'viewer' && d.title === path) this.reloadViewer(d.find ?? '')
    })
  }
  this.openDialog(null)
  if (kind === 'prompt') return this.agentPrompt(binding?.prompt ?? '', binding?.edit)
  void this.run(script, { terminal: binding?.terminal, kind: binding?.silent ? 'silent' : 'typed' }).then(restore)
}