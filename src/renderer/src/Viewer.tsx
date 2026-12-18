// The F3 viewer: text (highlighted, with find) and media. Shown in a dialog (Dialogs.tsx) or, moved out with
// its detach button, in a window of its own (ViewerWindow.tsx). It imports no store, so that window can use it.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ViewerRequest, ViewMode } from '@shared/viewer'
import type { ViewerDialog } from './store/types'
import { formatBytes } from './lib/entries'
import { languageFor } from './lib/languages'
import { FIND_LIMIT, findAll, matchFrom, stepMatch } from './lib/textFind'
import { bytesText, fromBase64, hasBytes, RANGE_MAX } from './lib/hex'
import { HexView, rangeFetch } from './HexView'

type Highlighted = import('./lib/highlight').Highlighted

/** Opens the view in a window of its own: a box with an arrow out of it. */
function DetachButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <button type="button" className="viewer-find-btn viewer-detach" title="Open in its own window (Alt+F3)" aria-label="Open in its own window" onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
      </svg>
    </button>
  )
}

/** Reads the file again: a circular arrow. */
function ReloadButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <button type="button" className="viewer-find-btn viewer-reload" title="Reload the file (F5)" aria-label="Reload the file" onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />
      </svg>
    </button>
  )
}

/** Images fit the viewer (click for actual size); video and audio play with the native controls. */
function MediaView({
  title,
  media,
  steps,
  hex,
  detach,
  reload,
}: {
  title: string
  media: NonNullable<ViewerDialog['media']>
  steps: boolean
  /** The file's bytes can be shown (key 3). */
  hex: boolean
  detach?: () => void
  reload?: () => void
}): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState(true)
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
  const hint = media.kind === 'image' ? ' · click: fit / actual size' : ''
  return (
    <>
      <div className="viewer-bar">
        <p className="viewer-meta">
          {info && `${info} · `}
          {formatBytes(media.size)} B{hint}
          {steps ? ' · PgUp/PgDn previous/next file' : ''}
          {hex ? ' · 3 hex' : ''} · Esc to close
        </p>
        {reload && media.url && <ReloadButton onClick={reload} />}
        {detach && media.url && <DetachButton onClick={detach} />}
      </div>
      <div ref={box} tabIndex={-1} className={`viewer-media is-${media.kind}${fit ? ' is-fit' : ''}`}>
        {failed ? (
          <p className="dialog-message">
            This {media.kind} cannot be shown here (format or codec not supported). Enter opens it with its program.
          </p>
        ) : !media.url ? (
          <p className="dialog-message">Loading…</p>
        ) : media.kind === 'image' ? (
          <img
            src={media.url}
            alt={title}
            draggable={false}
            onClick={() => setFit((f) => !f)}
            onLoad={(e) => setInfo(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)}
            onError={fail}
          />
        ) : media.kind === 'video' ? (
          <video
            src={media.url}
            controls
            autoPlay
            onLoadedMetadata={(e) => setInfo(`${e.currentTarget.videoWidth} × ${e.currentTarget.videoHeight} · ${duration(e.currentTarget.duration)}`)}
            onError={fail}
          />
        ) : (
          <audio src={media.url} controls autoPlay onLoadedMetadata={(e) => setInfo(duration(e.currentTarget.duration))} onError={fail} />
        )}
      </div>
    </>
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
 */
export function Viewer({
  d,
  close,
  step,
  detach,
  reload,
  request,
}: {
  d: ViewerDialog
  close: () => void
  step?: (delta: 1 | -1) => void
  detach?: (find: string, mode: ViewMode) => void
  reload?: (find: string) => void
  request?: ViewerRequest
}): React.JSX.Element {
  const ref = useRef<HTMLPreElement>(null)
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
  const binary = d.head?.binary === true
  const binaryText = useBinaryText(request, d.title, mode === 'text' && binary, version)
  useEffect(() => ref.current?.focus(), [d.head, mode])
  // Highlighting loads with its module on first use; the plain text shows until it is ready.
  const text = !d.head ? null : binary ? (mode === 'text' ? binaryText : null) : d.head.text
  const [hl, setHl] = useState<{ text: string; result: Highlighted | null } | null>(null)
  // A plugin drive's item has no extension: its -Read may name the language instead.
  const lang = d.head?.language
  const name = lang && languageFor(`x.${lang}`) ? `x.${lang}` : d.title
  useEffect(() => {
    if (text === null || binary || !languageFor(name)) return
    let live = true
    void import('./lib/highlight').then((m) => live && setHl({ text, result: m.highlight(text, name) }))
    return () => {
      live = false
    }
  }, [text, name, binary])
  const shown = hl && hl.text === text ? hl.result : null
  const find = useTextFind(ref, text, shown !== null, d.find)
  const findBox = useRef<HTMLInputElement>(null)
  const focusFind = (): void => {
    findBox.current?.focus()
    findBox.current?.select()
  }
  return (
    <div
      className="viewer"
      onKeyDown={(e) => {
        const plain = !e.ctrlKey && !e.altKey && !e.metaKey
        if (canHex && plain && (e.key === '1' || e.key === '3')) {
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
        } else if (text !== null && ((e.ctrlKey && e.key.toLowerCase() === 'f') || e.key === 'F7' || e.key === '/')) {
          e.preventDefault()
          focusFind()
        } else if (e.key === 'F5' && !e.altKey && !e.ctrlKey && !e.shiftKey) {
          // F5 reloads the file (never the page, nor F5's copy in the panels behind).
          e.preventDefault()
          e.stopPropagation()
          reload?.(find.query)
        } else if (e.key === 'F3' && e.altKey) {
          // Alt+F3: into a window of its own (as Alt+F3 on a panel item); nothing in that window already.
          e.preventDefault()
          detach?.(find.query, mode)
        } else if (e.key === 'F3' && find.count > 0) {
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
          hex={canHex}
          detach={detach && (() => detach('', 'text'))}
          reload={reload && (() => reload(''))}
        />
      )}
      {!d.error && !d.media && !d.head && <p className="dialog-message">Loading…</p>}
      {mode === 'hex' && (d.head || d.media) && (
        <>
          <div className="viewer-bar">
            <p className="viewer-meta">
              {formatBytes(d.head?.size ?? d.media?.size ?? 0)} B · Hex · 1 {d.media ? d.media.kind : 'text'} · Ctrl+G go to · Ctrl+C copy
              {step ? ' · Ctrl+PgUp/PgDn previous/next file' : ''} · Esc {d.media ? 'back' : 'to close'}
            </p>
            {reload && <ReloadButton onClick={() => reload(find.query)} />}
            {detach && <DetachButton onClick={() => detach(find.query, 'hex')} />}
          </div>
          {fetch && <HexView key={`${version}:${d.title}`} fetch={fetch} size={d.head?.size ?? d.media?.size ?? 0} />}
        </>
      )}
      {d.head && mode === 'text' && (
        <>
          <div className="viewer-bar">
            <p className="viewer-meta">
              {formatBytes(d.head.size)} B
              {d.head.binary ? (d.head.size > RANGE_MAX ? ' · the first 256 KB as text' : ' · as text') : d.head.truncated ? ' · showing the first 4 MB' : ''}
              {shown ? ` · ${shown.language}` : ''}
              {canHex ? ' · 3 hex' : ''}
              {' · '}Esc to close
            </p>
            {text !== null && (
              <div className="viewer-find" role="search">
                <input
                  ref={findBox}
                  className="input"
                  type="search"
                  placeholder="Find (Ctrl+F)"
                  aria-label="Find in file"
                  spellCheck={false}
                  value={find.query}
                  onChange={(e) => find.setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'F3' && e.altKey) return // the viewer's: into its own window
                    if (e.key === 'F5') return // the viewer's: reload
                    if (e.key === 'Enter' || e.key === 'F3') {
                      e.preventDefault()
                      find.step(e.shiftKey ? -1 : 1)
                    } else if (e.key === 'Escape' && find.query) {
                      e.preventDefault()
                      find.setQuery('')
                      ref.current?.focus()
                    } else if (e.key === 'Escape') return // closes the viewer
                    else if (e.ctrlKey && e.key.toLowerCase() === 'f') {
                      e.preventDefault()
                      e.currentTarget.select()
                    }
                    // Typed characters (q, /, PgUp…) belong to the box, not to the viewer's keys.
                    e.stopPropagation()
                  }}
                />
                <span className="viewer-find-count" aria-live="polite">
                  {find.query ? (find.count ? `${find.current + 1} / ${find.count}${find.capped ? '+' : ''}` : '0 / 0') : ''}
                </span>
                <button
                  type="button"
                  className="viewer-find-btn"
                  title="Previous match (Shift+Enter, Shift+F3)"
                  aria-label="Previous match"
                  disabled={find.count === 0}
                  onClick={() => find.step(-1)}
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
                  disabled={find.count === 0}
                  onClick={() => find.step(1)}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
              </div>
            )}
            {reload && <ReloadButton onClick={() => reload(find.query)} />}
            {detach && text !== null && <DetachButton onClick={() => detach(find.query, 'text')} />}
          </div>
          {text === null ? (
            <p className="dialog-message">{canHex ? 'Loading…' : 'Binary file. Use F4 or Enter to open it with another program.'}</p>
          ) : shown ? (
            <pre ref={ref} tabIndex={0} className="viewer-text hljs" dangerouslySetInnerHTML={{ __html: shown.html }} />
          ) : (
            <pre ref={ref} tabIndex={0} className="viewer-text">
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
