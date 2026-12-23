// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The F3 viewer: text (highlighted, with find) and media. Shown in a dialog (Dialogs.tsx) or, moved out with
// its detach button, in a window of its own (ViewerWindow.tsx). It imports no store, so that window can use it.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ViewerRequest, ViewMode } from '@shared/viewer'
import type { ViewerDialog } from './store/types'
import { sizeText } from './lib/entries'
import { languageFor } from './lib/languages'
import { FIND_LIMIT, findAll, matchFrom, stepMatch } from './lib/textFind'
import { bytesText, fromBase64, hasBytes, parseHexQuery, RANGE_MAX } from './lib/hex'
import { HexView, rangeFetch, type FindBytes, type HexFindStep } from './HexView'
import { docKind, RENDER_MAX } from './lib/docView'
import type { ReadBytes } from './lib/fontInfo'
import { CsvTable, FontPreview, MarkdownDoc, useCsv, type OpenDoc } from './DocView'
import { useCtrlWheel, ZoomControl } from './Zoom'
import { mediaType, mediaUrl, mediaVersion, RAW_EXTENSION_URL } from '@shared/media'
import { infoFields, type InfoField } from './lib/exif'
import { stepZoom, zoomKey } from './lib/zoom'

type Highlighted = import('./lib/highlight').Highlighted

/** Opens the view in a window of its own: a box with an arrow out of it. */
export function DetachButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <button type="button" className="viewer-find-btn viewer-detach" title="Open in its own window (Alt+F3)" aria-label="Open in its own window" onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
      </svg>
    </button>
  )
}

/** A way the viewer can show the file: its button in the bar's view group. */
export interface ViewChoice {
  id: 'doc' | 'text' | 'hex' | 'media'
  label: string
  title: string
  pick: () => void
}

/** The view group (#169): one button per way to show the file, the current one lit. Shown with two or more. */
function ViewButtons({ views, current }: { views: ViewChoice[]; current: ViewChoice['id'] }): React.JSX.Element | null {
  if (views.length < 2) return null
  return (
    <div className="viewer-views" role="group" aria-label="View">
      {views.map((v) => (
        <button
          key={v.id}
          type="button"
          tabIndex={-1}
          className={`viewer-view${v.id === current ? ' is-on' : ''}`}
          aria-pressed={v.id === current}
          title={v.title}
          onMouseDown={(e) => e.preventDefault()}
          onClick={v.pick}
        >
          {v.label}
        </button>
      ))}
    </div>
  )
}

/** The viewed file's item menu (Shift+F10): three dots. It opens under the button. */
function MenuButton({ onOpen }: { onOpen: (x: number, y: number) => void }): React.JSX.Element {
  return (
    <button
      type="button"
      className="viewer-find-btn viewer-menu-btn"
      title="The file's menu: what a right-click on it shows (Shift+F10)"
      aria-label="The file's menu"
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        onOpen(r.left, r.bottom + 2)
      }}
    >
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <circle cx="5" cy="12" r="1.8" />
        <circle cx="12" cy="12" r="1.8" />
        <circle cx="19" cy="12" r="1.8" />
      </svg>
    </button>
  )
}

/** Reads the file again: a circular arrow. */
export function ReloadButton({ onClick, title = 'Reload the file (F5)' }: { onClick: () => void; title?: string }): React.JSX.Element {
  return (
    <button type="button" className="viewer-find-btn viewer-reload" title={title} aria-label={title} onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />
      </svg>
    </button>
  )
}

/**
 * Images fit the viewer (click for actual size); video and audio play with the native controls; fonts show a
 * sample sheet, with their names read through `read`.
 */
