// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FileHead } from '@shared/protocol'
import type { SearchItem } from '@shared/ipc'
import { store } from './store'
import { useStore } from './useStore'
import { getIcon, iconKey, useIconVersion } from './lib/icons'
import { chord } from './lib/keys'
import { listMetrics } from './lib/layout'
import { askText, fullPath, type Piece, resultPieces, statusText } from './lib/goto'
import type { CursorMove } from './lib/cursor'

/** The preview waits for the cursor to rest, so holding Down reads no files. */
const PREVIEW_MS = 80
/** What the preview reads of a file: a few screens. F3 shows the rest. */
const PREVIEW_BYTES = 128 * 1024

type Action = Parameters<typeof store.gotoAction>[0]

/** The popup's keys, besides those the user's keymap has for the same actions. */
const KEYS: Record<string, Action> = { Enter: 'open', 'Ctrl+Enter': 'commandLine', F3: 'view', 'Alt+F3': 'viewWindow', F4: 'edit', 'Alt+F7': 'list' }
const ACTIONS: Record<string, Action> = { view: 'view', viewWindow: 'viewWindow', edit: 'edit', find: 'list', nameToCmd: 'commandLine', pathToCmd: 'commandLine' }
const MOVES: Record<string, CursorMove> = { Up: 'cursorUp', Down: 'cursorDown', PageUp: 'pageUp', PageDown: 'pageDown', 'Ctrl+Home': 'home', 'Ctrl+End': 'end' }

/** Go to file (Ctrl+G): a few letters find a file of the repository or folder, with its content beside it. */
export function GoToFile(): React.JSX.Element | null {
  const g = useStore((s) => s.goto)
  const covered = useStore((s) => s.dialog !== null || s.contextMenu !== null)
  const fontSize = useStore((s) => s.config.listFontSize)
  const showIcons = useStore((s) => s.config.showIcons)
  useIconVersion()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const row = listMetrics(fontSize, showIcons).row
  const open = g !== null

  // The keyboard while open, and again after the viewer on top of it closes.
  useEffect(() => {
    if (open && !covered) input.current?.focus()
  }, [open, covered])

  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const ro = new ResizeObserver(() => (store.listPage = Math.max(1, Math.floor(el.clientHeight / row) - 1)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [open, row])

  const cursor = g?.cursor ?? 0
  const items = g?.items
  useLayoutEffect(() => {
    list.current?.querySelector('.is-cursor')?.scrollIntoView({ block: 'nearest' })
  }, [cursor, items])

  if (!g) return null
  const root = g.place?.root ?? ''
  const cloud = g.place?.kind === 'cloud'
  const current = g.items[g.cursor]

  const onKeyDown = (ev: React.KeyboardEvent): void => {
    const s = store.get()
    if (s.dialog || s.contextMenu) return
    ev.stopPropagation()
    // An input method's own keys (its Enter picks a word).
    if (ev.nativeEvent.isComposing) return
    const c = chord(ev.nativeEvent)
    if (!c) return
    const bound = store.keymap.get(c)
    const run = (f: () => void): void => {
      ev.preventDefault()
      f()
    }
    if (c === 'Esc' || bound === 'goToFile') return run(() => store.closeGoto())
    if (g.ask) return c === 'Enter' ? run(() => store.gotoAgree()) : undefined
    if (MOVES[c]) return run(() => store.gotoMove(MOVES[c]))
    if (c === 'Ctrl+R' || bound === 'reread') return run(() => store.gotoRescan())
    const action = (bound && ACTIONS[bound]) || KEYS[c]
    if (action) run(() => store.gotoAction(action))
    // Tab stays in the popup: its input is the only stop.
    else if (c === 'Tab' || c === 'Shift+Tab') ev.preventDefault()
  }

  return (
    <div
      className="overlay list-overlay"
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget) store.closeGoto()
      }}
    >
      <div className="list-popup goto" role="dialog" aria-label="Go to file" onKeyDown={onKeyDown}>
        <header className="list-head">
          <span className="list-title" title={root}>
            Go to file{root && <span className="goto-root">{root}</span>}
          </span>
          {!g.ask && <span className="list-count">{g.error ? '' : statusText(g)}</span>}
          <button type="button" className="list-close" tabIndex={-1} aria-label="Close" title="Close (Esc)" onClick={() => store.closeGoto()}>
            ×
          </button>
        </header>
        <input
          ref={input}
          className="goto-input"
          value={g.text}
          placeholder="Part of a name or path; several words in any order"
          aria-label="File name or path"
          role="combobox"
          aria-expanded={g.items.length > 0}
          aria-controls="goto-list"
          aria-activedescendant={current ? `goto-${g.cursor}` : undefined}
          spellCheck={false}
          autoComplete="off"
          onChange={(ev) => store.gotoType(ev.target.value)}
        />
        {g.ask && g.place ? (
          <div className="goto-ask">
            <p>{askText(g.place)}</p>
            <button type="button" className="button is-primary" tabIndex={-1} onMouseDown={(ev) => ev.preventDefault()} onClick={() => store.gotoAgree()}>
              Index {root}
            </button>
          </div>
        ) : (
          <div className="goto-body">
            <div ref={list} id="goto-list" className="goto-list" role="listbox" aria-label="Files" style={{ '--goto-row': `${row}px` } as React.CSSProperties}>
              {g.error ? (
                <p className="list-empty">{g.error}. Ctrl+R tries again.</p>
              ) : g.items.length === 0 && g.started && !g.busy ? (
                <p className="list-empty">No file matches.</p>
              ) : (
                g.items.map((it, i) => <Result key={it.p} item={it} index={i} root={root} icons={showIcons} isCursor={i === g.cursor} />)
              )}
            </div>
            <Preview path={current ? fullPath(root, current) : ''} stamp={current?.m ?? 0} cloud={cloud} />
          </div>
        )}
        <footer className="list-foot">
          {g.ask ? (
            <span><kbd>Enter</kbd> index this folder</span>
          ) : (
            <>
              <span><kbd>Enter</kbd> go to file</span>
              <span><kbd>F3</kbd> view</span>
              <span><kbd>F4</kbd> edit</span>
              <span><kbd>Ctrl+Enter</kbd> path to command line</span>
              <span><kbd>Alt+F7</kbd> results as list</span>
              <span><kbd>Ctrl+R</kbd> read again</span>
            </>
          )}
          <span><kbd>Esc</kbd> close</span>
        </footer>
      </div>
    </div>
  )
}

