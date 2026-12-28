// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Richer blocks of rendered Markdown (#191), all as React elements: GitHub alerts, a document's front matter,
// terminal output in colour, diffs by line and foldable directory trees. The parsing is in lib/ (pure).
import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AlertKind } from './lib/alerts'
import { ansiToSpans } from './lib/ansi'
import { diffLines } from './lib/diff'
import { peekIcon, useIconVersion } from './lib/icons'
import { parseTree, treeKey, treeRows, type TreeNode, type TreeRow } from './lib/tree'

const noFocus = (e: React.MouseEvent): void => e.preventDefault()

/** The copy button in a block's corner (shown while the mouse is over it). */
export function CopyButton({ text }: { text: string }): React.JSX.Element {
  return (
    <button className="agent-code-copy" title="Copy" tabIndex={-1} onMouseDown={noFocus} onClick={() => void navigator.clipboard.writeText(text)}>
      copy
    </button>
  )
}

/** An icon of 24 by 24, drawn in the text's colour. */
function Glyph({ d }: { d: string }): React.JSX.Element {
  return (
    <svg className="md-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

const ALERTS: Record<AlertKind, { title: string; icon: string }> = {
  note: { title: 'Note', icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 8v.01' },
  tip: { title: 'Tip', icon: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5.9 1 1 1.6h5c.1-.6.4-1.1 1-1.6A6 6 0 0 0 12 3z' },
  important: { title: 'Important', icon: 'M4 4h16v13h-8l-4 4v-4H4zM12 7v4M12 14v.01' },
  warning: { title: 'Warning', icon: 'M12 4 2.5 20h19zM12 10v4M12 17v.01' },
  caution: { title: 'Caution', icon: 'M8 3h8l5 5v8l-5 5H8l-5-5V8zM12 8v5M12 16v.01' },
}

/** A callout: its icon and title, then the rest of the quote. */
export function Alert({ kind, children }: { kind: AlertKind; children?: React.ReactNode }): React.JSX.Element {
  return (
    <blockquote className={`md-alert md-alert-${kind}`}>
      <p className="md-alert-title">
        <Glyph d={ALERTS[kind].icon} />
        {ALERTS[kind].title}
      </p>
      {children}
    </blockquote>
  )
}

/** A document's front matter as a table of properties, like the facts of the explain viewer. */
export function FrontMatterTable({ rows }: { rows: readonly [key: string, value: string][] }): React.JSX.Element {
  return (
    <table className="explain-facts md-front-matter" aria-label="Properties">
      <tbody>
        {rows.map(([key, value], i) => (
          <tr key={i}>
            <th scope="row">{key}</th>
            <td>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** Terminal output in its colours. */
export function AnsiText({ text }: { text: string }): React.JSX.Element {
  const spans = useMemo(() => ansiToSpans(text), [text])
  return (
    <>
      {spans.map((s, i) =>
        s.st ? (
          <span key={i} style={s.st}>
            {s.text}
          </span>
        ) : (
          s.text
        ),
      )}
    </>
  )
}

/**
 * A diff by line, for a <pre>. The line numbers are in CSS (`data-nums`), so the element's text is the diff itself:
 * the viewer's find counts in it, and a selection copies it.
 */
export const DiffText = memo(function DiffText({ text }: { text: string }): React.JSX.Element {
  const lines = useMemo(() => diffLines(text), [text])
  const digits = String(lines.reduce((max, l) => Math.max(max, l.old ?? 0, l.new ?? 0), 0)).length
  const numbered = lines.some((l) => l.old !== undefined || l.new !== undefined)
  const pad = (n: number | undefined): string => String(n ?? '').padStart(digits)
  return (
    <span className="diff-lines" style={{ '--diff-gutter': numbered ? `${2 * digits + 3}ch` : '0ch' } as React.CSSProperties}>
      {lines.map((l, i) => {
        const marked = l.kind === 'add' || l.kind === 'del'
        const end = i < lines.length - 1 ? '\n' : ''
        return (
          <span key={i} className={`diff-line is-${l.kind}`} data-nums={l.old !== undefined || l.new !== undefined ? `${pad(l.old)} ${pad(l.new)}` : undefined}>
            {marked && <span className="diff-mark">{l.text[0]}</span>}
            {(marked ? l.text.slice(1) : l.text) + end}
          </span>
        )
      })}
    </span>
  )
})

const FOLDER = 'M3 6h6l2 2h10v11H3z'
const FILE = 'M6 3h8l4 4v14H6zM14 3v4h4'

/** A folder's or file's icon: the panels' when they have fetched it already, else a generic one (viewer windows have none). */
function TreeIcon({ node }: { node: TreeNode }): React.JSX.Element {
  const icon = peekIcon(node.name, node.dir)
  return icon ? <img className="md-glyph" src={icon} alt="" draggable={false} /> : <Glyph d={node.dir ? FOLDER : FILE} />
}

/** A directory tree that folds: a click, or Left/Right (Up/Down move). `children`: the plain code block, for text that is no tree. */
export function TreeBlock({ text, children }: { text: string; children: React.ReactNode }): React.JSX.Element {
  useIconVersion()
  const id = useId()
  const box = useRef<HTMLDivElement>(null)
  const nodes = useMemo(() => parseTree(text), [text])
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [cursor, setCursor] = useState<string | null>(null)
  const rows = useMemo(() => (nodes ? treeRows(nodes, folds) : []), [nodes, folds])
  useLayoutEffect(() => {
    if (cursor !== null) box.current?.querySelector('.is-cursor')?.scrollIntoView({ block: 'nearest' })
  }, [cursor])
  if (!nodes) return <>{children}</>
  const fold = (key: string, open: boolean): void => setFolds((f) => new Map(f).set(key, open))
  const current = rows.find((r) => r.key === cursor) ?? rows[0]
  const click = (r: TreeRow): void => {
    setCursor(r.key)
    // Selecting text in the tree does not fold it.
    if (r.open !== null && window.getSelection()?.isCollapsed !== false) fold(r.key, !r.open)
  }
  return (
    <div className="agent-code md-tree-block">
      <CopyButton text={text} />
      <div
        ref={box}
        className="md-tree"
        role="tree"
        aria-label="Directory tree"
        tabIndex={0}
        aria-activedescendant={`${id}-${current.key}`}
        onKeyDown={(e) => {
          if (e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return
          const step = treeKey(e.key, rows, current.key)
          if (!step) return
          e.preventDefault()
          e.stopPropagation()
          setCursor(step.cursor)
          if (step.fold !== undefined) fold(step.cursor, step.fold)
        }}
      >
        {rows.map((r) => (
          <div
            key={r.key}
            id={`${id}-${r.key}`}
            className={`md-tree-row${r.node.dir ? ' is-dir' : ''}${r.open !== null ? ' is-foldable' : ''}${r === current ? ' is-cursor' : ''}`}
            role="treeitem"
            aria-level={r.level + 1}
            aria-expanded={r.open ?? undefined}
            aria-selected={r === current}
            style={{ paddingLeft: `${r.level * 2}ch` }}
            onClick={() => click(r)}
          >
            <span className={`md-tree-fold${r.open ? ' is-open' : ''}`}>{r.open !== null && <Glyph d="m9 6 6 6-6 6" />}</span>
            {r.node.name && <TreeIcon node={r.node} />}
            {r.node.name && <span className="md-tree-name">{r.node.name}</span>}
            {r.node.comment && <span className="md-tree-comment">{r.node.comment}</span>}
          </div>
        ))}
      </div>
    </div>
  )
}