function MediaView({
  title,
  media,
  steps,
  views,
  read,
  request,
  full,
  onFull,
  showInfo,
  onInfo,
  detach,
  reload,
  menu,
}: {
  title: string
  media: NonNullable<ViewerDialog['media']>
  steps: boolean
  /** The bar's view group. */
  views: React.ReactNode
  read?: ReadBytes
  request?: ViewerRequest
  /** A raw's full resolution is wanted (#167). */
  full: boolean
  onFull: () => void
  /** The info panel is open (#167). */
  showInfo: boolean
  onInfo: () => void
  detach?: () => void
  reload?: () => void
  menu?: (x: number, y: number) => void
}): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const raw = media.kind === 'image' && Boolean(mediaType(title)?.raw)
  // Unknown whether Windows has a decoder (undefined): try; the bridge's error says what is missing.
  const wantsFull = raw && full && media.fullAvailable !== false
  const fullImage = useRawFull(request, title, media.url, wantsFull)
  // The URL the image shows: the full resolution once decoded, else the preview (or the image itself).
  const src = fullImage && 'url' in fullImage ? fullImage.url : media.url
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null)
  const decoding = wantsFull && (!fullImage || ('url' in fullImage && loadedSrc !== fullImage.url))
  // Images and video: null fits them to the view; a number is a share of their own size. Fonts: 1 = 100%.
  const canFit = media.kind === 'image' || media.kind === 'video'
  const [zoom, setZoom] = useState<number | null>(canFit ? null : 1)
  // The picture's own size (image, video frame), for zooming and the bar.
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [info, setInfo] = useState('')
  // The URL that failed to load: a reload (new URL) may succeed.
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const failed = failedUrl !== null && failedUrl === media.url
  useEffect(() => {
    // Video/audio take focus themselves (Space plays, arrows seek); images leave it on the box.
    const el = box.current?.querySelector<HTMLElement>('video, audio') ?? box.current
    el?.focus()
  }, [media.url])
  const fail = (): void => setFailedUrl(media.url)
  /** The scale shown now: the zoom, or for a fitted picture the share of its own size the view gives it. */
  const shownScale = (): number => {
    if (zoom !== null) return zoom
    const el = box.current?.querySelector<HTMLElement>('img, video')
    return el && natural?.w ? el.clientWidth / natural.w : 1
  }
  // Audio has nothing to zoom; a PDF has the PDF viewer's own zoom.
  const zoomable = media.kind !== 'audio' && media.kind !== 'document'
  useCtrlWheel(box, shownScale, (z) => zoomable && setZoom(z))
  const sized = zoom !== null && natural ? { width: natural.w * zoom, height: natural.h * zoom } : undefined
  const hint = media.kind === 'image' ? ' · click: fit / actual size' : media.kind === 'document' ? ' · click the page for its keys and find' : ''
  return (
    <>
      <div className="viewer-bar">
        <p className="viewer-meta">
          {info && `${info} · `}
          {sizeText(media.size)}{hint}
          {steps ? ' · PgUp/PgDn previous/next file' : ''}
          {' · '}Esc to close
        </p>
        {zoomable && media.url && !failed && <ZoomControl value={zoom} fit={canFit} onChange={setZoom} />}
        {raw && media.url && (
          <button type="button" className={`viewer-toggle${full ? ' is-on' : ''}`} aria-pressed={full} title="Full resolution instead of the camera's preview (F)" onClick={onFull}>
            Full
          </button>
        )}
        {media.kind === 'image' && media.url && request && (
          <button type="button" className={`viewer-toggle${showInfo ? ' is-on' : ''}`} aria-pressed={showInfo} title="Camera, lens and exposure (I)" onClick={onInfo}>
            Info
          </button>
        )}
        {views}
        {menu && <MenuButton onOpen={menu} />}
        {reload && media.url && <ReloadButton onClick={reload} />}
        {detach && media.url && <DetachButton onClick={detach} />}
      </div>
      {raw && full && media.url && media.fullAvailable === false && (
        <p className="viewer-notice">
          Full resolution needs the Raw Image Extension from the Microsoft Store.{' '}
          <button type="button" className="link-button" onClick={() => void window.pc.openUrl(RAW_EXTENSION_URL)}>
            Open the Store
          </button>
        </p>
      )}
      {fullImage && 'error' in fullImage && <p className="viewer-notice">Full resolution failed: {fullImage.error}</p>}
      <div className="viewer-media-row">
      <div
        ref={box}
        tabIndex={-1}
        className={`viewer-media is-${media.kind}${zoom === null ? ' is-fit' : ''}${decoding ? ' is-busy' : ''}`}
        onKeyDown={(e) => {
          const k = zoomable ? zoomKey(e) : null
          if (k === null) return
          e.preventDefault()
          e.stopPropagation()
          setZoom(k === 0 ? (canFit ? null : 1) : stepZoom(shownScale(), k))
        }}
      >
        {failed ? (
          <p className="dialog-message">
            This {media.kind} cannot be shown here (format or codec not supported). Enter opens it with its program.
          </p>
        ) : !media.url ? (
          <p className="dialog-message">Loading…</p>
        ) : media.kind === 'image' ? (
          <img
            src={src ?? undefined}
            alt={title}
            draggable={false}
            style={sized}
            onClick={() => setZoom((z) => (z === null ? 1 : null))}
            onLoad={(e) => {
              const { naturalWidth: w, naturalHeight: h } = e.currentTarget
              setNatural({ w, h })
              setLoadedSrc(src)
              // A camera raw shows its embedded preview (#166) until its full resolution is decoded (#167), whose
              // own size is the decoder's, the image at most 8192 px.
              setInfo(rawSizeText(raw, src === media.url, w, h, fullImage && 'url' in fullImage ? fullImage : null))
            }}
            onError={fail}
          />
        ) : media.kind === 'document' ? (
          // WebView2's PDF viewer: its own toolbar, zoom, find and printing. Not sandboxed: the viewer is a plugin,
          // which a sandboxed frame may not run; the frame's origin is pcmedia:, not the app's.
          <iframe src={media.url} title={title} className="viewer-pdf" />
        ) : media.kind === 'font' ? (
          <FontPreview url={media.url} read={read} zoom={zoom ?? 1} />
        ) : media.kind === 'video' ? (
          <video
            src={media.url}
            controls
            autoPlay
            style={sized}
            onLoadedMetadata={(e) => {
              const { videoWidth: w, videoHeight: h } = e.currentTarget
              setNatural({ w, h })
              setInfo(`${w} × ${h} · ${duration(e.currentTarget.duration)}`)
            }}
            onError={fail}
          />
        ) : (
          <audio src={media.url} controls autoPlay onLoadedMetadata={(e) => setInfo(duration(e.currentTarget.duration))} onError={fail} />
        )}
        {decoding && <div className="viewer-spinner" role="status" aria-label="Decoding the full resolution" />}
      </div>
      {showInfo && media.kind === 'image' && request && media.url && <InfoPanel request={request} path={title} version={media.url} />}
      </div>
    </>
  )
}

