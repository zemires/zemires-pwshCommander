// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The busy terminal (store/busy.ts): the texts of its question and strip, and which tab can take an action.
import type { SessionInfo } from '../store/types'

/** The running command as shown: its first line, cut when long. */
export function commandLabel(command: string, max = 40): string {
  if (!command) return 'a command'
  return command.length > max ? command.slice(0, max - 1) + '…' : command
}

/** "4 s", "4 min", "1 h 5 min". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s} s`
  const min = Math.floor(s / 60)
  if (min < 60) return `${min} min`
  return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`
}

/** Another terminal tab at its prompt that no action waits for; null when there is none. */
export function idleTab(sessions: readonly SessionInfo[], notId: number): SessionInfo | null {
  return sessions.find((s) => s.id !== notId && s.ready && !s.busy && s.waiting === 0) ?? null
}
