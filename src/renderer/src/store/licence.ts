import { isDate, toDate, usagePatch, type LicenceInfo, type Usage } from '@shared/licence'
import type { Store } from './index'

/**
 * Business mode (#57, src/shared/licence.ts) and licence keys (#56): the first start asks how pwshCommander is
 * used, unless a licence key is registered. The question waits for other dialogs (core.openDialog), and one closed
 * without an answer comes again at the next start.
 */
export function initLicence(this: Store): void {
  const c = this.state.config
  // A business evaluation needs its first day: one lost or broken in config.json starts today.
  if (c.usage === 'business' && !isDate(c.evaluationStart)) void this.saveConfig({ evaluationStart: toDate(new Date()) })
  void window.pc
    .licenceStatus()
    .catch(() => null)
    .then((licence) => {
      this.set({ licence })
      if (licence || this.state.config.usage !== '') return
      if (this.state.dialog) this.usageAsk = true
      else this.openDialog({ kind: 'usage', title: 'Welcome to pwshCommander' })
    })
}

/** The answer of the first-start question (null: closed without one) or of Settings. */
export function chooseUsage(this: Store, usage: Usage | null): void {
  this.usageAsk = false
  if (this.state.dialog?.kind === 'usage') this.openDialog(null)
  if (usage) void this.saveConfig(usagePatch(usage, this.state.config, new Date()))
}

/**
 * Checks a pasted licence key in the app and keeps it. A registered key means use at work, so `usage` becomes
 * business (the first-start question is answered too). Resolves with the licence, rejects with the reason.
 */
export async function setLicence(this: Store, text: string): Promise<LicenceInfo> {
  const licence = await window.pc.licenceRegister(text)
  this.set({ licence })
  this.usageAsk = false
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