/** The bar's size: "1920 × 1280", "Preview 4416 × 2944", "Full 19501 × 4010 (shown at 8192 × 1685)". */
function rawSizeText(raw: boolean, preview: boolean, w: number, h: number, full: { width?: number; height?: number } | null): string {
  if (!raw) return `${w} × ${h}`
  if (preview) return `Preview ${w} × ${h}`
  const fw = full?.width ?? w
  const fh = full?.height ?? h
  return fw === w && fh === h ? `Full ${w} × ${h}` : `Full ${fw} × ${fh} (shown at ${w} × ${h})`
}

/** A raw's full decode: its URL and the photo's own size (the image is at most 8192 px on its longest side). */
type FullImage = { for: string; url: string; width?: number; height?: number } | { for: string; error: string }

/**
 * A raw's full resolution (#167): the `media` op with `raw: 'full'` (Windows' decode, cached by the bridge) once it
 * is wanted; null until it is there. Kept per preview URL, so a new file (or a refresh) decodes again.
 */
function useRawFull(request: ViewerRequest | undefined, path: string, previewUrl: string | null, wanted: boolean): FullImage | null {
  const [result, setResult] = useState<FullImage | null>(null)
  useEffect(() => {
    if (!wanted || !request || !previewUrl) return
    let live = true
    request('media', { path, raw: 'full' }).then(
      (r) => live && setResult({ for: previewUrl, url: mediaUrl(r.path, mediaVersion()), width: r.width, height: r.height }),
      (err: Error) => live && setResult({ for: previewUrl, error: err.message }),
    )
    return () => {
      live = false
    }
  }, [request, path, previewUrl, wanted])
  return wanted && result?.for === previewUrl ? result : null
}

