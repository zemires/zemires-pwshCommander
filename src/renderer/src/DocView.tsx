// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Rendered views of text files in the F3 viewer (#169): Markdown as a document (the agent pane's renderer: no raw
// HTML, no web images loaded, web links open in the browser; DocLinks.tsx: anchors, other files, local images), CSV/TSV as a table (only the rows in view are drawn), and
// font files as a sample sheet. The viewer keeps the source a key (R) away.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { mediaVersion } from '@shared/media'
import type { ViewerRequest } from '@shared/viewer'
import { CodeBlock, Markdown } from './AgentMarkdown'
import { DocContext, type DocContextValue } from './DocLinks'
import { anchorIds } from './lib/docLinks'
import { columnWidths, parseCsv, sniffDelimiter, splitFrontMatter } from './lib/docView'
import { FrontMatterTable } from './MarkdownBlocks'
import { readFontInfo, SAMPLE_SIZES, type FontInfo, type ReadBytes } from './lib/fontInfo'

/** Opens another Markdown file in a viewer window, at `anchor` ('' = its start); rejects when it cannot be read. */
export type OpenDoc = (path: string, anchor: string) => Promise<void>

/** Image URLs of this page: with a document's read number, one no other viewer window had. */
const IMAGE_VERSION = mediaVersion()

/**
 * A Markdown file as a document, Mermaid fences drawn as diagrams (#189); `zoom` scales its text and its diagrams
 * (fitted to the width up to 100 %, wider ones scroll past it). YAML front matter shows as a table above it (#191). Its links and images: DocLinks.tsx. `path`: '' for text
 * with no file; `version`: a number per read of the file; `anchor`: where it opens.
 */
export function MarkdownDoc({
  text,
  zoom = 1,
  path,
  provider,
  content = false,
  version,
  anchor,
  request,
  open,
}: {
  text: string
  zoom?: number
  path: string
  provider: string
  content?: boolean
  version: number
  anchor?: string
  request?: ViewerRequest
  open?: OpenDoc
}): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const { front, body } = useMemo(() => splitFrontMatter(text), [text])
  const jump = useCallback((to: string): void => {
    const el = box.current
    if (!el) return
    if (to === '' || to.toLowerCase() === 'top') {
      el.scrollTop = 0
      return
    }
    for (const id of anchorIds(to)) {
      const target = el.querySelector(`[id="${CSS.escape(id)}"]`)
      if (!target) continue
      el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - 8
      return
    }
  }, [])
  useEffect(() => {
    box.current?.focus()
    if (anchor) jump(anchor)
  }, [anchor, jump])
  const doc = useMemo<DocContextValue>(
    () => ({
      path,
      provider,
      content,
      version: `${IMAGE_VERSION}.${version}`,
      request,
      jump,
      open:
        open &&
        ((to, at) => {
          setError(null)
          open(to, at).catch((err: Error) => setError(`Cannot open ${to}: ${err.message}`))
        }),
    }),
    [path, provider, content, version, request, jump, open],
  )
  return (
    <DocContext.Provider value={doc}>
      {error && (
        <p className="dialog-message is-error" role="alert">
          {error}
        </p>
      )}
      <div
        ref={box}
        tabIndex={0}
        className={`viewer-doc viewer-md${zoom > 1 ? ' is-zoomed' : ''}`}
        style={{ fontSize: `calc(0.9375rem * ${zoom})`, '--md-zoom': zoom } as React.CSSProperties}
      >
        {front && (front.rows === null ? <CodeBlock lang="yaml" text={front.source} /> : front.rows.length > 0 && <FrontMatterTable rows={front.rows} />)}
        <Markdown text={body} diagrams />
      </div>
    </DocContext.Provider>
  )
}

const BASE_ROW_PX = 22

/** The table of a CSV/TSV text. */
export function useCsv(text: string, tsv: boolean): { rows: string[][]; delimiter: string } {
  return useMemo(() => {
    const delimiter = sniffDelimiter(text, tsv ? '\t' : ',')
    return { rows: parseCsv(text, delimiter), delimiter }
  }, [text, tsv])
}

/**
 * A CSV/TSV table: the first row as its header (sticky), row numbers, cells cut to one line (hover: all of it).
 * `zoom` scales the text and the rows.
 */
