import { describe, expect, it } from 'vitest'
import type { Entry } from '@shared/protocol'
import { formatSize, joinPath, maskToRegExp, samePath, sortEntries, splitExt } from './entries'
import { cmdLineToken, copyCmd, deleteCmd, editCmd, openCmd, pathsArg, q } from './ps'
import { buildKeymap, chord, printable } from './keys'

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
