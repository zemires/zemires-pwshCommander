// Business mode (#57): how the user uses pwshCommander, and where a business evaluation stands. Honour-based, no
// DRM (COMMERCIAL.md): nothing is limited and nothing is sent anywhere; the app only says so. Pure, unit-tested
// in licence.test.ts.

/** '' = not asked yet (the first-start dialog asks), personal = free, business = at work (evaluation, then a licence). */
export type Usage = '' | 'personal' | 'business'
export const USAGES: readonly Usage[] = ['', 'personal', 'business']
export const parseUsage = (v: unknown): Usage => (USAGES.includes(v as Usage) ? (v as Usage) : '')

/** How long a company may evaluate pwshCommander without a business licence (COMMERCIAL.md). */
export const EVALUATION_DAYS = 30

/** Who needs a licence, prices and how to buy one. */
export const LICENSING_URL = 'https://github.com/zemires/zemires-pwshCommander/blob/main/COMMERCIAL.md'

/** A local calendar date as config.json keeps it: YYYY-MM-DD. */
export const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(fromDate(v).getTime())

function fromDate(s: string): Date {
  const [y, m, d] = s.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  // new Date rolls 2026-02-31 over into March: such a date is not one.
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? date : new Date(NaN)
}

/** `now` as YYYY-MM-DD in local time. */
export function toDate(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

export type LicenceState =
  | { kind: 'unset' }
  | { kind: 'personal' }
  /** At work, within the evaluation: `daysLeft` is 1–30 (the start day counts as the first). */
  | { kind: 'evaluation'; daysLeft: number }
  /** At work after the evaluation, without a licence key (#56). */
  | { kind: 'unlicensed' }

/**
 * Where the user stands on `now`. A business start date that is missing or not a date counts as today (the store
 * saves today's then); one in the future (a clock set back) counts as today too.
 */
export function licenceState(c: { usage: Usage; evaluationStart: string }, now: Date): LicenceState {
  if (c.usage === '') return { kind: 'unset' }
  if (c.usage === 'personal') return { kind: 'personal' }
  const today = fromDate(toDate(now))
  const start = isDate(c.evaluationStart) ? fromDate(c.evaluationStart) : today
  // Rounded: a day across a daylight-saving change has 23 or 25 hours.
  const elapsed = Math.max(0, Math.round((today.getTime() - start.getTime()) / 86_400_000))
  const daysLeft = EVALUATION_DAYS - elapsed
  return daysLeft > 0 ? { kind: 'evaluation', daysLeft } : { kind: 'unlicensed' }
}

/**
 * The config change for a usage choice: switching to business starts the evaluation, once. A start date kept from
 * an earlier switch stays, so switching back and forth does not restart it.
 */
export function usagePatch(usage: Usage, c: { evaluationStart: string }, now: Date): { usage: Usage; evaluationStart?: string } {
  return usage === 'business' && !isDate(c.evaluationStart) ? { usage, evaluationStart: toDate(now) } : { usage }
}

/** The About dialog's line. */
export function licenceText(s: LicenceState): string {
  switch (s.kind) {
    case 'unset':
      return 'Not chosen yet (Settings → General)'
    case 'personal':
      return 'Personal use (free)'
    case 'evaluation':
      return `Business evaluation: ${s.daysLeft} ${s.daysLeft === 1 ? 'day' : 'days'} left`
    case 'unlicensed':
      return `Business use without a licence: the ${EVALUATION_DAYS}-day evaluation has ended`
  }
}
