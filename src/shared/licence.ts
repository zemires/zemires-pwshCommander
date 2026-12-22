// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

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

/** A registered licence key (#56), as the app checked it (src-tauri/src/licence.rs `LicenceInfo`). */
export interface LicenceInfo {
  id: string
  type: 'business' | 'site'
  /** The licensee. */
  name: string
  seats: number
  issued: string
  /** Releases up to this date (YYYY-MM-DD) are covered. */
  updatesUntil: string
  /** This build's date, '' for a local build. */
  buildDate: string
  /** False when this build is newer than `updatesUntil`: it still runs (honour-based), About says so. */
  coversBuild: boolean
}

export type LicenceState =
  /** A licence key is registered: nothing else matters. */
  | { kind: 'licensed'; licence: LicenceInfo }
  | { kind: 'unset' }
  | { kind: 'personal' }
  /** At work, within the evaluation: `daysLeft` is 1–30 (the start day counts as the first). */
  | { kind: 'evaluation'; daysLeft: number }
  /** At work after the evaluation, without a licence key (#56). */
  | { kind: 'unlicensed' }

/**
 * Where the user stands on `now`, with the registered licence key if there is one. A business start date that is
 * missing or not a date counts as today (the store saves today's then); one in the future (a clock set back) counts
 * as today too.
 */
export function licenceState(c: { usage: Usage; evaluationStart: string }, now: Date, licence: LicenceInfo | null = null): LicenceState {
  if (licence) return { kind: 'licensed', licence }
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

/** The device's join (#58), read locally by the app (src-tauri/src/device.rs `DeviceJoin`). */
export interface DeviceJoin {
  kind: 'entra' | 'domain'
  /** The tenant's display name or the domain's name. */
  name: string
  /** What the answer is remembered by (`config.companyDevice`): `entra:<tenant id>` or `domain:<name>`. */
  key: string
}

/**
 * The company-device hint (#58) is asked once per join: in Personal mode, without a licence key, on a device joined
 * to Entra ID or a domain whose answer config.json does not hold yet.
 */
export function asksCompanyDevice(
  c: { usage: Usage; companyDevice: string },
  licence: LicenceInfo | null,
  join: DeviceJoin | null,
): join is DeviceJoin {
  return !licence && c.usage === 'personal' && join !== null && join.key !== '' && c.companyDevice.toLowerCase() !== join.key.toLowerCase()
}

/** "joined to Contoso's Microsoft Entra ID" / "joined to the domain corp.example". */
export function joinText(j: DeviceJoin): string {
  if (j.kind === 'entra') return `joined to ${j.name ? `${j.name}'s ` : ''}Microsoft Entra ID`
  return `joined to the domain ${j.name}`
}

/** The licence's note on this build, '' when it covers it. */
export function coverageText(l: LicenceInfo): string {
  return l.coversBuild ? '' : `This version (${l.buildDate}) is newer than the licence's updates: it keeps working, and a renewal covers it.`
}

/** The About dialog's line. */
export function licenceText(s: LicenceState): string {
  switch (s.kind) {
    case 'licensed': {
      const l = s.licence
      const seats = l.type === 'site' ? 'site licence' : `${l.seats} ${l.seats === 1 ? 'seat' : 'seats'}`
      return `Business licence for ${l.name} (${seats}, updates until ${l.updatesUntil})`
    }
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
