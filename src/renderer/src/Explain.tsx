// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The explain viewer (#174): what the selected files are. The facts the bridge's `describe` op gathered, per target,
// then the agent's explanation, streamed (docs/design/specs/2026-12-18-explain-viewer-design.md).
import { useEffect, useRef, useState } from 'react'
import type { Dialog } from './store'
import { Markdown } from './AgentMarkdown'
import { RunContext, type RunTarget } from './RunBlock'
import { ProviderMark } from './AgentPane'
import { DetachButton, ReloadButton } from './Viewer'
import { answerStatus, explainRows, explainSummary, itemName, runFolder, type ExplainAnswer, type ExplainItem } from './lib/explain'

type ExplainDialog = Extract<Dialog, { kind: 'explain' }>

/** What the dialog's keys and buttons do (store/explain.ts). */
export interface ExplainActions {
  close: () => void
  /** F5: describe again and ask the model again (not the cache). */
  reload: () => void
  step: (delta: 1 | -1) => void
  stop: () => void
  busy: () => boolean
  copy: () => void
  save: () => void
  detach: () => void
  factsOnly: () => void
  consent: (ok: boolean) => void
  /** A confirmed command of a describer's `run` fence: the current terminal runs it in `dir`. */
  run: (command: string, dir: string) => void
  /** Ctrl+Enter: hand the explanation over to the agent chat (#174 §5). */
  askMore: () => void
}

/** The agent's part of one target: the streamed explanation, why there is none, and the status line. */
function Answer({ a }: { a: ExplainAnswer }): React.JSX.Element {
  // A cached answer's age, as of when it was shown.
  const [now] = useState(Date.now)
  const status = answerStatus(a, now)
  return (
    <div className="explain-answer">
      {a.state === 'running' && !a.text && <p className="explain-summary is-muted">{a.step ? `${a.step}…` : 'Explaining…'}</p>}
      {a.text && (
        <div className="explain-md viewer-md agent-entry is-assistant">
          <Markdown text={a.text} />
        </div>
      )}
      {a.note && <p className={`explain-note${a.state === 'error' ? ' is-error' : ''}`}>{a.note}</p>}
      {a.parts && a.parts.length > 0 && (
        <details className="explain-parts">
          <summary>Details per part ({a.parts.length})</summary>
          {a.parts.map((p, i) => (
            <div key={i} className="explain-part">
              <h4>{p.title}</h4>
              <div className="explain-md viewer-md agent-entry is-assistant">
                <Markdown text={p.text} />
              </div>
            </div>
          ))}
        </details>
      )}
      {a.reads && a.reads.length > 0 && <p className="explain-reads" title={a.reads.join('\n')}>Read: {a.reads.join(', ')}</p>}
      {(status || a.state === 'running') && (
        <p className="explain-status">
          {a.state === 'running' && <span className="explain-dot" aria-label="Writing" />}
          {a.kind && <ProviderMark kind={a.kind} />}
          {status}
        </p>
      )}
    </div>
  )
}

/** One target: its summary line, the facts table by section, the describer's Markdown and the explanation. */
function ExplainSection({ item, heading, run }: { item: ExplainItem; heading: boolean; run: ExplainActions['run'] }): React.JSX.Element {
  const d = item.described
  const rows = d ? explainRows(d) : []
  const dir = d ? runFolder(d) : null
  const target: RunTarget | null = dir ? { dir, run: (command) => run(command, dir) } : null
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
              {/* Only the describer's own Markdown: a `run` fence in the model's answer stays plain code. */}
              <RunContext.Provider value={target}>
                <Markdown text={d.facts.markdown} />
              </RunContext.Provider>
            </div>
          )}
        </>
      )}
      {item.answer && <Answer a={item.answer} />}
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

/** A small text button of the bar. */
function BarButton({ label, title, onClick, disabled }: { label: string; title: string; onClick: () => void; disabled?: boolean }): React.JSX.Element {
  return (
    <button type="button" tabIndex={-1} className="viewer-view" title={title} disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={onClick}>
      {label}
    </button>
  )
}

/** The text selected inside the dialog, if any (Ctrl+C copies that instead of the whole explanation). */
const selectedText = (): string => window.getSelection()?.toString() ?? ''

