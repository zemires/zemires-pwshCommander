// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { JobInfo } from '@shared/protocol'

const DONE = new Set(['Completed', 'Failed', 'Stopped', 'Disconnected'])

/** Still running (or about to): NotStarted, Running, Stopping, Blocked, Suspended... */
export function isJobActive(state: string): boolean {
  return !DONE.has(state)
}

export type JobTone = 'running' | 'ok' | 'warn' | 'error' | 'muted'

/** One-word status and tone for the jobs list. */
export function jobStatus(j: JobInfo): { label: string; tone: JobTone } {
  switch (j.state) {
    case 'Running':
      return { label: j.percent >= 0 ? `${j.percent}%` : 'Running', tone: 'running' }
    case 'Completed':
      return j.errors > 0 ? { label: `${j.errors} error${j.errors > 1 ? 's' : ''}`, tone: 'warn' } : { label: 'Done', tone: 'ok' }
    case 'Failed':
      return { label: 'Failed', tone: 'error' }
    case 'Stopped':
      return { label: 'Cancelled', tone: 'muted' }
    default:
      return { label: j.state, tone: isJobActive(j.state) ? 'running' : 'muted' }
  }
}

/** Elapsed time as 4s, 2m 05s, 1h 03m. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}
