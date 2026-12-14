import { describe, expect, it } from 'vitest'
import { safeFileName, uniqueName } from './drop'

describe('safeFileName', () => {
  it('keeps ordinary names', () => {
    expect(safeFileName('Report Q4.pdf')).toBe('Report Q4.pdf')
    expect(safeFileName('Re: Meeting.msg')).toBe('Re_ Meeting.msg')
  })

  it('replaces separators, reserved and control characters', () => {
    expect(safeFileName('..\\..\\evil.exe')).toBe('.._.._evil.exe')
    expect(safeFileName('a/b<c>d|e?f*g"h')).toBe('a_b_c_d_e_f_g_h')
    expect(safeFileName('tab\there\n')).toBe('tab_here_')
  })

  it('drops trailing dots and spaces, and fills empty names', () => {
    expect(safeFileName('name. . ')).toBe('name')
    expect(safeFileName('')).toBe('attachment')
    expect(safeFileName('...')).toBe('attachment')
  })

  it('prefixes reserved device names', () => {
    expect(safeFileName('CON')).toBe('_CON')
    expect(safeFileName('nul.txt')).toBe('_nul.txt')
    expect(safeFileName('console.txt')).toBe('console.txt')
  })

  it('shortens long names and keeps the extension', () => {
    const n = safeFileName(`${'x'.repeat(300)}.docx`)
    expect(n.length).toBe(200)
    expect(n.endsWith('.docx')).toBe(true)
  })
})

describe('uniqueName', () => {
  it('numbers names already taken, case-insensitively', () => {
    const taken = new Set(['a.txt', 'a (2).txt', 'readme'])
    expect(uniqueName('b.txt', taken)).toBe('b.txt')
    expect(uniqueName('A.txt', taken)).toBe('A (3).txt')
    expect(uniqueName('README', taken)).toBe('README (2)')
  })
})
