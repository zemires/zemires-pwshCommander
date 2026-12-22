// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import {
  asksCompanyDevice,
  coverageText,
  type DeviceJoin,
  EVALUATION_DAYS,
  isDate,
  joinText,
  type LicenceInfo,
  licenceState,
  licenceText,
  parseUsage,
  toDate,
  usagePatch,
} from './licence'

const day = (s: string, h = 12): Date => {
  const [y, m, d] = s.split('-').map(Number)
  return new Date(y, m - 1, d, h)
}

describe('licenceState', () => {
  it('is unset until asked, and personal never ends', () => {
    expect(licenceState({ usage: '', evaluationStart: '' }, day('2026-12-17'))).toEqual({ kind: 'unset' })
    expect(licenceState({ usage: 'personal', evaluationStart: '2020-01-01' }, day('2026-12-17'))).toEqual({ kind: 'personal' })
  })

  it('counts the 30 days of a business evaluation from its first day', () => {
    const c = { usage: 'business' as const, evaluationStart: '2026-12-01' }
    expect(licenceState(c, day('2026-12-01', 0))).toEqual({ kind: 'evaluation', daysLeft: EVALUATION_DAYS })
    expect(licenceState(c, day('2026-12-02', 23))).toEqual({ kind: 'evaluation', daysLeft: 29 })
    expect(licenceState(c, day('2026-12-30'))).toEqual({ kind: 'evaluation', daysLeft: 1 })
    expect(licenceState(c, day('2026-12-31', 0))).toEqual({ kind: 'unlicensed' })
    expect(licenceState(c, day('2027-06-01'))).toEqual({ kind: 'unlicensed' })
  })

  it('counts whole days across a daylight-saving change', () => {
    // Europe moves its clocks on the last Sunday of March; any time zone gives whole days here.
    const c = { usage: 'business' as const, evaluationStart: '2027-03-20' }
    expect(licenceState(c, day('2027-04-03', 0))).toEqual({ kind: 'evaluation', daysLeft: 16 })
  })

  it('takes a missing, invalid or future start date as today', () => {
    for (const evaluationStart of ['', 'soon', '2026-02-31', '2027-01-10'])
      expect(licenceState({ usage: 'business', evaluationStart }, day('2026-12-17'))).toEqual({ kind: 'evaluation', daysLeft: EVALUATION_DAYS })
  })
})

describe('usagePatch', () => {
  const now = day('2026-12-17')
  it('starts the evaluation when switching to business', () => {
    expect(usagePatch('business', { evaluationStart: '' }, now)).toEqual({ usage: 'business', evaluationStart: '2026-12-17' })
    expect(usagePatch('business', { evaluationStart: 'x' }, now)).toEqual({ usage: 'business', evaluationStart: '2026-12-17' })
  })

  it('keeps an evaluation already started, and leaves it alone for personal use', () => {
    expect(usagePatch('business', { evaluationStart: '2026-11-01' }, now)).toEqual({ usage: 'business' })
    expect(usagePatch('personal', { evaluationStart: '' }, now)).toEqual({ usage: 'personal' })
    expect(usagePatch('personal', { evaluationStart: '2026-11-01' }, now)).toEqual({ usage: 'personal' })
  })
})

describe('helpers', () => {
  it('parses usages and dates', () => {
    expect(parseUsage('business')).toBe('business')
    expect(parseUsage('work')).toBe('')
    expect(parseUsage(undefined)).toBe('')
    expect(isDate('2026-12-17')).toBe(true)
    expect(isDate('2026-2-1')).toBe(false)
    expect(isDate('2026-13-01')).toBe(false)
    expect(toDate(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05')
  })

  it('describes each state', () => {
    expect(licenceText({ kind: 'evaluation', daysLeft: 1 })).toBe('Business evaluation: 1 day left')
    expect(licenceText({ kind: 'evaluation', daysLeft: 12 })).toBe('Business evaluation: 12 days left')
    expect(licenceText({ kind: 'unlicensed' })).toMatch(/30-day evaluation has ended/)
    expect(licenceText({ kind: 'personal' })).toBe('Personal use (free)')
  })
})

describe('licence keys', () => {
  const licence: LicenceInfo = {
    id: 'PC-2026-0001',
    type: 'business',
    name: 'Example AG',
    seats: 5,
    issued: '2026-12-17',
    updatesUntil: '2027-12-17',
    buildDate: '',
    coversBuild: true,
  }

  it('a registered key wins over usage and the evaluation', () => {
    for (const usage of ['', 'personal', 'business'] as const) {
      expect(licenceState({ usage, evaluationStart: '2020-01-01' }, day('2026-12-17'), licence)).toEqual({ kind: 'licensed', licence })
    }
    expect(licenceState({ usage: 'business', evaluationStart: '2020-01-01' }, day('2026-12-17'), null).kind).toBe('unlicensed')
  })

  it('describes the licence and whether it covers this build', () => {
    expect(licenceText({ kind: 'licensed', licence })).toBe('Business licence for Example AG (5 seats, updates until 2027-12-17)')
    expect(licenceText({ kind: 'licensed', licence: { ...licence, seats: 1 } })).toMatch(/\(1 seat,/)
    expect(licenceText({ kind: 'licensed', licence: { ...licence, type: 'site' } })).toMatch(/\(site licence,/)
    expect(coverageText(licence)).toBe('')
    expect(coverageText({ ...licence, buildDate: '2028-01-10', coversBuild: false })).toMatch(/^This version \(2028-01-10\) is newer/)
  })
})

describe('company-device hint (#58)', () => {
  const entra: DeviceJoin = { kind: 'entra', name: 'Contoso', key: 'entra:7f3c-tenant' }
  const domain: DeviceJoin = { kind: 'domain', name: 'CORP', key: 'domain:corp' }
  const licence = { id: 'x' } as LicenceInfo

  it('asks in Personal mode on a joined device, once per join', () => {
    expect(asksCompanyDevice({ usage: 'personal', companyDevice: '' }, null, entra)).toBe(true)
    expect(asksCompanyDevice({ usage: 'personal', companyDevice: 'entra:7f3c-tenant' }, null, entra)).toBe(false)
    expect(asksCompanyDevice({ usage: 'personal', companyDevice: 'ENTRA:7F3C-TENANT' }, null, entra)).toBe(false)
    // Another join (a new employer, or the domain of the same machine) asks again.
    expect(asksCompanyDevice({ usage: 'personal', companyDevice: 'entra:7f3c-tenant' }, null, domain)).toBe(true)
  })

  it('does not ask on a personal device, at work, before the first choice or with a licence key', () => {
    expect(asksCompanyDevice({ usage: 'personal', companyDevice: '' }, null, null)).toBe(false)
    expect(asksCompanyDevice({ usage: 'business', companyDevice: '' }, null, entra)).toBe(false)
    expect(asksCompanyDevice({ usage: '', companyDevice: '' }, null, entra)).toBe(false)
    expect(asksCompanyDevice({ usage: 'personal', companyDevice: '' }, licence, entra)).toBe(false)
  })

  it('names the join', () => {
    expect(joinText(entra)).toBe("joined to Contoso's Microsoft Entra ID")
    expect(joinText({ ...entra, name: '' })).toBe('joined to Microsoft Entra ID')
    expect(joinText(domain)).toBe('joined to the domain CORP')
  })
})