import { describe, expect, it } from 'vitest'
import type { Entry } from '@shared/protocol'
import { UP, findMatch, formatSize, joinPath, maskToRegExp, quickPattern, samePath, sortEntries, splitExt } from './entries'
import { cmdLineToken, copyCmd, deleteCmd, editCmd, openCmd, pathsArg, q } from './ps'
import { altSearchChar, buildKeymap, chord, printable } from './keys'
import { iconKey } from './icons'
import { fontStack, listMetrics } from './layout'
import { mergeConfig } from '@shared/config'
import { formatDuration, isJobActive, jobStatus } from './jobs'
import { jobCmd } from './ps'

describe('quick filter and search', () => {
  const names = (re: RegExp | null, list: string[]): string[] => list.filter((n) => re?.test(n))
  const files = ['Report 2026.pdf', 'report.txt', 'notes.md', 'readme.TXT', 'deport.log']

  it('filters by substring, or by whole-name mask with wildcards', () => {
    expect(names(quickPattern('port', 'filter'), files)).toEqual(['Report 2026.pdf', 'report.txt', 'deport.log'])
    expect(names(quickPattern('*.txt', 'filter'), files)).toEqual(['report.txt', 'readme.TXT'])
    expect(names(quickPattern('*.md;*.log', 'filter'), files)).toEqual(['notes.md', 'deport.log'])
    expect(names(quickPattern('re?ort*', 'filter'), files)).toEqual(['Report 2026.pdf', 'report.txt'])
    expect(names(quickPattern('t 2', 'filter'), files)).toEqual(['Report 2026.pdf']) // spaces are literal
    expect(quickPattern('', 'filter')).toBeNull()
  })

  it('searches by prefix, anywhere with a leading *', () => {
    expect(names(quickPattern('re', 'search'), files)).toEqual(['Report 2026.pdf', 'report.txt', 'readme.TXT'])
    expect(names(quickPattern('*port', 'search'), files)).toEqual(['Report 2026.pdf', 'report.txt', 'deport.log'])
    expect(names(quickPattern('(', 'search'), ['(a)', 'b'])).toEqual(['(a)'])
  })

  it('starts a search from Alt+character, not AltGr, the numpad or Alt+F-keys', () => {
    const k = (key: string, code: string, mods: Partial<Record<'altKey' | 'ctrlKey' | 'shiftKey' | 'metaKey', boolean>> = {}) => ({
      key,
      code,
      altKey: true,
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
      ...mods,
    })
    expect(altSearchChar(k('r', 'KeyR'))).toBe('r')
    expect(altSearchChar(k('R', 'KeyR', { shiftKey: true }))).toBe('R')
    expect(altSearchChar(k('.', 'Period'))).toBe('.')
    expect(altSearchChar(k('@', 'Digit2', { ctrlKey: true }))).toBeNull() // AltGr
    expect(altSearchChar(k('1', 'Numpad1'))).toBeNull()
    expect(altSearchChar(k('F7', 'F7'))).toBeNull()
    expect(altSearchChar(k('r', 'KeyR', { altKey: false }))).toBeNull()
  })

  it('finds the next and previous match, wrapping and skipping ..', () => {
    const list = [UP, ...['a1', 'b', 'a2', 'c', 'a3'].map((n) => e(n))]
    const re = quickPattern('a', 'search')!
    expect(findMatch(list, re, 0, 1)).toBe(1)
    expect(findMatch(list, re, 2, 1)).toBe(3)
    expect(findMatch(list, re, 6, 1)).toBe(1) // wraps
    expect(findMatch(list, re, 2, -1)).toBe(1)
    expect(findMatch(list, re, 0, -1)).toBe(5) // wraps backwards past ..
    expect(findMatch(list, quickPattern('zz', 'search')!, 0, 1)).toBe(-1)
  })
})

