// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The busy terminal (#381): an action started while a command runs in its session waits a moment, then asks what to
// do. Nothing is queued in the bridge without the user knowing. What waits is held here, per session.
import { idleTab } from '../lib/busy'
import type { Store } from './index'
import type { BusyAnswer, BusyAsk, BusyStage, RunTarget } from './types'

/** A command that ends within this time asks nothing: the action just runs after it. */
const GRACE_MS = 1000
/** How long a command may take to end after Ctrl+C before the question comes back. */
const STOP_MS = 3000

/**
 * Resolves with where `script` runs: at once when the session is at its prompt, else once the running command ended
 * or as the user answered; null when they cancelled or the session is gone. tabs: false for what belongs to its
 * session (a plugin's dialog; the agent, which needs the output), which another tab cannot run. ask: false when
 * nothing will run after all.
 */
export function whenFree(this: Store, script: string, o: { session?: number; tabs?: boolean; agent?: boolean; ask?: boolean } = {}): Promise<RunTarget | null> {
  const session = o.session ?? this.state.activeSession
  if (o.ask === false || !this.session(session)?.busy) return Promise.resolve({ session, late: false, focus: true })
  return new Promise((settle) => {
    const a: BusyAsk = { session, script, tabs: o.tabs !== false && !o.agent, agent: !!o.agent, stage: 'grace', stopFailed: false, under: null, timer: null, settle }
    this.busyAsks.push(a)
    a.timer = setTimeout(() => show(this, a), GRACE_MS)
  })
}

export function answerBusy(this: Store, a: BusyAsk, answer: BusyAnswer): void {
  if (a.stage !== 'ask') return
  switch (answer) {
    case 'cancel':
      return finish(this, a, null)
    case 'later':
      return leave(this, a, 'waiting')
    case 'stop':
      leave(this, a, 'stopping')
      a.timer = setTimeout(() => {
        a.stopFailed = true
        show(this, a)
      }, STOP_MS)
      return this.stopCommand(a.session)
    case 'tab':
      leave(this, a, 'opening')
      void otherTab(this).then((session) => {
        // The tab the action came from was closed meanwhile.
        if (!this.busyAsks.includes(a)) return
        if (session === null) show(this, a)
        else finish(this, a, { session, late: true, focus: true })
      })
  }
}

/** The idle tab the question offers, else a new one; it becomes the active one while the panels stay. null: none opened. */
async function otherTab(s: Store): Promise<number | null> {
  const idle = idleTab(s.state.sessions, s.state.activeSession)
  if (!idle) return s.newSession({ focus: false })
  s.switchSession(idle.id, false, { keepPanel: true })
  return idle.id
}

/**
 * Session `id` is at its prompt: the next action runs. First the one the user stopped the command for, else the one
 * started first. The others wait for that one: what they were asked about has ended.
 */
export function runNext(this: Store, id: number): void {
  if (this.session(id)?.busy) return
  const mine = this.busyAsks.filter((a) => a.session === id && a.stage !== 'opening')
  const next = mine.find((a) => a.stage === 'stopping') ?? mine[0]
  if (!next) return
  for (const a of mine) if (a !== next && a.stage !== 'waiting') leave(this, a, 'waiting')
  finish(this, next, { session: id, late: true, focus: next.stage !== 'waiting' })
}

/** Ctrl+C to the session's running command. */
export function stopCommand(this: Store, session: number): void {
  if (this.session(session)?.busy) window.pc.ptyWrite(session, '\x03')
}

/** The actions waiting in a session are given up. */
export function dropWaiting(this: Store, session: number): void {
  for (const a of this.busyAsks.filter((x) => x.session === session && x.stage === 'waiting')) finish(this, a, null)
}

/** The agent was stopped: its command, asked about or waiting, does not run any more. */
export function dropAgentAsks(this: Store): void {
  for (const a of this.busyAsks.filter((x) => x.agent)) finish(this, a, null)
}

/** A session is gone, and with it every action meant for it. */
export function dropBusyAsks(this: Store, session: number): void {
  const mine = this.busyAsks.filter((a) => a.session === session)
  for (const a of mine) finish(this, a, null)
  if (mine.length > 0) this.flash(`${mine.length} waiting action${mine.length > 1 ? 's were' : ' was'} dropped: its terminal tab was closed`)
}

/** Puts the question to the user: now, over a viewer the action came from, or once the open dialog closes. */
function show(s: Store, a: BusyAsk): void {
  a.stage = 'ask'
  const d = s.state.dialog
  if (d?.kind === 'viewer') {
    a.under = d
    s.openDialog({ kind: 'busy', title: 'Terminal busy', ask: a })
  } else if (d === null) s.openDialog(null)
}

/** The question (if it shows) closes; the action goes on to `stage`. */
function leave(s: Store, a: BusyAsk, stage: BusyStage): void {
  if (a.timer) clearTimeout(a.timer)
  a.timer = null
  a.stage = stage
  count(s, a.session)
  const under = a.under
  a.under = null
  const d = s.state.dialog
  if (d?.kind === 'busy' && d.ask === a) s.openDialog(under)
}

function finish(s: Store, a: BusyAsk, target: RunTarget | null): void {
  s.busyAsks = s.busyAsks.filter((x) => x !== a)
  leave(s, a, 'done')
  a.settle(target)
}

function count(s: Store, session: number): void {
  s.updateSession(session, { waiting: s.busyAsks.filter((a) => a.session === session && a.stage === 'waiting').length })
}