export function CsvTable({ rows, zoom = 1 }: { rows: string[][]; zoom?: number }): React.JSX.Element {
  const ROW_PX = Math.max(8, Math.round(BASE_ROW_PX * zoom))
  const box = useRef<HTMLDivElement>(null)
  const [top, setTop] = useState(0)
  const [height, setHeight] = useState(600)
  useEffect(() => box.current?.focus(), [])
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setHeight(el.clientHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const [header, ...body] = rows
  const widths = useMemo(() => columnWidths(rows), [rows])
  const digits = String(body.length).length
  const columns = `${digits + 2}ch ${widths.map((w) => `${w + 2}ch`).join(' ')}`
  const width = digits + 2 + widths.reduce((sum, w) => sum + w + 2, 0)
  const first = Math.max(0, Math.floor(top / ROW_PX) - 5)
  const last = Math.min(body.length, Math.ceil((top + height) / ROW_PX) + 5)
  const cells = (row: readonly string[]): React.JSX.Element[] => widths.map((_, i) => <span key={i} title={row[i]}>{row[i] ?? ''}</span>)
  return (
    <div
      ref={box}
      tabIndex={0}
      className="viewer-doc viewer-table"
      style={{ '--csv-row': `${ROW_PX}px`, fontSize: `calc(0.8125rem * ${zoom})` } as React.CSSProperties}
      onScroll={(e) => setTop(e.currentTarget.scrollTop)}
    >
      <div className="csv-grid" style={{ '--csv-cols': columns, width: `max(100%, ${width}ch)` } as React.CSSProperties}>
        <div className="csv-row is-head">
          <span className="csv-num">#</span>
          {cells(header ?? [])}
        </div>
        <div className="csv-body" style={{ height: body.length * ROW_PX }}>
          {body.slice(first, last).map((row, k) => (
            <div key={first + k} className="csv-row" style={{ top: (first + k) * ROW_PX }}>
              <span className="csv-num">{first + k + 1}</span>
              {cells(row)}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

const SAMPLE = 'The quick brown fox jumps over the lazy dog. 0123456789'
const CHARSET = ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz', '0123456789 .,:;!?&@#%*()[]{}<>/\\|+-=_"\'', 'ÀÉÎÕÜ àéîõü ÆØÅ æøå ß € £ ¥ — “” ‘’ …']

/** A CSS family name per font URL, so two fonts viewed in a row never share one. */
function familyFor(url: string): string {
  let h = 0
  for (let i = 0; i < url.length; i++) h = (Math.imul(h, 31) + url.charCodeAt(i)) | 0
  return `pcview-${(h >>> 0).toString(36)}`
}

/**
 * A font file: its names (from its `name` table, read through `read`), the character set and a sample at
 * several sizes; the sample text can be typed over.
 */
export function FontPreview({ url, read, zoom = 1 }: { url: string; read?: ReadBytes; zoom?: number }): React.JSX.Element {
  const family = familyFor(url)
  // The URL loaded (or failed): a reload brings a new one.
  const [loaded, setLoaded] = useState<{ url: string; ok: boolean } | null>(null)
  const [info, setInfo] = useState<{ url: string; info: FontInfo | null } | null>(null)
  const [sample, setSample] = useState(SAMPLE)
  useEffect(() => {
    let live = true
    const face = new FontFace(family, `url("${url}")`)
    face.load().then(
      (f) => {
        if (!live) return
        document.fonts.add(f)
        setLoaded({ url, ok: true })
      },
      () => live && setLoaded({ url, ok: false }),
    )
    return () => {
      live = false
      document.fonts.delete(face)
    }
  }, [url, family])
  useEffect(() => {
    if (!read) return
    let live = true
    readFontInfo(read).then(
      (i) => live && setInfo({ url, info: i }),
      () => live && setInfo({ url, info: null }),
    )
    return () => {
      live = false
    }
  }, [read, url])
  if (loaded?.url !== url) return <p className="dialog-message">Loading…</p>
  if (!loaded.ok) return <p className="dialog-message">This font cannot be shown here. Enter opens it with its program.</p>
  const names = info?.url === url ? info.info : null
  const face = { fontFamily: `"${family}", var(--font-sans)` }
  return (
    <div className="viewer-font" style={{ zoom }}>
      {names && (
        <p className="viewer-font-name">
          {names.full || `${names.family} ${names.style}`}
          {names.version ? <span> · version {names.version}</span> : null}
        </p>
      )}
      <input
        className="input viewer-font-sample"
        aria-label="Sample text"
        spellCheck={false}
        value={sample}
        onChange={(e) => setSample(e.target.value)}
        onKeyDown={(e) => {
          // Typing belongs to the box (1, 3, q, PgUp…); Esc and F-keys stay the viewer's.
          if (e.key !== 'Escape' && !/^F\d+$/.test(e.key)) e.stopPropagation()
        }}
      />
      <div className="viewer-font-chars" style={face}>
        {CHARSET.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      {SAMPLE_SIZES.map((size) => (
        <div key={size} className="viewer-font-size">
          <span>{size}</span>
          <p style={{ ...face, fontSize: size }}>{sample || SAMPLE}</p>
        </div>
      ))}
    </div>
  )
}
