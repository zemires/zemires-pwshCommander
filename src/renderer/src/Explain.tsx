// The explain viewer (#174): what the selected files are. The facts the bridge's `describe` op gathered, per target;
// the agent's explanation follows them (docs/design/specs/2026-12-18-explain-viewer-design.md).
import { useEffect, useRef } from 'react'
import type { Dialog } from './store'
import { Markdown } from './AgentMarkdown'
import { ReloadButton } from './Viewer'
import { explainRows, explainSummary, itemName, type ExplainItem } from './lib/explain'

type ExplainDialog = Extract<Dialog, { kind: 'explain' }>

/** One target: its summary line, the facts table by section, and the describer's Markdown. */
function ExplainSection({ item, heading }: { item: ExplainItem; heading: boolean }): React.JSX.Element {
  const d = item.described
  const rows = d ? explainRows(d) : []
  return (
    <section className="explain-item" aria-label={itemName(item.path)}>
      {heading && <h3 className="explain-name">{itemName(item.path)}</h3>}
      {item.error && <p className="dialog-message is-error">{item.error}</p>}
      {!d && !item.error && <p className="explain-summary is-muted">Reading…</p>}
      {d && (
        <>
          <p className="explain-summary">{explainSummary(d)}</p>
          <table className="explain-facts">
            <tbody>
              {rows.map((r, i) => (
                <FactRow key={`${r.section}:${r.label}:${i}`} row={r} section={r.section !== rows[i - 1]?.section ? r.section : null} />
              ))}
            </tbody>
          </table>
          {d.facts.markdown && (
            <div className="explain-md viewer-md">
              <Markdown text={d.facts.markdown} />
            </div>
          )}
        </>
      )}
    </section>
  )
}

function FactRow({ row, section }: { row: ReturnType<typeof explainRows>[number]; section: string | null }): React.JSX.Element {
  return (
    <>
      {section && (
        <tr className="explain-section">
          <th colSpan={2}>{section}</th>
        </tr>
      )}
      <tr>
        <th scope="row">{row.label}</th>
        <td>
          {row.href ? (
            <a
              href={row.href}
              onClick={(e) => {
                e.preventDefault()
                void window.pc.openUrl(row.href!)
              }}
            >
              {row.value}
            </a>
          ) : (
            row.value
          )}
        </td>
      </tr>
    </>
  )
}

/**
 * The dialog's body. Keys: Esc closes, F5 describes again, PgUp/PgDn explain the previous/next item (one target
 * shown).
 */
export function ExplainView({
  d,
  close,
  reload,
  step,
}: {
  d: ExplainDialog
  close: () => void
  reload: () => void
  step: (delta: 1 | -1) => void
}): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => box.current?.focus(), [d.title])
  const done = d.items.filter((i) => i.described || i.error).length
  const status =
    d.items.length === 1
      ? (d.items[0].described ? `Facts · ${d.items[0].described.describer}` : '')
      : `${d.items.length} items${done < d.items.length ? ` · ${done} read` : ''}`
  return (
    <div
      className="viewer explain"
      onKeyDown={(e) => {
        const plain = !e.ctrlKey && !e.altKey && !e.metaKey
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        } else if (e.key === 'F5' && plain && !e.shiftKey) {
          e.preventDefault()
          e.stopPropagation()
          reload()
        } else if (d.items.length === 1 && !e.altKey && !e.shiftKey && (e.key === 'PageDown' || e.key === 'PageUp')) {
          e.preventDefault()
          step(e.key === 'PageDown' ? 1 : -1)
        }
      }}
    >
      <div className="viewer-bar">
        <p className="viewer-meta">{status}</p>
        <ReloadButton onClick={reload} title="Describe again (F5)" />
      </div>
      <div ref={box} tabIndex={0} className="viewer-doc explain-doc">
        {d.items.map((item) => (
          <ExplainSection key={item.path} item={item} heading={d.items.length > 1} />
        ))}
      </div>
    </div>
  )
}
