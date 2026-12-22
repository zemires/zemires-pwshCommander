// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useRef, useState } from 'react'
import type { JobInfo } from '@shared/protocol'
import { store } from './store'
import { useStore } from './useStore'
import { formatDuration, isJobActive, jobStatus } from './lib/jobs'

/** Header button with a badge of running jobs; opens the jobs dropdown (Ctrl+J). */
export function JobsButton(): React.JSX.Element {
  const jobs = useStore((s) => s.jobs)
  const open = useStore((s) => s.jobsOpen)
  const running = jobs.filter((j) => isJobActive(j.state))
  // Overall progress of the running jobs that report one, shown as a thin bar under the button.
  const measured = running.filter((j) => j.percent >= 0)
  const overall = measured.length ? measured.reduce((a, j) => a + j.percent, 0) / measured.length : -1

  return (
    <div className="jobs">
      <button
        className={`topbar-button jobs-button${open ? ' is-open' : ''}${running.length ? ' is-running' : ''}`}
        title="Background jobs (Ctrl+J)"
        aria-label="Background jobs"
        aria-expanded={open}
        tabIndex={-1}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => store.toggleJobs()}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 6h16M4 12h10M4 18h7" />
          <path d="M17 15v6m-3-3 3 3 3-3" />
        </svg>
        {running.length > 0 && <span className="jobs-badge">{running.length}</span>}
        {overall >= 0 && <span className="jobs-meter" style={{ width: `${overall}%` }} />}
      </button>
      {open && <JobsMenu jobs={jobs} />}
    </div>
  )
}

function JobsMenu({ jobs }: { jobs: JobInfo[] }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const current = Math.min(index, jobs.length - 1)
  const anyRunning = jobs.some((j) => isJobActive(j.state))
  const anyFinished = jobs.some((j) => !isJobActive(j.state))

  useEffect(() => root.current?.focus(), [])

  // Elapsed times tick while something runs.
  useEffect(() => {
    if (!anyRunning) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [anyRunning])

  // Click outside closes.
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (!(e.target as Element).closest('.jobs')) store.toggleJobs(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [])

  return (
    <div
      ref={root}
      className="jobs-menu"
      role="dialog"
      aria-label="Background jobs"
      tabIndex={-1}
      onKeyDown={(e) => {
        const j = jobs[current]
        if (e.key === 'ArrowDown') setIndex(Math.min(jobs.length - 1, current + 1))
        else if (e.key === 'ArrowUp') setIndex(Math.max(0, current - 1))
        else if (e.key === 'Delete' && j && isJobActive(j.state)) store.stopJob(j.id)
        else if (e.key === 'Escape' || (e.key.toLowerCase() === 'j' && e.ctrlKey)) store.toggleJobs(false)
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <div className="jobs-head">
        <span>Jobs</span>
        <span className="jobs-hint">
          <kbd>Del</kbd> cancel · <kbd>Esc</kbd> close
        </span>
      </div>
      {jobs.length === 0 ? (
        <p className="jobs-empty">
          No jobs yet. Press <kbd>Shift+Enter</kbd> in the copy, move or delete dialog to run it in the background.
        </p>
      ) : (
        <ul className="jobs-list">
          {jobs.map((j, n) => (
            <JobRow key={j.id} job={j} current={n === current} now={now} onHover={() => setIndex(n)} />
          ))}
        </ul>
      )}
      {anyFinished && (
        <div className="jobs-foot">
          <button className="btn btn-ghost" onClick={() => store.clearJobs()}>
            Clear finished
          </button>
        </div>
      )}
    </div>
  )
}

function JobRow(props: { job: JobInfo; current: boolean; now: number; onHover: () => void }): React.JSX.Element {
  const { job: j, current, now, onHover } = props
  const active = isJobActive(j.state)
  const { label, tone } = jobStatus(j)
  const elapsed = j.started ? formatDuration((j.ended || now) - j.started) : ''
  const detail = active ? j.status : j.error
  const percent = active ? j.percent : j.state === 'Completed' ? 100 : -1

  return (
    <li className={`job${current ? ' is-current' : ''} tone-${tone}`} onMouseEnter={onHover} title={j.command}>
      <div className="job-line">
        <span className="job-dot" />
        <span className="job-name">{j.name}</span>
        <span className="job-state">{label}</span>
        <span className="job-time">{elapsed}</span>
        {active ? (
          <button className="job-cancel" title="Cancel (Del)" aria-label={`Cancel ${j.name}`} onClick={() => store.stopJob(j.id)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        ) : (
          <span className="job-cancel-space" />
        )}
      </div>
      <div className={`job-bar${percent < 0 && active ? ' is-indeterminate' : ''}`}>
        <span style={{ width: `${Math.max(0, percent)}%` }} />
      </div>
      {detail && <div className="job-detail">{detail}</div>}
    </li>
  )
}