/** The info panel (#167): the photo's EXIF, read again for each file (`version`: its media URL). */
function InfoPanel({ request, path, version }: { request: ViewerRequest; path: string; version: string }): React.JSX.Element {
  const [got, setGot] = useState<{ for: string; fields: InfoField[] } | { for: string; error: string } | null>(null)
  useEffect(() => {
    let live = true
    request('imageInfo', { path }).then(
      (info) => live && setGot({ for: version, fields: infoFields(info, path, Boolean(mediaType(path)?.raw)) }),
      (err: Error) => live && setGot({ for: version, error: err.message }),
    )
    return () => {
      live = false
    }
  }, [request, path, version])
  const now = got?.for === version ? got : null
  return (
    <aside className="viewer-info" aria-label="Photo information">
      {!now ? (
        <p className="viewer-info-empty">Reading…</p>
      ) : 'error' in now ? (
        <p className="viewer-info-empty">{now.error}</p>
      ) : (
        <dl>
          {now.fields.map((f, i) => (
            <div key={f.label} className="viewer-info-row">
              {f.section !== now.fields[i - 1]?.section && <h3 className="viewer-info-section">{f.section}</h3>}
              <dt>{f.label}</dt>
              <dd>
                {f.href ? (
                  <a
                    href={f.href}
                    onClick={(e) => {
                      e.preventDefault()
                      void window.pc.openUrl(f.href!)
                    }}
                  >
                    {f.value}
                  </a>
                ) : (
                  f.value
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </aside>
  )
}

function duration(seconds: number): string {
  if (!Number.isFinite(seconds)) return ''
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`
}

interface TextFind {
  query: string
  setQuery: (q: string) => void
  /** Matches found (at most FIND_LIMIT), the current one's index (-1: none) and whether the limit cut them off. */
  count: number
  current: number
  capped: boolean
  step: (dir: 1 | -1) => void
}

/**
 * Find in the viewer's text. Matches are marked with the CSS Custom Highlight API (`::highlight(viewer-find)`),
 * so the DOM, plain or highlight.js markup, is never changed. Offsets count in the text as the element holds
 * it: highlight.js markup is parsed as HTML, which turns CRLF and lone CR into LF.
 */
function useTextFind(
  pre: React.RefObject<HTMLPreElement | null>,
  text: string | null,
  markup: boolean,
  initial = '',
): TextFind {
  // `text` is the file the index belongs to: another file (PgUp/PgDn) starts again at its first match.
  const [search, setSearch] = useState({ query: initial, index: 0, text: null as string | null })
  const domText = useMemo(() => (text === null ? '' : markup ? text.replace(/\r\n?/g, '\n') : text), [text, markup])
  const starts = useMemo(() => findAll(domText, search.query), [domText, search.query])
  const index = search.text === text ? search.index : 0
  const current = index < starts.length ? index : starts.length ? 0 : -1
  // Where a changed query continues from: the current match, so typing more keeps it while it still matches.
  const anchor = useRef(0)
  const ranges = useRef<Range[]>([])
  useEffect(() => {
    const el = pre.current
    ranges.current = el ? rangesAt(el, starts, search.query.length) : []
    if (ranges.current.length === 0) return
    CSS.highlights.set('viewer-find', new Highlight(...ranges.current))
    return () => {
      CSS.highlights.delete('viewer-find')
    }
  }, [pre, starts, search.query, markup])
  useEffect(() => {
    const range = ranges.current[current]
    if (!range) return
    anchor.current = starts[current]
    const mark = new Highlight(range)
    mark.priority = 1
    CSS.highlights.set('viewer-find-current', mark)
    if (pre.current) scrollToRange(pre.current, range)
    return () => {
      CSS.highlights.delete('viewer-find-current')
    }
  }, [pre, starts, current, markup])
  return {
    query: search.query,
    setQuery: (query) => setSearch({ query, index: matchFrom(findAll(domText, query), anchor.current), text }),
    count: starts.length,
    current,
    capped: starts.length >= FIND_LIMIT,
    step: (dir) => setSearch((s) => ({ ...s, index: stepMatch(starts.length, current, dir), text })),
  }
}

/** The viewer's find box: the text view's (with its match count) and the hex view's (the query's kind). */
function FindBox({
  input,
  query,
  setQuery,
  step,
  canStep,
  count,
  countTitle,
  placeholder = 'Find (Ctrl+F)',
  onClear,
}: {
  input: React.RefObject<HTMLInputElement | null>
  query: string
  setQuery: (q: string) => void
  step: (dir: 1 | -1) => void
  canStep: boolean
  count: string
  countTitle?: string
  placeholder?: string
  /** After Esc emptied the box: where the focus goes. */
  onClear: () => void
}): React.JSX.Element {
  return (
    <div className="viewer-find" role="search">
      <input
        ref={input}
        className="input"
        type="search"
        placeholder={placeholder}
        aria-label="Find in file"
        spellCheck={false}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'F3' && e.altKey) return // the viewer's: into its own window
          if (e.key === 'F5') return // the viewer's: reload
          if (e.key === 'Enter' || e.key === 'F3') {
            e.preventDefault()
            step(e.shiftKey ? -1 : 1)
          } else if (e.key === 'Escape' && query) {
            e.preventDefault()
            setQuery('')
            onClear()
          } else if (e.key === 'Escape') return // closes the viewer
          else if (e.ctrlKey && e.key.toLowerCase() === 'f') {
            e.preventDefault()
            e.currentTarget.select()
          }
          // Typed characters (q, /, PgUp…) belong to the box, not to the viewer's keys.
          e.stopPropagation()
        }}
      />
      <span className="viewer-find-count" aria-live="polite" title={countTitle}>
        {count}
      </span>
      <button
        type="button"
        className="viewer-find-btn"
        title="Previous match (Shift+Enter, Shift+F3)"
        aria-label="Previous match"
        disabled={!canStep}
        onClick={() => step(-1)}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 15 6-6 6 6" />
        </svg>
      </button>
      <button
        type="button"
        className="viewer-find-btn"
        title="Next match (Enter, F3)"
        aria-label="Next match"
        disabled={!canStep}
        onClick={() => step(1)}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
    </div>
  )
}

/** DOM ranges for matches of `length` at `starts` (ascending) in the text nodes under `root`. */
function rangesAt(root: Node, starts: readonly number[], length: number): Range[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode() as Text | null
  let base = 0
  // Moves to the node holding `offset`: a start belongs to the node it begins, an end to the node it closes.
  const seek = (offset: number, end: boolean): boolean => {
    while (node && (end ? base + node.length < offset : base + node.length <= offset)) {
      base += node.length
      node = walker.nextNode() as Text | null
    }
    return node !== null
  }
  const out: Range[] = []
  for (const s of starts) {
    if (!seek(s, false) || !node) break
    const r = new Range()
    r.setStart(node, s - base)
    if (!seek(s + length, true) || !node) break
    r.setEnd(node, s + length - base)
    out.push(r)
  }
  return out
}

/** Scrolls `box` so the range shows, a third down and in from the left, if it is out of view. */
function scrollToRange(box: HTMLElement, range: Range): void {
  const r = range.getBoundingClientRect()
  const b = box.getBoundingClientRect()
  const margin = 24
  if (r.top < b.top + margin || r.bottom > b.bottom - margin) box.scrollTop += r.top - b.top - b.height / 3
  if (r.left < b.left + margin || r.right > b.right - margin) box.scrollLeft += r.left - b.left - b.width / 3
}

// A number per read of a file (its FileHead or media object), so a reload starts the hex view afresh.
const loadIds = new WeakMap<object, number>()
let nextLoadId = 1
function loadId(load: object | null | undefined): number {
  if (!load) return 0
  let id = loadIds.get(load)
  if (id === undefined) loadIds.set(load, (id = nextLoadId++))
  return id
}

/** The first bytes of a binary file as text (key 1 on a binary file): read through the bridge, as Windows-1252. */
function useBinaryText(request: ViewerRequest | undefined, path: string, wanted: boolean, version: number): string | null {
  const [got, setGot] = useState<{ version: number; text: string } | null>(null)
  useEffect(() => {
    if (!wanted || !request) return
    let live = true
    request('readRange', { path, offset: 0, length: RANGE_MAX }).then(
      (r) => live && setGot({ version, text: bytesText(fromBase64(r.data)) }),
      (err: Error) => live && setGot({ version, text: `Cannot read the file: ${err.message}` }),
    )
    return () => {
      live = false
    }
  }, [request, path, wanted, version])
  return got && got.version === version ? got.text : null
}

/**
 * The viewer's content. `step` moves to the previous/next file (PgUp/PgDn, Ctrl+PgUp/PgDn in the hex view; none in
 * a window of its own), `detach` shows the button that opens the view in a window of its own, `reload` the one (F5)
 * that reads the file again (it gets the find box's text, which stays). `request` reads the file's bytes for the
 * hex view (#164, keys 3 and 1); without it, or for a path with no bytes (a plugin drive's item), there is none.
 * `menu` shows the button (and Shift+F10) that opens the file's item menu at (x, y): only the dialog has it.
 * `openDoc` opens the Markdown file a rendered document links to, in a window of its own.
 */
export function Viewer({
  d,
  close,
  step,
  detach,
  reload,
  request,
  menu,
  openDoc,
}: {
  d: ViewerDialog
  close: () => void
  step?: (delta: 1 | -1) => void
  detach?: (find: string, mode: ViewMode) => void
  reload?: (find: string) => void
  request?: ViewerRequest
  menu?: (x: number, y: number) => void
  openDoc?: OpenDoc
}): React.JSX.Element {
  const ref = useRef<HTMLPreElement>(null)
  // Zoom of the text, rendered and hex views (#169); media zoom on their own. It stays while stepping files.
  const root = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState(1)
  useCtrlWheel(root, () => zoom, setZoom)
  // Photos (#167): a raw's full resolution and the info panel, both kept while stepping files.
  const [rawFull, setRawFull] = useState(false)
  const [showInfo, setShowInfo] = useState(false)
  const zoomControl = <ZoomControl value={zoom} onChange={(z) => setZoom(z ?? 1)} />
  const textZoom = { fontSize: `calc(0.8125rem * ${zoom})` }
  // The mode the user chose (1, 3); none: hex for a binary file, else its text or media. It stays while stepping.
  const [chosen, setChosen] = useState<ViewMode | null>(d.mode ?? null)
  const canHex = request !== undefined && hasBytes(d.provider, d.content) && (d.head !== null || d.media !== undefined)
  const mode: ViewMode = canHex ? (chosen ?? (d.head?.binary ? 'hex' : 'text')) : 'text'
  // Each read of the file (another file, or F5) starts the hex view again, with an empty cache.
  const version = loadId(d.head ?? d.media)
  const fetch = useMemo(
    () => request && rangeFetch((offset, length) => request('readRange', { path: d.title, offset, length })),
    [request, d.title],
  )
  // Bytes at any offset and length, in reads the bridge allows (a font's names).
  const readBytes = useMemo<ReadBytes | undefined>(
    () =>
      request &&
      (async (offset, length) => {
        const parts: Uint8Array[] = []
        let got = 0
        while (got < length) {
          const r = await request('readRange', { path: d.title, offset: offset + got, length: Math.min(RANGE_MAX, length - got) })
          const bytes = fromBase64(r.data)
          if (bytes.length === 0) break
          parts.push(bytes)
          got += bytes.length
        }
        if (parts.length === 1) return parts[0]
        const all = new Uint8Array(got)
        parts.reduce((at, p) => (all.set(p, at), at + p.length), 0)
        return all
      }),
    [request, d.title],
  )
  const binary = d.head?.binary === true
  const binaryText = useBinaryText(request, d.title, mode === 'text' && binary, version)
  // Text with no file behind it (Show-PcViewer, a detached explanation) is named by its head: its title is no path.
  const docName = d.provider ? d.title : d.head?.path || d.title
  // Markdown and CSV/TSV show rendered (#169) unless the source was asked for (R), or a find's text came with them.
  const doc = d.head && !binary && !d.head.truncated && d.head.size <= RENDER_MAX ? docKind(docName) : null
  const [source, setSource] = useState(Boolean(d.find))
  const rendered = doc !== null && !source && mode === 'text'
  useEffect(() => ref.current?.focus(), [d.head, mode, rendered])
  // Highlighting loads with its module on first use; the plain text shows until it is ready.
  const text = !d.head ? null : binary ? (mode === 'text' ? binaryText : null) : d.head.text
  const csv = useCsv(rendered && doc !== 'markdown' && text !== null ? text : '', doc === 'tsv')
  const [hl, setHl] = useState<{ text: string; result: Highlighted | null } | null>(null)
  // A plugin drive's item has no extension: its -Read may name the language instead.
  const lang = d.head?.language
  const name = lang && languageFor(`x.${lang}`) ? `x.${lang}` : docName
  useEffect(() => {
    if (text === null || binary || !languageFor(name)) return
    let live = true
    void import('./lib/highlight').then((m) => live && setHl({ text, result: m.highlight(text, name) }))
    return () => {
      live = false
    }
  }, [text, name, binary])
  const shown = hl && hl.text === text ? hl.result : null
  // The view group: rendered (Markdown, CSV), text, hex, the media; the keys stay (R, 1, 3, Ctrl+Q).
  const MEDIA_LABEL = { image: 'Image', video: 'Video', audio: 'Audio', font: 'Font', document: 'PDF' } as const
  const views: ViewChoice[] = [
    ...(d.media ? [{ id: 'media' as const, label: MEDIA_LABEL[d.media.kind], title: `${MEDIA_LABEL[d.media.kind]} (1)`, pick: () => setChosen('text') }] : []),
    ...(doc
      ? [{ id: 'doc' as const, label: doc === 'markdown' ? 'Rendered' : 'Table', title: `${doc === 'markdown' ? 'Rendered' : 'Table'} (R)`, pick: () => (setChosen('text'), setSource(false)) }]
      : []),
    ...(d.head ? [{ id: 'text' as const, label: 'Text', title: doc ? 'Text: the source (R, 1)' : 'Text (1)', pick: () => (setChosen('text'), setSource(true)) }] : []),
    ...(canHex ? [{ id: 'hex' as const, label: 'Hex', title: 'Hex (3, Ctrl+Q)', pick: () => setChosen('hex') }] : []),
  ]
  const currentView: ViewChoice['id'] = mode === 'hex' ? 'hex' : d.media ? 'media' : rendered ? 'doc' : 'text'
  const viewButtons = <ViewButtons views={views} current={currentView} />
  const find = useTextFind(ref, text, shown !== null, d.find)
  const findBox = useRef<HTMLInputElement>(null)
  // The hex view's find (#165): the same query, read as bytes or text; each step a search in the bridge.
  const findBytes = useMemo<FindBytes | undefined>(() => request && ((args) => request('findBytes', { path: d.title, ...args })), [request, d.title])
  const hexQuery = useMemo(() => (mode === 'hex' ? parseHexQuery(find.query) : null), [mode, find.query])
  const [hexStep, setHexStep] = useState<HexFindStep | null>(null)
  const hexFind = (dir: 1 | -1): void => {
    if (hexQuery && !('error' in hexQuery)) setHexStep((s) => ({ query: hexQuery, dir, seq: (s?.seq ?? 0) + 1 }))
  }
  const canFind = mode === 'hex' ? findBytes !== undefined : text !== null
  const focusFind = (): void => {
    findBox.current?.focus()
    findBox.current?.select()
  }
  return (
    <div
      ref={root}
      className="viewer"
      onKeyDown={(e) => {
        const plain = !e.ctrlKey && !e.altKey && !e.metaKey
        const zoomStep = zoomKey(e)
        if (menu && ((e.key === 'F10' && e.shiftKey && plain) || e.key === 'ContextMenu')) {
          // Shift+F10 / the Menu key: the file's item menu, under its button.
          e.preventDefault()
          e.stopPropagation()
          const r = root.current?.querySelector('.viewer-menu-btn')?.getBoundingClientRect()
          menu(r ? r.left : 40, r ? r.bottom + 2 : 40)
        } else if (zoomStep !== null) {
          // Ctrl+= / Ctrl+- / Ctrl+0 (a media view takes them first for its own zoom).
          e.preventDefault()
          setZoom(zoomStep === 0 ? 1 : stepZoom(zoom, zoomStep))
        } else if (canHex && plain && (e.key === '1' || e.key === '3')) {
          // As TC's lister: 1 text (or the media), 3 hex.
          e.preventDefault()
          setChosen(e.key === '3' ? 'hex' : 'text')
        } else if (canHex && e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'q') {
          e.preventDefault()
          setChosen(mode === 'hex' ? 'text' : 'hex')
        } else if (mode === 'hex' && d.media && e.key === 'Escape') {
          // Esc in the bytes of an image or video goes back to it.
          e.preventDefault()
          setChosen('text')
        } else if (step && e.ctrlKey && !e.altKey && (e.key === 'PageDown' || e.key === 'PageUp')) {
          // Ctrl+PgUp/PgDn: the previous/next file in any mode (plain PgUp/PgDn scroll text and bytes).
          e.preventDefault()
          step(e.key === 'PageDown' ? 1 : -1)
        } else if (mode === 'text' && d.media?.kind === 'image' && plain && !e.shiftKey && e.key.toLowerCase() === 'i') {
          // I: the photo's info panel (#167); it stays open while stepping.
          e.preventDefault()
          setShowInfo((s) => !s)
        } else if (mode === 'text' && d.media && mediaType(d.title)?.raw && plain && !e.shiftKey && e.key.toLowerCase() === 'f') {
          // F: a raw's full resolution instead of its preview (#167); the choice holds while stepping.
          e.preventDefault()
          setRawFull((f) => !f)
        } else if (doc && mode === 'text' && plain && e.key.toLowerCase() === 'r') {
          // R: rendered ↔ source.
          e.preventDefault()
          setSource((s) => !s)
        } else if (canFind && ((e.ctrlKey && e.key.toLowerCase() === 'f') || e.key === 'F7' || e.key === '/')) {
          e.preventDefault()
          // Find works on the source: a rendered file shows it first.
          if (rendered) {
            setSource(true)
            setTimeout(focusFind)
          } else focusFind()
        } else if (e.key === 'F5' && !e.altKey && !e.ctrlKey && !e.shiftKey) {
          // F5 reloads the file (never the page, nor F5's copy in the panels behind).
          e.preventDefault()
          e.stopPropagation()
          reload?.(find.query)
        } else if (e.key === 'F3' && e.altKey) {
          // Alt+F3: into a window of its own (as Alt+F3 on a panel item); nothing in that window already.
          e.preventDefault()
          detach?.(find.query, mode)
        } else if (e.key === 'F3' && mode === 'hex' && hexQuery && !('error' in hexQuery)) {
          e.preventDefault()
          hexFind(e.shiftKey ? -1 : 1)
        } else if (e.key === 'F3' && mode === 'text' && find.count > 0) {
          // As in TC's lister: F3 / Shift+F3 find the next / previous match once there is a search.
          e.preventDefault()
          find.step(e.shiftKey ? -1 : 1)
        } else if (e.key === 'Escape' || e.key === 'F3' || e.key === 'q') {
          e.preventDefault()
          close()
        } else if (step && (e.key === 'PageDown' || e.key === 'PageUp')) {
          // Like TC's lister: the next/previous file of the panel. In text, PgUp/PgDn scroll (the hex view takes them).
          if (d.head && mode === 'text') return
          e.preventDefault()
          step(e.key === 'PageDown' ? 1 : -1)
        }
      }}
    >
      {d.error && <p className="dialog-message is-error">{d.error}</p>}
      {/* A failed reload keeps what was shown, with its bar (the reload button), under the error. */}
      {d.media && mode !== 'hex' && (!d.error || d.media.url) && (
        <MediaView
          key={d.title}
          title={d.title}
          media={d.media}
          steps={step !== undefined}
          views={viewButtons}
          read={canHex ? readBytes : undefined}
          request={request}
          full={rawFull}
          onFull={() => setRawFull((f) => !f)}
          showInfo={showInfo}
          onInfo={() => setShowInfo((s) => !s)}
          detach={detach && (() => detach('', 'text'))}
          reload={reload && (() => reload(''))}
          menu={menu}
        />
      )}
      {!d.error && !d.media && !d.head && <p className="dialog-message">Loading…</p>}
      {mode === 'hex' && (d.head || d.media) && (
        <>
          <div className="viewer-bar">
            <p className="viewer-meta">
              {sizeText(d.head?.size ?? d.media?.size ?? 0)} · Ctrl+G go to · Ctrl+C copy
              {step ? ' · Ctrl+PgUp/PgDn previous/next file' : ''} · Esc {d.media ? 'back' : 'to close'}
            </p>
            {zoomControl}
            {viewButtons}
            {findBytes && (
              <FindBox
                input={findBox}
                query={find.query}
                setQuery={find.setQuery}
                step={hexFind}
                canStep={hexQuery !== null && !('error' in hexQuery)}
                count={hexQuery === null ? '' : 'error' in hexQuery ? hexQuery.error : hexQuery.kind}
                countTitle={
                  hexQuery && !('error' in hexQuery)
                    ? hexQuery.kind === 'hex'
                      ? 'Bytes; put text in quotes to find it as text'
                      : 'Text, any case, as Windows-1252 or UTF-16'
                    : undefined
                }
                placeholder="Find bytes or text (Ctrl+F)"
                onClear={() => root.current?.querySelector<HTMLElement>('.viewer-hex')?.focus()}
              />
            )}
            {menu && <MenuButton onOpen={menu} />}
            {reload && <ReloadButton onClick={() => reload(find.query)} />}
            {detach && <DetachButton onClick={() => detach(find.query, 'hex')} />}
          </div>
          {fetch && (
            <HexView
              key={`${version}:${d.title}`}
              fetch={fetch}
              size={d.head?.size ?? d.media?.size ?? 0}
              zoom={zoom}
              findBytes={findBytes}
              findStep={hexStep}
            />
          )}
        </>
      )}
      {d.head && mode === 'text' && (
        <>
          <div className="viewer-bar">
            <p className="viewer-meta">
              {sizeText(d.head.size)}
              {d.head.binary ? (d.head.size < 0 || d.head.size > RANGE_MAX ? ' · the first 256 KB as text' : ' · as text') : d.head.truncated ? ' · showing the first 4 MB' : ''}
              {rendered ? (doc === 'markdown' ? ' · Markdown' : ` · ${Math.max(0, csv.rows.length - 1)} rows`) : shown ? ` · ${shown.language}` : ''}
              {!doc && !binary && (d.head.size < 0 || d.head.size > RENDER_MAX) && docKind(docName) ? ' · too large to render' : ''}
              {' · '}Esc to close
            </p>
            {text !== null && zoomControl}
            {viewButtons}
            {text !== null && !rendered && (
              <FindBox
                input={findBox}
                query={find.query}
                setQuery={find.setQuery}
                step={find.step}
                canStep={find.count > 0}
                count={find.query ? (find.count ? `${find.current + 1} / ${find.count}${find.capped ? '+' : ''}` : '0 / 0') : ''}
                onClear={() => ref.current?.focus()}
              />
            )}
            {menu && <MenuButton onOpen={menu} />}
            {reload && <ReloadButton onClick={() => reload(find.query)} />}
            {detach && text !== null && <DetachButton onClick={() => detach(find.query, 'text')} />}
          </div>
          {text === null ? (
            <p className="dialog-message">{canHex ? 'Loading…' : 'Binary file. Use F4 or Enter to open it with another program.'}</p>
          ) : rendered && doc === 'markdown' ? (
            <MarkdownDoc
              key={d.title}
              text={text}
              zoom={zoom}
              path={d.provider ? d.title : ''}
              provider={d.provider ?? ''}
              content={d.content}
              version={version}
              anchor={d.anchor}
              request={request}
              open={openDoc}
            />
          ) : rendered ? (
            <CsvTable key={d.title} rows={csv.rows} zoom={zoom} />
          ) : shown ? (
            <pre ref={ref} tabIndex={0} className="viewer-text hljs" style={textZoom} dangerouslySetInnerHTML={{ __html: shown.html }} />
          ) : (
            <pre ref={ref} tabIndex={0} className="viewer-text" style={textZoom}>
              {text}
            </pre>
          )}
        </>
      )}
      {mode === 'text' && (!d.head || text === null) && (
        <div className="dialog-actions">
          {reload && (d.error || d.head?.binary) && (
            <button className="btn" onClick={() => reload(find.query)}>
              Reload
            </button>
          )}
          <button className="btn" onClick={close} autoFocus>
            Close
          </button>
        </div>
      )}
    </div>
  )
}
