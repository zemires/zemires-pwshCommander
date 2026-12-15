// Reading what the F3 viewer shows, shared by the renderer (the viewer dialog) and main (refreshing a viewer
// in a window of its own): both ask the bridge through their own request function.
import { mediaUrl, mediaVersion, viewerMedia, VIEWER_READ_MAX, type MediaKind } from './media'
import type { BridgeOps, FileHead } from './protocol'

/** The bridge ops the viewer needs, as the caller reaches them. */
export type ViewerRequest = <K extends 'read' | 'media'>(op: K, args: BridgeOps[K]['args']) => Promise<BridgeOps[K]['reply']>

export interface ViewerLoad {
  head: FileHead | null
  media: { kind: MediaKind; url: string; size: number } | null
}

/**
 * The content of `path` (of `provider`) as it is now: the text's head, or media from a pcmedia: URL with a new
 * version, so Chromium loads it again (it keeps images by URL). Plain files load straight from disk; zip entries
 * are extracted and HEIC/TIFF decoded by the bridge first, cached there by the source's size and time stamp.
 * `size` is shown for media (the bridge reports none).
 */
export async function loadViewer(request: ViewerRequest, path: string, provider: string, size: number): Promise<ViewerLoad> {
  const m = viewerMedia(path, provider)
  if (!m) return { head: await request('read', { path, max: VIEWER_READ_MAX }), media: null }
  const file = m.direct ? path : (await request('media', { path, decode: m.type.decode })).path
  return { head: null, media: { kind: m.type.kind, url: mediaUrl(file, mediaVersion()), size } }
}