function Pieces({ of }: { of: Piece[] }): React.JSX.Element {
  return <>{of.map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : p.text))}</>
}

function Result({ item, index, root, icons, isCursor }: { item: SearchItem; index: number; root: string; icons: boolean; isCursor: boolean }): React.JSX.Element {
  const { name, folder } = resultPieces(item)
  const at = item.p.lastIndexOf('/')
  let icon = ''
  if (icons) {
    const entry = { n: item.p.slice(at + 1), d: false, s: item.s, m: item.m * 1000, a: '' }
    const req = iconKey(entry, at < 0 ? root : fullPath(root, { ...item, p: item.p.slice(0, at) }), 'FileSystem')
    icon = req ? (getIcon(req) ?? '') : ''
  }
  return (
    <div
      id={`goto-${index}`}
      className={`goto-row${isCursor ? ' is-cursor' : ''}`}
      role="option"
      aria-selected={isCursor}
      title={item.p.replace(/\//g, '\\')}
      onMouseDown={(ev) => {
        // The input keeps the keyboard.
        ev.preventDefault()
        if (ev.button === 0) store.gotoCursor(index)
      }}
      onDoubleClick={() => store.gotoAction('open')}
    >
      {icons && (icon ? <img className="c-icon" src={icon} alt="" draggable={false} /> : <span className="c-icon" />)}
      <span className="goto-name"><Pieces of={name} /></span>
      <span className="goto-folder"><Pieces of={folder} /></span>
    </div>
  )
}

type Shown = { path: string; head: FileHead | null; html: string | null; error: string | null }

/** The start of the file at the cursor. Not in a cloud folder: reading a file there may download it. */
function Preview({ path, stamp, cloud }: { path: string; stamp: number; cloud: boolean }): React.JSX.Element {
  const [shown, setShown] = useState<Shown | null>(null)
  useEffect(() => {
    if (!path || cloud) return
    let live = true
    const timer = setTimeout(() => {
      window.pc.request('read', { path, max: PREVIEW_BYTES }).then(
        async (head) => {
          if (!live) return
          setShown({ path, head, html: null, error: null })
          if (head.binary || head.text === null) return
          const m = await import('./lib/highlight')
          const html = m.highlight(head.text, path)?.html
          if (live && html) setShown({ path, head, html, error: null })
        },
        (e: Error) => live && setShown({ path, head: null, html: null, error: e.message }),
      )
    }, PREVIEW_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [path, stamp, cloud])

  const note = (text: string): React.JSX.Element => <p className="goto-preview goto-note">{text}</p>
  if (!path) return note('')
  if (cloud) return note('No preview in a cloud folder: it could download the file. F3 shows it.')
  // The file before stays until the next one is read, so moving on does not flicker.
  if (!shown) return note('')
  if (shown.error) return note(shown.error)
  if (!shown.head || shown.head.binary || shown.head.text === null) return note('Not a text file. F3 shows it.')
  // A new element per file: it starts at the top.
  return shown.html ? (
    // highlight.js escapes the text (lib/highlight.ts).
    <pre key={shown.path} className="goto-preview viewer-text hljs" dangerouslySetInnerHTML={{ __html: shown.html }} />
  ) : (
    <pre key={shown.path} className="goto-preview viewer-text">{shown.head.text}</pre>
  )
}
