import { useEffect, useMemo, useRef, useState } from 'react'
import { store, type Dialog, type MenuItem } from './store'
import { useStore } from './useStore'
import { formatBytes } from './lib/entries'
import { languageFor } from './lib/languages'
import { Settings } from './Settings'
import { About } from './About'
import { FindDialog } from './FindDialog'

export function DialogHost(): React.JSX.Element | null {
  const d = useStore((s) => s.dialog)
  if (!d) return null
  const close = (): void => store.openDialog(null)
  // Settings preview live; clicking outside must revert them like Cancel does, so only its own buttons close it.
  return (
    <div className="overlay" onMouseDown={d.kind === 'settings' ? undefined : close}>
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
    d.onSubmit(v)
  }
  const asJob = (): void => {
    const v = ref.current?.value ?? ''
    close()
    d.onJob?.(v)
  }
  const canJob = d.onJob !== undefined
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <label className="dialog-label">
        {d.label}
        <input
          ref={ref}
          className="input"
          defaultValue={d.value}
          spellCheck={false}
          onKeyDown={(e) => {
            if (e.key === 'Escape') close()
            else if (e.key === 'Enter' && e.shiftKey && canJob) {
              e.preventDefault()
              asJob()
            }
          }}
        />
      </label>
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
            <span>{i.label}</span>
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
  return (
    <div
      className="viewer"
      onKeyDown={(e) => {
        if (e.key === 'Escape' || e.key === 'F3' || e.key === 'q') {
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
          <p className="viewer-meta">
            {formatBytes(d.head.size)} B{d.head.truncated ? ' · showing the first 4 MB' : ''}
            {shown ? ` · ${shown.language}` : ''}
            {' · '}Esc to close
          </p>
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
