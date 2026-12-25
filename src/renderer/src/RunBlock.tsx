// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// A Markdown ```run fence: commands the user can start in the current terminal, one per line, each with a Run
// button that asks first. The text may come from a repository's files, so nothing runs without that answer, and
// only where a RunContext says so (the explain dialog's facts); elsewhere the fence is a plain code block.
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { InlineCode } from './AgentMarkdown'
import { runCommands, type RunCommand } from './lib/markdown'

export interface RunTarget {
  /** The folder the commands run in, named in the question. */
  dir: string
  /** Runs a confirmed command. */
  run: (command: string) => void
}

export const RunContext = createContext<RunTarget | null>(null)

export function RunBlock({ text, children }: { text: string; children: React.ReactNode }): React.JSX.Element {
  const target = useContext(RunContext)
  const [asked, setAsked] = useState<number | null>(null)
  const commands = runCommands(text)
  if (!target || commands.length === 0) return <>{children}</>
  return (
    <ul className="run-block">
      {commands.map((c, i) => (
        <RunItem key={i} c={c} target={target} asking={asked === i} ask={(on) => setAsked(on ? i : null)} />
      ))}
    </ul>
  )
}

function RunItem({ c, target, asking, ask }: { c: RunCommand; target: RunTarget; asking: boolean; ask: (on: boolean) => void }): React.JSX.Element {
  const start = useRef<HTMLButtonElement>(null)
  const confirm = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (asking) confirm.current?.focus()
  }, [asking])
  const cancel = (): void => {
    ask(false)
    start.current?.focus()
  }
  return (
    <li className="run-item">
      <div className="run-line">
        <div className="run-text">
          {c.title && (
            <div className="run-title" title={c.title}>
              {c.title}
            </div>
          )}
          <InlineCode text={c.command} />
        </div>
        <button ref={start} type="button" className="btn" aria-label={`Run ${c.command}`} title="Run in the current terminal (asks first)" onClick={() => ask(true)}>
          Run…
        </button>
      </div>
      {asking && (
        <div
          className="run-confirm"
          role="alertdialog"
          aria-label={`Run ${c.command}?`}
          onKeyDown={(e) => {
            // Enter held down on Run… must not answer the question too.
            if (e.key === 'Enter' && e.repeat) e.preventDefault()
            if (e.key !== 'Escape') return
            e.preventDefault()
            e.stopPropagation()
            cancel()
          }}
        >
          <span>
            Run <code>{c.command}</code> in the current terminal, in {target.dir}?
          </span>
          <button ref={confirm} type="button" className="btn btn-primary" onClick={() => target.run(c.command)}>
            Run
          </button>
          <button type="button" className="btn btn-ghost" onClick={cancel}>
            Cancel
          </button>
        </div>
      )}
    </li>
  )
}
