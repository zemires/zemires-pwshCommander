// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { store } from './store'
import { useStore } from './useStore'
import { popupOpen } from './lib/focusTrap'
import { chord } from './lib/keys'
import { fontStack } from './lib/layout'
import { agentKeyAction, foldText, recallHistory, type AgentEntry, type HistoryPos } from './lib/agent'
import type { Card, CardStatus } from './lib/agentChanges'
import { CodeBlock, InlineCode, Markdown, loadHighlighter } from './AgentMarkdown'
import { DEFAULT_TERMINAL_FONT, FALLBACK, THEME } from './Terminal'
import { PROVIDER_ICONS } from './lib/providerIcons'
import { TOOLBAR_ICONS } from './lib/toolbar'
import type { ProviderKind } from '@shared/agent'

const noFocus = (e: React.MouseEvent): void => e.preventDefault()

/** The provider kind's mark, before its name in the status line. */
export function ProviderMark({ kind }: { kind: ProviderKind }): React.JSX.Element {
  const icon = PROVIDER_ICONS[kind]
  return (
    <svg
      className={`agent-provider-icon is-${kind}`}
      viewBox="0 0 24 24"
      aria-hidden="true"
      {...(icon.stroke
        ? { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round' as const }
        : { fill: 'currentColor', fillRule: 'evenodd' as const })}
    >
      {icon.paths.map((p, i) => (
        <path key={i} d={p.d} fillOpacity={p.opacity} />
      ))}
    </svg>
  )
}

/** Input history of this app run, newest last (kept while the pane is closed). */
const history: string[] = []
const HISTORY_MAX = 50

const CARD_STATUS: Partial<Record<CardStatus, string>> = {
  checking: 'checking…',
  running: 'running…',
  ran: '✓ ran',
  failed: '✗ failed',
  declined: 'declined',
  cancelled: 'cancelled',
}
const ROWS_SHOWN = 50

/**
 * A changing tool's card: what it does, the exact PowerShell, risk tags and analyzer warnings, then Run, Edit,
 * Run as job, Dismiss and "Allow changes for this chat". It never takes the keyboard by itself (a key meant for
 * the input must not approve a change): from the input, Ctrl+Enter runs it and Esc dismisses it.
 */
function CardView({ callId, card }: { callId: string; card: Card }): React.JSX.Element {
  const allow = useStore((s) => s.agentAllowChanges)
  const editRef = useRef<HTMLTextAreaElement>(null)
  const waiting = card.status === 'pending' || card.status === 'editing'

  useEffect(() => {
    if (card.status === 'editing') editRef.current?.focus()
  }, [card.status])

  const run = (job = false): void => void store.cardRun(callId, card.status === 'editing' ? editRef.current?.value : undefined, job)

  return (
    <div
      className={`agent-card is-${card.status}`}
      onKeyDown={(e) => {
        // The card's keys stay here (the app's keymap must not see them).
        e.stopPropagation()
        if (!waiting && card.status !== 'checking') return
        if (e.key === 'Escape') {
          e.preventDefault()
          if (card.status === 'editing' || card.status === 'checking') store.cardEdit(callId, false)
          else store.cardDecline(callId)
        } else if (e.key === 'Enter' && e.ctrlKey && card.status === 'editing') {
          e.preventDefault()
          run()
        } else if (e.key === 'Enter' && !e.ctrlKey && !e.altKey && e.target instanceof HTMLButtonElement) {
          // Pressed here rather than left to the browser, so Enter on Run always runs it.
          e.preventDefault()
          e.target.click()
        }
      }}
    >
      <div className="agent-card-title">
        <span>{card.title}</span>
        {CARD_STATUS[card.status] && <span className={`agent-card-status is-${card.status}`}>{CARD_STATUS[card.status]}</span>}
      </div>
      {card.rows.length > 0 && (
        <div className={`agent-card-rows${card.rows.length > 12 ? ' is-long' : ''}`}>
          {card.rows.slice(0, ROWS_SHOWN).map(([from, to], i) => (
            <div key={i} className="agent-card-row">
              <span>{from}</span>
              <span className="agent-card-arrow">→</span>
              <span>{to}</span>
            </div>
          ))}
          {card.rows.length > ROWS_SHOWN && <div className="agent-card-more">… and {card.rows.length - ROWS_SHOWN} more</div>}
        </div>
      )}
      {card.check && !card.saveOnly && <div className="agent-card-where">runs in {card.where}</div>}
      {card.save && (
        <div className="agent-card-where">
          {card.save.replaces ? 'replaces ' : 'saves as '}
          {card.save.path}
          {card.runLine && (
            <>
              , then runs <InlineCode text={card.runLine} />
            </>
          )}
        </div>
      )}
      {card.status === 'editing' ? (
        <textarea
          ref={editRef}
          className="agent-card-edit"
          defaultValue={card.draft ?? card.script}
          spellCheck={false}
          rows={Math.min(14, (card.draft ?? card.script).split('\n').length + 1)}
          aria-label="Edit the command (Ctrl+Enter runs it)"
        />
      ) : (
        <CodeBlock lang="ps1" text={card.status === 'checking' ? (card.draft ?? card.script) : card.script} />
      )}
      {card.body && (
        <details className="agent-card-body">
          <summary>What the saved script does</summary>
          <CodeBlock lang="ps1" text={card.body} />
        </details>
      )}
      {card.tags.length > 0 && (
        <div className="agent-card-tags" title="Hints from a quick look at the command, not a full check: read the command">
          {card.tags.map((t) => (
            <span key={t} className="agent-card-tag">
              {t}
            </span>
          ))}
        </div>
      )}
      {[...card.errors.map((t) => ['is-error', t]), ...card.warnings.map((t) => ['is-warning', t])].map(([c, t], i) => (
        <div key={i} className={`agent-card-issue ${c}`}>
          {c === 'is-error' ? '✗ ' : '⚠ '}
          {t}
        </div>
      ))}
      {card.blocked && waiting && <div className="agent-card-issue is-error">✗ {card.blocked}</div>}
      {card.note && !waiting && <div className="agent-card-note">{card.note}</div>}
      {waiting && (
        <div className="agent-card-actions">
          <button className="agent-card-button is-primary" title="Ctrl+Enter" disabled={card.errors.length > 0 && card.status !== 'editing'} onClick={() => run()}>
            {card.saveOnly ? 'Save' : card.save ? 'Save and run' : 'Run'}
          </button>
          {card.status === 'pending' ? (
            <button className="agent-card-button" onClick={() => store.cardEdit(callId)}>
              Edit
            </button>
          ) : (
            <button className="agent-card-button" onClick={() => store.cardEdit(callId, false)}>
              Undo edit
            </button>
          )}
          {card.job && card.status === 'pending' && (
            <button className="agent-card-button" title="Start-PcJob: runs in the background, with progress in the jobs list" onClick={() => run(true)}>
              Run as job
            </button>
          )}
          <button className="agent-card-button" title="Esc. Or type why in the input below." onClick={() => store.cardDecline(callId)}>
            Dismiss
          </button>
          <label className="agent-card-allow" title="Changing tools run without asking until /clear or a new conversation">
            <input type="checkbox" checked={allow} onChange={(e) => store.setAgentAllowChanges(e.target.checked)} />
            Allow changes for this chat
          </label>
        </div>
      )}
    </div>
  )
}

function Entry({ e }: { e: AgentEntry }): React.JSX.Element {
  if (e.card && e.callId) {
    return (
      <div className="agent-entry is-tool has-card">
        {/* The card shows the details: the tool's name and its outcome are enough here. */}
        <div>
          · {e.text.split(' ')[0]}
          {e.text.includes(' → ') ? ` → ${e.text.split(' → ').at(-1)}` : ''}
        </div>
        <CardView callId={e.callId} card={e.card} />
      </div>
    )
  }
  switch (e.kind) {
    case 'user':
      return (
        <div className="agent-entry is-user">
          <span className="agent-prompt">❯</span>
          <span className="agent-user-text">{e.text}</span>
        </div>
      )
    case 'assistant':
      return e.fold ? (
        <Folded text={e.text} />
      ) : (
        <div className="agent-entry is-assistant">
          <Markdown text={e.text} />
        </div>
      )
    default:
      return <div className={`agent-entry is-${e.kind}`}>{e.kind === 'tool' ? `· ${e.text}` : e.text}</div>
  }
}

/** An adopted explanation (#174 §5): its first lines, then "Show all". */
function Folded({ text }: { text: string }): React.JSX.Element {
  const [all, setAll] = useState(false)
  const head = foldText(text)
  return (
    <div className="agent-entry is-assistant">
      <Markdown text={all || head === null ? text : head} />
      {head !== null && (
        <button className="agent-fold" onClick={() => setAll(!all)}>
          {all ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  )
}

function Icon({ d }: { d: string }): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

function ToolButton(props: { title: string; d: string; onClick: () => void; active?: boolean }): React.JSX.Element {
  return (
    <button
      className={`agent-tool${props.active ? ' is-active' : ''}`}
      title={props.title}
      aria-label={props.title}
      tabIndex={-1}
      onMouseDown={noFocus}
      onClick={props.onClick}
    >
      <Icon d={props.d} />
    </button>
  )
}

/** The model button and its menu: the provider's models, fetched when opened. */
/** onDone: the menu closed by a key or a pick; the input takes the keyboard back. */
function ModelPicker({ model, onDone }: { model: string; onDone: () => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [models, setModels] = useState<string[] | null>(null)
  const [index, setIndex] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  const openMenu = (): void => {
    setOpen(true)
    setModels(null)
    void store.agentModels().then((list) => {
      const all = model && !list.includes(model) ? [model, ...list] : list
      setModels(all)
      setIndex(Math.max(0, all.indexOf(model)))
    })
  }
  const pick = (m: string): void => {
    setOpen(false)
    onDone()
    if (m !== model) void store.setAgentModel(m)
  }

  useEffect(() => {
    if (open && models) listRef.current?.focus()
  }, [open, models])
  useEffect(() => {
    listRef.current?.querySelector('.is-current')?.scrollIntoView({ block: 'nearest' })
  }, [index])

  return (
    <span className="agent-model">
      <button className="agent-model-button" title="Choose the model" tabIndex={-1} onMouseDown={noFocus} onClick={() => (open ? setOpen(false) : openMenu())}>
        {model || 'choose model'} ▾
      </button>
      {open && (
        <div
          ref={listRef}
          className="agent-model-menu"
          tabIndex={-1}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            e.stopPropagation()
            const n = models?.length ?? 0
            if (e.key === 'Escape') {
              setOpen(false)
              onDone()
            } else if (e.key === 'ArrowDown') setIndex((i) => Math.min(n - 1, i + 1))
            else if (e.key === 'ArrowUp') setIndex((i) => Math.max(0, i - 1))
            else if (e.key === 'Enter' && models?.[index]) pick(models[index])
            else return
            e.preventDefault()
          }}
        >
          {models === null && <div className="agent-model-note">loading…</div>}
          {models?.length === 0 && <div className="agent-model-note">no models (check Settings → Agent)</div>}
          {models?.map((m, i) => (
            <div
              key={m}
              className={`agent-model-item${i === index ? ' is-current' : ''}${m === model ? ' is-chosen' : ''}`}
              onMouseDown={noFocus}
              onMouseEnter={() => setIndex(i)}
              onClick={() => pick(m)}
            >
              {m}
            </div>
          ))}
        </div>
      )}
    </span>
  )
}

function stateText(state: string, step: number, detail: string): string {
  switch (state) {
    case 'thinking':
      return step > 1 ? `thinking · step ${step}` : 'thinking'
    case 'tool':
      return detail ? `tool · ${detail}` : 'tool'
    case 'approval':
      return 'waiting for you'
    case 'error':
      return 'error'
    default:
      return 'idle'
  }
}

/** The agent: status line, transcript and input, in the terminal's look. */
export function AgentPane(): React.JSX.Element {
  const agent = useStore((s) => s.agent)
  const focus = useStore((s) => s.focus)
  const dock = useStore((s) => s.config.agentDock)
  const cfg = useStore((s) => s.config.agent)
  const fontFamily = useStore((s) => s.config.terminalFontFamily)
  const fontSize = useStore((s) => s.config.terminalFontSize)
  const lineHeight = useStore((s) => s.config.terminalLineHeight)
  const [text, setText] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const histPos = useRef<HistoryPos>({ pos: -1, draft: '' })
  // A dialog, menu, jobs dropdown or list popup: it has the keyboard while open.
  const dialogOpen = useStore((s) => s.dialog !== null || s.jobsOpen || s.contextMenu !== null || s.list !== null || s.goto !== null)

  const provider = cfg.providers.find((p) => p.id === cfg.provider)
  // The card waiting for the user, not being edited (the input's Ctrl+Enter and Esc act on it).
  const waitingCard = agent.entries.findLast((e) => e.card?.status === 'pending')?.callId
  const running = agent.state === 'thinking' || agent.state === 'tool' || agent.state === 'approval'
  const configured = !!provider && !!cfg.model

  // Highlighting is ready before the first reply arrives.
  useEffect(() => void loadHighlighter(), [])

  // A keys.ps1 prompt with -Edit: its text waits in the input, the cursor at its end.
  const draft = useStore((s) => s.agentDraft)
  // null at first, so a draft set while the pane was hidden (it mounts afterwards) applies too.
  const [seenDraft, setSeenDraft] = useState<typeof draft>(null)
  if (draft !== seenDraft) {
    setSeenDraft(draft)
    if (draft) setText(draft.text)
  }
  useEffect(() => {
    if (!draft) return
    // Taken: a later remount of the pane must not put it back.
    store.set({ agentDraft: null })
    histPos.current = { pos: -1, draft: '' }
    requestAnimationFrame(() => {
      const el = input.current
      if (el) {
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
      }
    })
  }, [draft])

  // Also when a dialog (Settings, the palette…) closes: the keyboard comes back to the input.
  useEffect(() => {
    if (focus === 'agent' && !dialogOpen) input.current?.focus()
  }, [focus, dialogOpen])

  // Follows the output while scrolled to the bottom.
  useLayoutEffect(() => {
    const el = log.current
    if (el && atBottom.current) el.scrollTop = el.scrollHeight
  }, [agent.entries])

  const send = (): void => {
    const t = text.trim()
    if (!t) return
    if (history.at(-1) !== t) history.push(t)
    if (history.length > HISTORY_MAX) history.shift()
    histPos.current = { pos: -1, draft: '' }
    setText('')
    atBottom.current = true
    store.agentSend(t)
  }

  const recall = (dir: -1 | 1): boolean => {
    const r = recallHistory(history, histPos.current, dir, text)
    if (!r) return false
    histPos.current = { pos: r.pos, draft: r.draft }
    setText(r.text)
    return true
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    e.stopPropagation()
    const c = chord(e.nativeEvent)
    const action = agentKeyAction(c, store.keymap, (a) => store.isPromptAction(a), store.terminalKeys)
    if (action) {
      e.preventDefault()
      store.dispatch(action)
      return
    }
    const ta = e.currentTarget
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault()
      send()
    } else if (e.key === 'Enter' && e.ctrlKey && !e.shiftKey && !e.altKey && !text.trim() && waitingCard) {
      // A deliberate key for the waiting card (Enter alone sends text, which declines it).
      e.preventDefault()
      void store.cardRun(waitingCard)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (text) setText('')
      else if (waitingCard) store.cardDecline(waitingCard)
      else store.setFocus('panel')
    } else if (c === 'Ctrl+C' && running && ta.selectionStart === ta.selectionEnd) {
      e.preventDefault()
      store.agentCancel()
    } else if (e.key === 'ArrowUp' && !ta.value.slice(0, ta.selectionStart).includes('\n')) {
      if (recall(-1)) e.preventDefault()
    } else if (e.key === 'ArrowDown' && !ta.value.slice(ta.selectionEnd).includes('\n')) {
      if (recall(1)) e.preventDefault()
    }
  }

  const family = fontStack(fontFamily.trim() || DEFAULT_TERMINAL_FONT, FALLBACK)
  const style = {
    '--agent-font': family,
    '--agent-size': `${fontSize}px`,
    '--agent-line': String(lineHeight + 0.2),
    '--agent-bg': THEME.background,
    '--agent-fg': THEME.foreground,
    '--agent-dim': THEME.brightBlack,
    '--agent-red': THEME.red,
    '--agent-yellow': THEME.yellow,
  } as React.CSSProperties

  return (
    <section
      className={`agent-pane${focus === 'agent' ? ' is-focused' : ''}`}
      style={style}
      aria-label="Agent"
      onMouseDown={(e) => {
        // Clicks keep the focus in the input, except where text can be selected.
        if (!(e.target instanceof Element && e.target.closest('.agent-log, .agent-input'))) e.preventDefault()
        store.setFocus('agent')
      }}
    >
      <header className="agent-status">
        <svg className="agent-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={TOOLBAR_ICONS.agent} />
        </svg>
        <span className={`agent-dot is-${agent.state}`} />
        <span className="agent-provider" title={provider ? `${provider.name} · ${provider.baseUrl}` : undefined}>
          {provider && <ProviderMark kind={provider.kind} />}
          {provider?.name ?? 'no provider'}
        </span>
        <ModelPicker model={cfg.model} onDone={() => input.current?.focus()} />
        <span className={`agent-state is-${agent.state}`} title={agent.state === 'error' ? agent.detail : undefined}>
          {stateText(agent.state, agent.step, agent.detail)}
        </span>
        {agent.usage && (
          <span
            className="agent-usage"
            title={`Tokens of the last reply: sent ↑, received ↓${agent.usage.model ? `\nAnswered by ${agent.usage.model}` : ''}`}
          >
            ↑{agent.usage.input} ↓{agent.usage.output}
            {agent.usage.model && ` · ${agent.usage.model}`}
          </span>
        )}
        <span className="agent-spacer" />
        {running && <ToolButton title="Stop (Ctrl+C)" d="M6 6h12v12H6z" onClick={() => store.agentCancel()} />}
        <ToolButton title="New conversation (/clear)" d="M12 5v14M5 12h14" onClick={() => store.agentReset()} />
        <ToolButton title="Dock right of the terminal" d="M3 4h18v16H3zM15 4v16" active={dock === 'right'} onClick={() => store.setAgentDock('right')} />
        <ToolButton title="Dock below the terminal" d="M3 4h18v16H3zM3 14h18" active={dock === 'bottom'} onClick={() => store.setAgentDock('bottom')} />
        <ToolButton title="Close (Ctrl+Shift+A opens it again)" d="M7 7l10 10M17 7L7 17" onClick={() => store.setAgentDock('hidden')} />
      </header>

      <div
        ref={log}
        className="agent-log"
        // A click that selects nothing gives the keyboard back to the input.
        onMouseUp={(e) => {
          // Not from a card's buttons or edit box, nor a directory tree: they keep the keyboard.
          if (e.target instanceof Element && e.target.closest('.agent-card-actions, .agent-card-edit, .md-tree')) return
          if (window.getSelection()?.isCollapsed !== false) input.current?.focus()
        }}
        onScroll={(e) => {
          const el = e.currentTarget
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {!configured && (
          <div className="agent-entry is-note">
            Choose a provider and model in{' '}
            <button className="agent-link" tabIndex={-1} onMouseDown={noFocus} onClick={() => store.dispatch('agentSettings')}>
              Settings → Agent
            </button>
            .
          </div>
        )}
        {configured && agent.entries.length === 0 && (
          <div className="agent-entry is-note">Ask about the panels, files or the last error. /help lists the commands.</div>
        )}
        {agent.entries.map((e) => (
          <Entry key={e.id} e={e} />
        ))}
        {running && agent.state === 'thinking' && !agent.streaming && <div className="agent-entry is-pending">…</div>}
      </div>

      <div className="agent-input" onMouseDown={() => input.current?.focus()}>
        <span className="agent-prompt">❯</span>
        <textarea
          ref={input}
          rows={Math.min(8, text.split('\n').length)}
          // Grows with its lines; scrolls (and shows a scroll bar) only past 8.
          style={{ overflowY: text.split('\n').length > 8 ? 'auto' : 'hidden' }}
          value={text}
          spellCheck={false}
          placeholder={
            waitingCard ? 'a change waits: Ctrl+Enter runs it, Esc dismisses it, or type why not' : running ? 'working… (Ctrl+C stops)' : 'Ask the agent'
          }
          onFocus={() => {
            // Not behind an open popup: the focus goes back there (lib/focusTrap.ts).
            if (!popupOpen(store.get())) store.setFocus('agent')
          }}
          onChange={(e) => {
            setText(e.target.value)
            histPos.current = { pos: -1, draft: '' }
          }}
          onKeyDown={onKeyDown}
        />
      </div>
    </section>
  )
}
