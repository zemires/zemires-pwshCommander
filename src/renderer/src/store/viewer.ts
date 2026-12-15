import { mediaType, mediaUrl } from '@shared/media'
import { joinPath, UP } from '../lib/entries'
import type { Dialog } from './types'
import type { Store } from './index'

/** The F3 viewer: text, images, video and audio. */

/** F3: the cursor file as text, or as an image, video or audio player. */
export function viewItem(this: Store): void {
  const p = this.panel()
  const e = this.cursorEntry()
  if (!e || e === UP || e.d) return
  this.viewPath(joinPath(p.path, e.n), p.provider, e.s)
}

/**
 * The viewer for a path: provider FileSystem, Archive (a zip entry's virtual path) or another provider's.
 * `find` is what the text find box starts with.
 */
export function viewPath(this: Store, path: string, provider: string, size: number, find?: string): void {
  const token = ++this.viewToken
  const stale = (): boolean => token !== this.viewToken || this.state.dialog?.kind !== 'viewer'
  const show = (patch: Partial<Extract<Dialog, { kind: 'viewer' }>>): void => {
    if (!stale()) this.openDialog({ kind: 'viewer', title: path, head: null, error: null, find, ...patch })
  }
  const media = provider === 'FileSystem' || provider === 'Archive' ? mediaType(path) : null
  if (media) {
    // Plain files load straight from disk; zip entries are extracted and HEIC/TIFF decoded by the bridge first.
    const direct = provider === 'FileSystem' && !media.decode
    this.openDialog({ kind: 'viewer', title: path, head: null, error: null, media: { kind: media.kind, url: direct ? mediaUrl(path) : null, size } })
    if (direct) return
    window.pc
      .request('media', { path, decode: media.decode })
      .then((r) => show({ media: { kind: media.kind, url: mediaUrl(r.path), size } }))
      .catch((err: Error) => show({ error: err.message }))
    return
  }
  this.openDialog({ kind: 'viewer', title: path, head: null, error: null, find })
  window.pc
    .request('read', { path, max: 4 * 1024 * 1024 })
    .then((head) => show({ head }))
    .catch((err: Error) => show({ error: err.message }))
}

/**
 * The viewer's detach button: its content, with the find box's text, opens in a window of its own (main's
 * openViewerWindow) and the dialog closes. Only once the content is there (text read, media URL known).
 */
export function detachViewer(this: Store, find: string): void {
  const d = this.state.dialog
  if (d?.kind !== 'viewer' || d.error) return
  const media = d.media?.url ? { kind: d.media.kind, url: d.media.url, size: d.media.size } : null
  if (!media && !d.head) return
  const content = { title: d.title, head: media ? null : d.head, media, find, syntax: this.state.config.syntaxTheme, psColors: this.state.psColors }
  this.openDialog(null)
  window.pc.openViewerWindow(content).catch((err: Error) => this.flash(`Cannot open the viewer window: ${err.message}`))
}

/** PgUp/PgDn in the viewer: the previous/next file of the panel (folders are skipped). */
export function viewStep(this: Store, delta: 1 | -1): void {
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
