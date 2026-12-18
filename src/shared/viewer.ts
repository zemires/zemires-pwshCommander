// Reading what the F3 viewer shows, shared by the renderer (the viewer dialog) and main (refreshing a viewer
// in a window of its own): both ask the bridge through their own request function.
import { mediaUrl, mediaVersion, viewerMedia, VIEWER_READ_MAX, type MediaKind } from './media'
import type { BridgeOps, FileHead } from './protocol'

/** The bridge ops the viewer needs, as the caller reaches them (readRange: the hex view's bytes, #164). */
export type ViewerRequest = <K extends 'read' | 'readRange' | 'media'>(op: K, args: BridgeOps[K]['args']) => Promise<BridgeOps[K]['reply']>

/** How a file is shown (#164): its text (or media), or its bytes in the hex view. */
export type ViewMode = 'text' | 'hex'

export interface ViewerLoad {
  head: FileHead | null
  media: { kind: MediaKind; url: string; size: number } | null
}

/** The `media` op's arguments for a media type: a raw's preview (#166), a decode, or the file as it is. */
export function mediaArgs(path: string, type: { decode?: boolean; raw?: boolean }): BridgeOps['media']['args'] {
  return type.raw ? { path, raw: 'preview' } : { path, decode: type.decode }
}

/**
 * The content of `path` (of `provider`) as it is now: the text's head, or media from a pcmedia: URL with a new
 * version, so Chromium loads it again (it keeps images by URL). Plain files load straight from disk; zip entries
 * are extracted and HEIC/TIFF decoded by the bridge first, cached there by the source's size and time stamp.
 * Media show the file's current size (a `read` of no bytes), not the one the panel listed; `size` is the fallback.
 * `content`: the path is in a content store (Azure:…), whose media the bridge downloads first.
 */
export async function loadViewer(request: ViewerRequest, path: string, provider: string, size: number, content = false): Promise<ViewerLoad> {
  const m = viewerMedia(path, provider, content)
  if (!m) return { head: await request('read', { path, max: VIEWER_READ_MAX }), media: null }
  const [file, now] = await Promise.all([
    m.direct ? path : request('media', mediaArgs(path, m.type)).then((r) => r.path),
    request('read', { path, max: 0 }).then(
      (h) => h.size,
      () => null,
    ),
  ])
  return { head: null, media: { kind: m.type.kind, url: mediaUrl(file, mediaVersion()), size: now ?? size } }
}