describe('jobs', () => {
  const job = (state: string, extra: object = {}) =>
    ({ id: 1, name: 'x', command: '', state, percent: -1, status: null, errors: 0, error: null, started: 0, ended: 0, ...extra }) as const

  it('classifies job states', () => {
    expect(isJobActive('Running')).toBe(true)
    expect(isJobActive('Stopping')).toBe(true)
    expect(isJobActive('Completed')).toBe(false)
    expect(jobStatus(job('Running', { percent: 42 }))).toEqual({ label: '42%', tone: 'running' })
    expect(jobStatus(job('Completed', { errors: 2 }))).toEqual({ label: '2 errors', tone: 'warn' })
    expect(jobStatus(job('Stopped')).label).toBe('Cancelled')
  })

  it('formats durations and job commands', () => {
    expect(formatDuration(4200)).toBe('4s')
    expect(formatDuration(125000)).toBe('2m 05s')
    expect(formatDuration(3780000)).toBe('1h 03m')
    expect(jobCmd('Copy', '$selPaths', "D:\\it's")).toBe("Start-PcJob Copy $selPaths 'D:\\it''s'")
    expect(jobCmd('Recycle', "'a.txt'")).toBe("Start-PcJob Recycle 'a.txt'")
  })
})

describe('icons', () => {
  it('shares icons by extension, keeps own icons per file', () => {
    expect(iconKey(e('Report.PDF'), 'C:\\x', 'FileSystem')).toEqual({ key: '.pdf', path: 'C:\\x\\Report.PDF', kind: 'ext' })
    expect(iconKey(e('README'), 'C:\\x', 'FileSystem')?.key).toBe('noext')
    expect(iconKey(e('Tool.exe'), 'C:\\x', 'FileSystem')).toEqual({ key: 'c:\\x\\tool.exe', path: 'C:\\x\\Tool.exe', kind: 'path' })
    expect(iconKey(e('d', true), 'C:\\x', 'FileSystem')?.kind).toBe('dir')
    expect(iconKey(e('Desktop', true, 0, 0, 'r'), 'C:\\u', 'FileSystem')?.key).toBe('c:\\u\\desktop')
    expect(iconKey(e('Software', true), 'HKCU:\\', 'Registry')?.kind).toBe('dir')
    expect(iconKey(e('value'), 'Env:\\', 'Environment')).toBeNull()
  })
})

describe('layout & config', () => {
  it('derives row height and columns from the font size', () => {
    expect(listMetrics(13, true).row).toBe(21)
    expect(listMetrics(9, false).row).toBe(18)
    expect(listMetrics(13, true).columns.startsWith('16px ')).toBe(true)
    expect(listMetrics(13, false).columns.startsWith('minmax')).toBe(true)
  })

  it('builds font stacks', () => {
    expect(fontStack('', 'monospace')).toBe('monospace')
    expect(fontStack('Fira Code', 'monospace')).toBe('"Fira Code", monospace')
    expect(fontStack("'X'", 'serif')).toBe("'X', serif")
  })

  it('migrates fontSize and clamps font settings', () => {
    const c = mergeConfig({ fontSize: 15, listFontSize: 99, terminalLineHeight: Number.NaN } as never)
    expect(c.terminalFontSize).toBe(15)
    expect(c.listFontSize).toBe(24)
    expect(c.terminalLineHeight).toBe(1)
  })
})

const e = (n: string, d = false, s = 0, m = 0, a = ''): Entry => ({ n, d, s, m, a })

describe('entries', () => {
  it('sorts directories first, natural order', () => {
    const r = sortEntries([e('b10.txt'), e('B2.txt'), e('zdir', true), e('adir', true)], { key: 'name', desc: false }, true)
    expect(r.map((x) => x.n)).toEqual(['adir', 'zdir', 'B2.txt', 'b10.txt'])
  })

  it('sorts by size descending, keeping dirs on top', () => {
    const r = sortEntries([e('a', false, 1), e('b', false, 3), e('d', true)], { key: 'size', desc: true }, true)
    expect(r.map((x) => x.n)).toEqual(['d', 'b', 'a'])
  })

  it('hides hidden entries when asked', () => {
    expect(sortEntries([e('x', false, 0, 0, 'h'), e('y')], { key: 'name', desc: false }, false)).toHaveLength(1)
  })

  it('splits extensions like TC', () => {
    expect(splitExt(e('a.tar.gz'))).toEqual(['a.tar', 'gz'])
    expect(splitExt(e('.gitignore'))).toEqual(['.gitignore', ''])
    expect(splitExt(e('dir.x', true))).toEqual(['dir.x', ''])
  })

  it('joins provider paths', () => {
    expect(joinPath('C:\\', 'x')).toBe('C:\\x')
    expect(joinPath('HKCU:\\Software', 'X')).toBe('HKCU:\\Software\\X')
    expect(samePath('C:\\Users\\', 'c:\\users')).toBe(true)
  })

  it('matches select masks', () => {
    const re = maskToRegExp('*.txt;*.MD a?c')
    expect(['x.txt', 'README.md', 'abc'].every((n) => re.test(n))).toBe(true)
    expect(re.test('x.txt.bak')).toBe(false)
  })

  it('formats sizes', () => {
    expect(formatSize(-1)).toBe('')
    expect(formatSize(512)).toBe('512')
    expect(formatSize(1536)).toBe('1.5 k')
  })
})

