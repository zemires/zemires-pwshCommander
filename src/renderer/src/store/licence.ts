import { isDate, toDate, usagePatch, type Usage } from '@shared/licence'
import type { Store } from './index'

/**
 * Business mode (#57, src/shared/licence.ts): the first start asks how pwshCommander is used. The question waits
 * for other dialogs (core.openDialog), and one closed without an answer comes again at the next start.
 */
export function initLicence(this: Store): void {
  const c = this.state.config
  // A business evaluation needs its first day: one lost or broken in config.json starts today.
  if (c.usage === 'business' && !isDate(c.evaluationStart)) void this.saveConfig({ evaluationStart: toDate(new Date()) })
  if (c.usage !== '') return
  if (this.state.dialog) this.usageAsk = true
  else this.openDialog({ kind: 'usage', title: 'Welcome to pwshCommander' })
}

/** The answer of the first-start question (null: closed without one) or of Settings. */
export function chooseUsage(this: Store, usage: Usage | null): void {
  this.usageAsk = false
  if (this.state.dialog?.kind === 'usage') this.openDialog(null)
  if (usage) void this.saveConfig(usagePatch(usage, this.state.config, new Date()))
}
