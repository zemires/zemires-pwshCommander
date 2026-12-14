import { useEffect, useMemo, useRef, useState } from 'react'
import type { OverwriteAnswer, OverwriteFacts } from '@shared/protocol'
import { store, type Dialog, type MenuItem } from './store'
import { useStore } from './useStore'
import { formatBytes } from './lib/entries'
import { languageFor } from './lib/languages'
import { FIND_LIMIT, findAll, matchFrom, stepMatch } from './lib/textFind'
import { Settings } from './Settings'
import { About } from './About'
import { FindDialog } from './FindDialog'
import { FormDialog } from './FormDialog'
import { Mn, handleAccel } from './Accel'

export function DialogHost(): React.JSX.Element | null {
  const d = useStore((s) => s.dialog)
  if (!d) return null
  const close = (): void => store.openDialog(null)
  // Settings preview live; clicking outside must revert them like Cancel does, so only its own buttons close it.
  // An overwrite question must be answered: an operation waits for it. A plugin's form closes with its own Cancel
  // (the bridge forgets it then), and a stray click must not lose what was typed.
  return (
    <div className="overlay" onMouseDown={d.kind === 'settings' || d.kind === 'overwrite' || d.kind === 'form' ? undefined : close}>
      <div
        className={`dialog dialog-${d.kind}`}
        role="dialog"
        aria-label={d.title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 className="dialog-title">{d.title}</h2>
        {d.kind === 'confirm' && <Confirm d={d} close={close} />}
        {d.kind === 'input' && <Input d={d} close={close} />}
        {d.kind === 'menu' && <Menu d={d} close={close} />}
        {d.kind === 'viewer' && <Viewer d={d} close={close} />}
        {d.kind === 'settings' && <Settings close={close} />}
        {d.kind === 'about' && <About close={close} />}
        {d.kind === 'find' && <FindDialog d={d} close={close} />}
        {d.kind === 'overwrite' && <Overwrite d={d} />}
        {d.kind === 'form' && <FormDialog key={`${d.form.session}:${d.form.e.id}`} d={d} />}
      </div>
    </div>
  )
}

type Of<K extends Dialog['kind']> = Extract<Dialog, { kind: K }>

/** Runs the operation as a background job (Start-PcJob) instead of in the foreground. */
function JobButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <>
      <button type="button" className="btn btn-ghost" title="Run in the background with progress (Shift+Enter)" onClick={onClick}>
        As job <kbd>Shift+Enter</kbd>
      </button>
      <span className="spacer" />
    </>
  )
}

function Confirm({ d, close }: { d: Of<'confirm'>; close: () => void }): React.JSX.Element {
  const ok = useRef<HTMLButtonElement>(null)
  useEffect(() => ok.current?.focus(), [])
  const confirm = (): void => {
    close()
    d.onConfirm()
  }
  const job = d.onJob
    ? (): void => {
        close()
        d.onJob?.()
      }
    : undefined
  const cancel = (): void => {
    close()
    d.onCancel?.()
  }
  return (
    <div
      onKeyDown={(e) => {
        if (e.key === 'Escape') cancel()
        else if (e.key === 'Enter' && e.shiftKey && job) {
          e.preventDefault()
          job()
        }
      }}
    >
      <p className="dialog-message">{d.message}</p>
      {d.detail && <pre className="dialog-detail">{d.detail}</pre>}
      <div className="dialog-actions">
        {job && <JobButton onClick={job} />}
        <button className="btn" onClick={cancel}>
          Cancel
        </button>
        <button ref={ok} className={`btn ${d.danger ? 'btn-danger' : 'btn-primary'}`} onClick={confirm}>
          {d.confirmLabel}
        </button>
      </div>
    </div>
  )
}

function Input({ d, close }: { d: Of<'input'>; close: () => void }): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  const [option, setOption] = useState(d.option?.checked ?? false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    if (d.select) el.setSelectionRange(d.select[0], d.select[1])
    else el.select()
  }, [d])
  const submit = (): void => {
    const v = ref.current?.value ?? ''
    close()
    d.onSubmit(v, option)
  }
  const asJob = (): void => {
    const v = ref.current?.value ?? ''
    close()
    d.onJob?.(v, option)
  }
  const canJob = d.onJob !== undefined
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
      onKeyDown={(e) => {
        // Alt+O: the checkbox, without leaving the input.
        if (handleAccel(e)) return
        if (e.key === 'Escape') close()
        else if (e.key === 'Enter' && e.shiftKey && canJob) {
          e.preventDefault()
          asJob()
        }
      }}
    >
      <label className="dialog-label">
        {d.label}
        <input ref={ref} className="input" defaultValue={d.value} spellCheck={false} />
      </label>
      {d.option && (
        <label className="dialog-check" title="Alt+O">
          <input type="checkbox" className="checkbox" checked={option} data-accel="o" onChange={(e) => setOption(e.target.checked)} />
          <Mn k="o">{d.option.label}</Mn>
          <kbd>Alt+O</kbd>
        </label>
      )}
      <div className="dialog-actions">
        {canJob && <JobButton onClick={asJob} />}
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary">
          OK
        </button>
      </div>
    </form>
  )
}

