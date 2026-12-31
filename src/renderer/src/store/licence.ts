// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { asksCompanyDevice, isDate, toDate, usagePatch, type DeviceJoin, type LicenceInfo, type Usage } from '@shared/licence'
import type { Dialog } from './types'
import type { Store } from './index'

/**
 * Business mode (#57, src/shared/licence.ts), licence keys (#56) and the company-device hint (#58): the first start
 * asks how pwshCommander is used, unless a licence key is registered; Personal mode on a device joined to Entra ID or
 * a domain asks once per join whether it is used at work. A question waits for other dialogs (core.openDialog), and
 * one closed without an answer comes again at the next start.
 */
export function initLicence(this: Store): void {
  const c = this.state.config
  // A business evaluation needs its first day: one lost or broken in config.json starts today.
  if (c.usage === 'business' && !isDate(c.evaluationStart)) void this.saveConfig({ evaluationStart: toDate(new Date()) })
  // Both from the app, read locally; neither waits for pwsh.
  void Promise.all([window.pc.licenceStatus().catch(() => null), window.pc.deviceJoin().catch(() => null)]).then(([licence, join]) => {
    this.set({ licence })
    this.licenceDecided = true
    const config = this.state.config
    if (!licence && config.usage === '') this.askLicence({ kind: 'usage', title: 'Welcome to pwshCommander', join })
    else if (!licence && asksCompanyDevice(config, licence, join)) this.askLicence({ kind: 'companyDevice', title: 'Company device', join })
    else {
      this.startIntro()
      this.tellSkill()
    }
  })
}

/** Shows a licence question now, or after the open dialog. */
export function askLicence(this: Store, dialog: Dialog): void {
  if (this.state.dialog) this.licenceAsk = dialog
  else this.openDialog(dialog)
}

/** The answer of the first-start question (null: closed without one) or of Settings. */
export function chooseUsage(this: Store, usage: Usage | null): void {
  const d = this.state.dialog
  this.licenceAsk = null
  if (d?.kind === 'usage') this.openDialog(null)
  if (!usage) return
  // Personal chosen in a question that already said this is a company device answers the hint too.
  const join = d?.kind === 'usage' ? d.join : null
  void this.saveConfig({ ...usagePatch(usage, this.state.config, new Date()), ...(join ? { companyDevice: join.key } : {}) })
}

/**
 * The company-device hint's answer: keep personal or switch to business (the evaluation starts). Either way it is
 * remembered for this join; null (Esc) asks again at the next start.
 */
export function answerCompanyDevice(this: Store, join: DeviceJoin, usage: Usage | null): void {
  this.licenceAsk = null
  if (this.state.dialog?.kind === 'companyDevice') this.openDialog(null)
  if (usage) void this.saveConfig({ ...usagePatch(usage, this.state.config, new Date()), companyDevice: join.key })
}

/**
 * Checks a pasted licence key in the app and keeps it. A registered key means use at work, so `usage` becomes
 * business (the first-start question is answered too). Resolves with the licence, rejects with the reason.
 */
export async function setLicence(this: Store, text: string): Promise<LicenceInfo> {
  const licence = await window.pc.licenceRegister(text)
  this.set({ licence })
  this.licenceAsk = null
  if (this.state.config.usage !== 'business') await this.saveConfig(usagePatch('business', this.state.config, new Date()))
  return licence
}

/** The `registerLicence` action: a dialog to paste the key into; a key that is refused comes back with the reason. */
export function registerLicence(this: Store, value = ''): void {
  this.openDialog({
    kind: 'input',
    title: 'Register licence key',
    label: 'Licence key (PCMD1-…), as in the mail from zemires',
    value,
    onSubmit: (text) => {
      if (!text.trim()) return
      this.setLicence(text).then(
        (l) => this.flash(`Licence registered: ${l.name}`),
        (e: unknown) => {
          this.flash(String(e).replace(/^Error: /, ''))
          this.registerLicence(text)
        },
      )
    },
  })
}

/** Forgets the registered key (Settings); `usage` stays as it is. */
export async function removeLicence(this: Store): Promise<void> {
  await window.pc.licenceRemove()
  this.set({ licence: null })
}