describe('ps', () => {
  it('quotes single and typographic quotes', () => {
    expect(q("it's")).toBe("'it''s'")
    expect(q('a\u2019b')).toBe("'a\u2019\u2019b'")
  })

  it('spells out small selections, uses $selPaths for large ones', () => {
    expect(pathsArg(['a', 'b'], ['C:\\a', 'C:\\b'], true)).toBe("'a','b'")
    expect(pathsArg(['a'], ['C:\\a'], false)).toBe("'C:\\a'")
    expect(pathsArg(['1', '2', '3', '4'], ['1', '2', '3', '4'], true)).toBe('$selPaths')
  })

  it('builds commands', () => {
    expect(copyCmd("'a'", 'D:\\x')).toBe("Copy-Item -LiteralPath 'a' -Destination 'D:\\x' -Recurse")
    expect(deleteCmd("'a'", false, true)).toBe("Remove-ItemToRecycleBin -LiteralPath 'a'")
    expect(deleteCmd("'a'", false, false)).toBe("Remove-Item -LiteralPath 'a' -Recurse -Force")
    expect(openCmd('tool.EXE')).toEqual({ script: "& '.\\tool.EXE'", terminal: true })
    expect(openCmd('doc.pdf').terminal).toBe(false)
    expect(openCmd('run.ps1', 'C:\\x').script).toBe("& 'C:\\x\\run.ps1'")
    expect(openCmd('doc.pdf', 'C:\\').script).toBe("Invoke-Item -LiteralPath 'C:\\doc.pdf'")
    expect(editCmd('code {path}', 'C:\\a b')).toBe("code 'C:\\a b'")
    expect(editCmd('vim', 'x')).toBe("vim 'x'")
    expect(cmdLineToken('plain.txt')).toBe('plain.txt')
    expect(cmdLineToken('a b.txt')).toBe("'a b.txt'")
  })
})

describe('keys', () => {
  const k = (key: string, code: string, mods: Partial<{ ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({
    key,
    code,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  })

  it('normalises chords', () => {
    expect(chord(k('F6', 'F6', { shiftKey: true }))).toBe('Shift+F6')
    expect(chord(k('ArrowLeft', 'ArrowLeft', { ctrlKey: true }))).toBe('Ctrl+Left')
    expect(chord(k('+', 'NumpadAdd'))).toBe('Num+')
    expect(chord(k('a', 'KeyA', { ctrlKey: true }))).toBe('Ctrl+A')
    expect(chord(k('A', 'KeyA', { shiftKey: true }))).toBe('A')
    expect(chord(k('Control', 'ControlLeft', { ctrlKey: true }))).toBe('')
  })

  it('detects printable keys for the command line', () => {
    expect(printable(k('a', 'KeyA'))).toBe('a')
    expect(printable(k(' ', 'Space'))).toBeNull()
    expect(printable(k('+', 'NumpadAdd'))).toBeNull()
    expect(printable(k('+', 'Equal', { shiftKey: true }))).toBe('+')
    expect(printable(k('c', 'KeyC', { ctrlKey: true }))).toBeNull()
  })

  it('lets users override and unbind keys', () => {
    const m = buildKeymap({ F3: '', 'Ctrl+Q': 'cmd:zip' })
    expect(m.has('F3')).toBe(false)
    expect(m.get('Ctrl+Q')).toBe('cmd:zip')
    expect(m.get('F5')).toBe('copy')
  })
})
