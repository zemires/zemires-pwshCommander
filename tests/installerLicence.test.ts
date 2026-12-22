// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HEADLINE, INSTALLER_LICENCE_FILE, SUMMARY_SECTIONS, buildInstallerLicence, markdownToText, stripComments, summaryOf } from '../scripts/installer-licence'

const root = resolve(import.meta.dirname, '..')

describe('installer licence page', () => {
  const text = buildInstallerLicence(root)

  it('starts with the headline, then the summary, then the full PolyForm terms', () => {
    expect(text.startsWith(`${HEADLINE}\n\n`)).toBe(true)
    for (const s of SUMMARY_SECTIONS) expect(text).toContain(`\n${s}\n`)
    const notice = readFileSync(join(root, 'LICENSE'), 'utf8').split(/\r?\n/)[0]
    expect(notice).toMatch(/^Required Notice: /)
    expect(text).toContain(`\n${notice}\n`)
    expect(text).toContain('POLYFORM NONCOMMERCIAL LICENSE 1.0.0')
    expect(text.indexOf('Prices')).toBeLessThan(text.indexOf('POLYFORM'))
    // Every section of the licence is there.
    for (const h of readFileSync(join(root, 'LICENSE'), 'utf8').matchAll(/^## (.+)$/gm)) expect(text).toContain(`\n${h[1]}\n`)
  })

  it('leaves out what is not about the terms, and no Markdown', () => {
    expect(text).not.toContain('Buying a licence')
    expect(text).not.toContain('Contributions')
    expect(text).not.toContain('TODO')
    expect(text).not.toMatch(/[*#`[\]<>]/)
    expect(text).not.toContain('Tauri')
  })

  it('is written into out/, which the build creates and git ignores', () => {
    expect(INSTALLER_LICENCE_FILE.startsWith('out/')).toBe(true)
    const conf = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8')) as {
      build: { beforeBuildCommand: string }
      bundle: { licenseFile: string }
    }
    expect(conf.bundle.licenseFile).toBe(`../${INSTALLER_LICENCE_FILE}`)
    expect(conf.build.beforeBuildCommand).toMatch(/^node scripts\/installer-licence\.ts && /)
  })
})

describe('markdownToText', () => {
  it('turns tables, links, emphasis, code and comments into plain lines', () => {
    const md = [
      '# Title',
      '',
      'Some **bold** and *em* text, a [link](LICENSE), a [site](https://zemires.io), <https://x.org/a> and `code`.',
      'Continued on a second line.',
      '<!-- TODO: hidden',
      'still hidden -->',
      '',
      '> Quoted.',
      '',
      '| A | B | C |',
      '| --- | --- | --- |',
      '| a1 | **b1** | c1 |',
      '',
      '- item one',
      '* item two',
    ].join('\r\n')
    expect(markdownToText(md)).toBe(
      [
        'TITLE',
        '',
        'Some bold and em text, a link, a site (https://zemires.io), https://x.org/a and "code". Continued on a second line.',
        '',
        'Quoted.',
        '',
        'A: B · C',
        '- a1: b1 · c1',
        '',
        '- item one',
        '- item two',
      ].join('\n'),
    )
  })
})

describe('stripComments', () => {
  it('removes every comment, also one that removing another forms, and an unclosed one', () => {
    expect(stripComments('a<!-- x -->b<!-- y\nz -->c')).toBe('abc')
    expect(stripComments('a<!<!-- x -->-- y -->b')).toBe('ab')
    expect(stripComments('a<!-- never closed')).toBe('a')
    expect(stripComments('plain')).toBe('plain')
  })
})

describe('summaryOf', () => {
  it('keeps the introduction and the sections named', () => {
    const md = '# T\n\nIntro.\n\n## One\n\n1\n\n## Two\n\n2\n\n## Three\n\n3\n'
    expect(summaryOf(md, ['Three', 'One'])).toBe('# T\n\nIntro.\n\n\n## Three\n\n3\n\n## One\n\n1\n\n')
  })

  it('fails on a section COMMERCIAL.md no longer has', () => {
    expect(() => summaryOf('# T\n', ['Gone'])).toThrow(/no section "## Gone"/)
  })
})