const OVERWRITE_BUTTONS: { answer: OverwriteAnswer; label: string; key: string; primary?: boolean }[] = [
  { answer: 'cancel', label: 'Cancel', key: 'Esc' },
  { answer: 'skipAll', label: 'Skip all', key: 'K' },
  { answer: 'skip', label: 'Skip', key: 'S' },
  { answer: 'overwriteAll', label: 'Overwrite all', key: 'A' },
  { answer: 'overwrite', label: 'Overwrite', key: 'Enter', primary: true },
]

const KEY_ANSWERS: Record<string, OverwriteAnswer> = { o: 'overwrite', a: 'overwriteAll', s: 'skip', k: 'skipAll' }

function Facts({ label, f, other }: { label: string; f: OverwriteFacts; other: OverwriteFacts }): React.JSX.Element {
  const when = f.time === null ? '' : new Date(f.time).toLocaleString()
  // Which one is newer, as in Total Commander's question.
  const newer = f.time !== null && other.time !== null && f.time > other.time + 2000
  return (
    <>
      <dt>{label}</dt>
      <dd>
        {f.size === null ? '' : `${formatBytes(f.size)} (${f.size.toLocaleString()} bytes)`}
        {when && <span className="overwrite-time">{when}</span>}
        {newer && <span className="overwrite-newer">newer</span>}
      </dd>
    </>
  )
}

/**
 * An operation waits: an item exists at the target. The answer goes to the session that asked; "all" answers
 * last for the rest of that operation. Esc cancels it (what was done so far stays).
 */
function Overwrite({ d }: { d: Of<'overwrite'> }): React.JSX.Element {
  const ok = useRef<HTMLButtonElement>(null)
  useEffect(() => ok.current?.focus(), [d])
  const { e, session } = d.ask
  const answer = (a: OverwriteAnswer): void => store.answerOverwrite(d.ask, a)
  const sessions = useStore((s) => s.sessions)
  const tab = sessions.length > 1 ? sessions.findIndex((s) => s.id === session) + 1 : 0
  return (
    <div
      onKeyDown={(ev) => {
        if (ev.key === 'Escape') answer('cancel')
        else if (!ev.ctrlKey && !ev.altKey && KEY_ANSWERS[ev.key.toLowerCase()]) answer(KEY_ANSWERS[ev.key.toLowerCase()])
        else return
        ev.preventDefault()
      }}
    >
      <p className="dialog-message">
        {e.job ? (
          <>
            The job <strong>{e.job}</strong> would overwrite an existing file:
          </>
        ) : (
          'This file exists already. Overwrite it?'
        )}
      </p>
      <pre className="dialog-detail">{e.target}</pre>
      <dl className="overwrite-facts">
        <Facts label="New" f={e.src} other={e.dst} />
        <Facts label="Existing" f={e.dst} other={e.src} />
      </dl>
      {tab > 0 && <p className="dialog-hint">PowerShell session {tab}</p>}
      <div className="dialog-actions">
        {OVERWRITE_BUTTONS.map((b) => (
          <button
            key={b.answer}
            ref={b.primary ? ok : undefined}
            className={`btn ${b.primary ? 'btn-primary' : ''}`}
            title={b.key}
            onClick={() => answer(b.answer)}
          >
            {b.label} <kbd>{b.key}</kbd>
          </button>
        ))}
      </div>
    </div>
  )
}