/**
 * The dialog's body. Keys: Esc stops a running explanation, else closes; F5 describes and asks again; PgUp/PgDn
 * explain the previous/next item (one target shown); Ctrl+C (nothing selected) copies, Ctrl+S saves, Alt+F3 detaches;
 * F toggles facts only; Alt+C / Alt+F answer the consent bar; Ctrl+Enter asks more in the agent chat.
 */
export function ExplainView({ d, actions: a, agentBusy = false }: { d: ExplainDialog; actions: ExplainActions; agentBusy?: boolean }): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => box.current?.focus(), [d.title])
  const done = d.items.filter((i) => i.described || i.error).length
  const running = d.items.some((i) => i.answer?.state === 'running')
  const answered = d.items.some((i) => i.answer?.text)
  const status =
    d.items.length === 1
      ? d.items[0].described
        ? `Facts · ${d.items[0].described.describer}`
        : ''
      : `${d.items.length} items${done < d.items.length ? ` · ${done} read` : ''}`
  return (
    <div
      className="viewer explain"
      onKeyDown={(e) => {
        const plain = !e.ctrlKey && !e.altKey && !e.metaKey
        const key = e.key.toLowerCase()
        const handled = (): void => {
          e.preventDefault()
          e.stopPropagation()
        }
        if (e.key === 'Escape') {
          handled()
          if (a.busy()) a.stop()
          else a.close()
        } else if (e.key === 'F5' && plain && !e.shiftKey) {
          handled()
          a.reload()
        } else if (d.consent && e.altKey && !e.ctrlKey && (key === 'c' || key === 'f')) {
          handled()
          a.consent(key === 'c')
        } else if (e.key === 'Enter' && e.ctrlKey && !e.altKey && !e.shiftKey) {
          handled()
          a.askMore()
        } else if (e.key === 'F3' && e.altKey && !e.ctrlKey) {
          handled()
          a.detach()
        } else if (e.ctrlKey && !e.altKey && !e.shiftKey && key === 's') {
          handled()
          a.save()
        } else if (e.ctrlKey && !e.altKey && !e.shiftKey && key === 'c' && !selectedText()) {
          handled()
          a.copy()
        } else if (plain && !e.shiftKey && key === 'f') {
          handled()
          a.factsOnly()
        } else if (d.items.length === 1 && !e.altKey && !e.shiftKey && (e.key === 'PageDown' || e.key === 'PageUp')) {
          handled()
          a.step(e.key === 'PageDown' ? 1 : -1)
        }
      }}
    >
      <div className="viewer-bar">
        <p className="viewer-meta">{status}</p>
        {running && <BarButton label="Stop" title="Stop the explanation (Esc)" onClick={a.stop} />}
        <BarButton label="Copy" title="Copy facts and explanation as Markdown (Ctrl+C)" onClick={a.copy} />
        <BarButton
          label={d.saveAsk ? `Replace ${itemName(d.saveAsk)}?` : 'Save'}
          title={d.saveAsk ? `${d.saveAsk} exists: Save again replaces it (Ctrl+S)` : 'Save as <name>.explain.md next to the file (Ctrl+S)'}
          onClick={a.save}
        />
        {answered && !running && <DetachButton onClick={a.detach} />}
        <ReloadButton onClick={a.reload} title="Describe and explain again (F5)" />
        <BarButton
          label="Ask more in agent chat"
          title={agentBusy ? 'The agent is busy' : 'Continue in the agent chat: the explanation joins the conversation (Ctrl+Enter)'}
          disabled={agentBusy || done === 0}
          onClick={a.askMore}
        />
      </div>
      {d.consent && (
        <div className="explain-consent" role="alertdialog" aria-label="Send to the agent?">
          <p>
            Explain sends the file's facts and up to {d.consent.kb} KB of its content to <strong>{d.consent.name}</strong>. Continue?
          </p>
          <button type="button" className="btn" onClick={() => a.consent(true)}>
            <u>C</u>ontinue
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => a.consent(false)}>
            <u>F</u>acts only
          </button>
        </div>
      )}
      <div ref={box} tabIndex={0} className="viewer-doc explain-doc">
        {d.items.length > 1 && d.summary && (
          <section className="explain-item explain-overall" aria-label="Summary">
            <h3 className="explain-name">Summary</h3>
            <Answer a={d.summary} />
          </section>
        )}
        {d.items.map((item) => (
          <ExplainSection key={item.path} item={item} heading={d.items.length > 1} run={a.run} />
        ))}
      </div>
    </div>
  )
}
