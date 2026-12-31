// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Plugin forms (Show-PcDialog). The bridge keeps the dialog; the app shows it once no other dialog is open and
// sends its preview, OK and close to the session that showed it (`dialogRequest`), which may not be the active one.
import type { DialogPreview, PcDialogValues } from '@shared/protocol'
import * as ps from '../lib/ps'
import type { Store } from './index'
import type { FormAsk } from './types'

export function showForm(this: Store, a: FormAsk): void {
  this.formQueue.push(a)
  if (this.state.dialog === null) this.openDialog(null)
}

/** Forms of a closed session: nobody can preview or run them any more. */
export function dropForms(this: Store, which: (a: FormAsk) => boolean): void {
  this.formQueue = this.formQueue.filter((a) => !which(a))
  const d = this.state.dialog
  if (d?.kind === 'form' && which(d.form)) this.openDialog(null)
}

/** The form leaves the screen and the queue; the next dialog waiting shows. */
function done(s: Store, a: FormAsk): void {
  s.formQueue = s.formQueue.filter((x) => x !== a)
  const d = s.state.dialog
  if (d?.kind === 'form' && d.form === a) s.openDialog(null)
}

export function formPreview(this: Store, a: FormAsk, values: PcDialogValues): Promise<DialogPreview> {
  return window.pc.dialogRequest(a.session, 'dialogPreview', { dialog: a.e.id, values })
}

/**
 * OK (or Shift+Enter, as job): the dialog closes at once and the plugin's command is typed in its session.
 * When the command cannot be built (-Command failed or returned nothing), its error flashes. While a command runs in
 * that session, the user is asked what to do (store/busy.ts); Cancel forgets the dialog.
 */
export function formOk(this: Store, a: FormAsk, values: PcDialogValues, asJob: boolean): void {
  done(this, a)
  // The folder of the dialog's own session, which may not be the active one.
  const start = { ...this.startNow(), dir: this.shells.get(a.session) ?? '' }
  this.whenFree(a.e.title, { session: a.session, tabs: false })
    .then((target) => {
      if (target) return this.begin(target, start, (args) => window.pc.dialogRequest(a.session, 'dialogOk', { dialog: a.e.id, values, asJob, ...args }))
      if (this.session(a.session)) void window.pc.dialogRequest(a.session, 'dialogClose', { dialog: a.e.id }).catch(() => undefined)
      return null
    })
    .then((r) => {
      // Like any typed command: "access denied" offers to run it again as administrator (in the active session).
      if (r?.denied && r.command && a.session === this.state.activeSession && !ps.isAdminCmd(r.command)) void this.offerAdmin(r.command, start)
    })
    .catch((e: Error) => {
      this.flash(e.message)
      // The bridge keeps a dialog whose command failed: forget it.
      void window.pc.dialogRequest(a.session, 'dialogClose', { dialog: a.e.id }).catch(() => undefined)
    })
}

/** What a form shows now: another dialog may cover it (it leaves the screen), and it comes back with them. */
export function keepFormValues(this: Store, a: FormAsk, values: PcDialogValues): void {
  a.values = values
}

export function formCancel(this: Store, a: FormAsk): void {
  done(this, a)
  void window.pc.dialogRequest(a.session, 'dialogClose', { dialog: a.e.id }).catch(() => undefined)
}

/**
 * The browse button of a Path field: Windows' picker, from the field's value or the active panel's folder;
 * `programs` lists only programs (the editor in Settings).
 */
export function browsePath(this: Store, folder: boolean, start: string, programs = false): Promise<string | null> {
  const p = this.state[this.state.active]
  return window.pc.browsePath(folder, start || (p.provider === 'FileSystem' ? p.path : ''), programs)
}