function Menu({ d, close }: { d: Of<'menu'>; close: () => void }): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [index, setIndex] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const items = useMemo(() => {
    const f = filter.toLowerCase()
    return f ? d.items.filter((i) => i.label.toLowerCase().includes(f)) : d.items
  }, [d.items, filter])

  useEffect(() => {
    if (d.filter) filterRef.current?.focus()
    else root.current?.focus()
  }, [d.filter])

  const choose = (i: MenuItem | undefined): void => {
    if (!i) return
    close()
    i.run()
  }

  return (
    <div
      ref={root}
      tabIndex={-1}
      className="menu"
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') setIndex((i) => Math.min(items.length - 1, i + 1))
        else if (e.key === 'ArrowUp') setIndex((i) => Math.max(0, i - 1))
        else if (e.key === 'Enter') choose(items[index])
        else if (e.key === 'Escape') close()
        else if (!d.filter && e.key.length === 1) {
          // Drive menu: press the drive letter.
          const hit = items.find((i) => i.label.toLowerCase().startsWith(e.key.toLowerCase()))
          if (hit) choose(hit)
          return
        } else return
        e.preventDefault()
      }}
    >
      {d.filter && (
        <input
          ref={filterRef}
          className="input"
          placeholder="Type to filter"
          value={filter}
          spellCheck={false}
          onChange={(e) => {
            setFilter(e.target.value)
            setIndex(0)
          }}
        />
      )}
      <ul className="menu-list">
        {items.map((i, n) => (
          <li
            key={i.label + n}
            className={n === index ? 'is-current' : ''}
            onMouseEnter={() => setIndex(n)}
            onMouseDown={() => choose(i)}
          >
            {i.icon ? (
              <span className="menu-label">
                <span className="menu-icon" aria-hidden="true">
                  {'glyph' in i.icon ? (
                    i.icon.glyph
                  ) : (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d={i.icon.path} />
                    </svg>
                  )}
                </span>
                <span>{i.label}</span>
              </span>
            ) : (
              <span>{i.label}</span>
            )}
            {i.hint && <kbd>{i.hint}</kbd>}
          </li>
        ))}
        {items.length === 0 && <li className="menu-empty">Nothing matches</li>}
      </ul>
    </div>
  )
}

type Highlighted = import('./lib/highlight').Highlighted

/** Images fit the viewer (click for actual size); video and audio play with the native controls. */
function MediaView({ title, media }: { title: string; media: NonNullable<Of<'viewer'>['media']> }): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState(true)
  const [info, setInfo] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    // Video/audio take focus themselves (Space plays, arrows seek); images leave it on the box.
    const el = box.current?.querySelector<HTMLElement>('video, audio') ?? box.current
    el?.focus()
  }, [media.url])
  const fail = (): void => setFailed(true)
  const hint = media.kind === 'image' ? ' · click: fit / actual size' : ''
  return (
    <>
      <p className="viewer-meta">
        {info && `${info} · `}
        {formatBytes(media.size)} B{hint} · PgUp/PgDn previous/next file · Esc to close
      </p>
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

function Viewer({ d, close }: { d: Of<'viewer'>; close: () => void }): React.JSX.Element {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => ref.current?.focus(), [d.head])
  // Highlighting loads with its module on first use; the plain text shows until it is ready.
  const text = d.head && !d.head.binary ? d.head.text : null
  const [hl, setHl] = useState<{ text: string; result: Highlighted | null } | null>(null)
  useEffect(() => {
    if (text === null || !languageFor(d.title)) return
    let live = true
    void import('./lib/highlight').then((m) => live && setHl({ text, result: m.highlight(text, d.title) }))
    return () => {
      live = false
    }
  }, [text, d.title])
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
        if (text !== null && ((e.ctrlKey && e.key.toLowerCase() === 'f') || e.key === 'F7' || e.key === '/')) {
          e.preventDefault()
          focusFind()
        } else if (e.key === 'F3' && find.count > 0) {
          // As in TC's lister: F3 / Shift+F3 find the next / previous match once there is a search.
          e.preventDefault()
          find.step(e.shiftKey ? -1 : 1)
        } else if (e.key === 'Escape' || e.key === 'F3' || e.key === 'q') {
          e.preventDefault()
          close()
        } else if (e.key === 'PageDown' || e.key === 'PageUp') {
          // Like TC's lister: the next/previous file of the panel. In text, PgUp/PgDn scroll.
          if (!d.media && d.head && !d.head.binary) return
          e.preventDefault()
          store.viewStep(e.key === 'PageDown' ? 1 : -1)
        }
      }}
    >
      {d.error && <p className="dialog-message is-error">{d.error}</p>}
      {!d.error && d.media && <MediaView key={d.title} title={d.title} media={d.media} />}
      {!d.error && !d.media && !d.head && <p className="dialog-message">Loading…</p>}
      {d.head && (
        <>
          <div className="viewer-bar">
            <p className="viewer-meta">
              {formatBytes(d.head.size)} B{d.head.truncated ? ' · showing the first 4 MB' : ''}
              {shown ? ` · ${shown.language}` : ''}
              {' · '}Esc to close
            </p>
            {!d.head.binary && (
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
          </div>
          {d.head.binary ? (
            <p className="dialog-message">Binary file. Use F4 or Enter to open it with another program.</p>
          ) : shown ? (
            <pre ref={ref} tabIndex={0} className="viewer-text hljs" dangerouslySetInnerHTML={{ __html: shown.html }} />
          ) : (
            <pre ref={ref} tabIndex={0} className="viewer-text">
              {d.head.text}
            </pre>
          )}
        </>
      )}
      {(!d.head || d.head.binary) && (
        <div className="dialog-actions">
          <button className="btn" onClick={close} autoFocus>
            Close
          </button>
        </div>
      )}
    </div>
  )
}
