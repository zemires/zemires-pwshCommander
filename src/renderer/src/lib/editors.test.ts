// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config'
import { EDITOR_COMMANDS, EDITOR_PRESETS, editorFolder, editorFor, editorForProgram, savedEditor } from './editors'
import { editCmd } from './ps'

describe('F4 editor setting', () => {
  it('suggests the default first, each command once and with the path placeholder', () => {
    expect(EDITOR_COMMANDS[0]).toBe(DEFAULT_CONFIG.editor)
    expect(new Set(EDITOR_COMMANDS).size).toBe(EDITOR_PRESETS.length)
    for (const c of EDITOR_COMMANDS) expect(c).toContain('{path}')
  })

  it('takes where a known editor runs, and keeps the choice for others', () => {
    expect(editorFor('vim {path}', false)).toEqual({ editor: 'vim {path}', editorInTerminal: true })
    expect(editorFor('code {path}', true)).toEqual({ editor: 'code {path}', editorInTerminal: false })
    expect(editorFor('mine {path}', true)).toEqual({ editor: 'mine {path}', editorInTerminal: true })
  })

  it('opens at a line, and without one runs as before', () => {
    const cmd = (name: string, line?: number): string => editCmd(EDITOR_PRESETS.find((p) => p.name === name)!.editor, 'D:\\a b.ts', line)
    expect(cmd('Visual Studio Code', 12)).toBe("code -g 'D:\\a b.ts:12'")
    expect(cmd('Visual Studio Code')).toBe("code -g 'D:\\a b.ts'")
    expect(cmd('Vim', 12)).toBe("vim +12 'D:\\a b.ts'")
    expect(cmd('Vim')).toBe("vim 'D:\\a b.ts'")
    expect(cmd('Notepad++', 3)).toBe("& 'C:\\Program Files\\Notepad++\\notepad++.exe' -n3 'D:\\a b.ts'")
    expect(cmd('Notepad (default)', 12)).toBe(cmd('Notepad (default)'))
    for (const p of EDITOR_PRESETS) if (p.before) expect(editCmd(p.before, 'D:\\a b.ts', 9)).not.toContain('9')
    expect(editorForProgram('C:\\Tools\\nvim.exe').editor).toBe("& 'C:\\Tools\\nvim.exe' +{line} {path}")
  })

  it('quotes a chosen program and knows terminal editors', () => {
    const s = editorForProgram("C:\\Program Files\\It's\\ed.exe")
    expect(s).toEqual({ editor: "& 'C:\\Program Files\\It''s\\ed.exe' {path}", editorInTerminal: false })
    expect(editCmd(s.editor, 'D:\\a b.txt')).toBe("& 'C:\\Program Files\\It''s\\ed.exe' 'D:\\a b.txt'")
    expect(editorForProgram('C:\\Tools\\nvim.exe').editorInTerminal).toBe(true)
    expect(editorForProgram('C:\\Tools\\gvim.exe').editorInTerminal).toBe(false)
  })

  it('browses from the folder of the current program', () => {
    expect(editorFolder("& 'D:\\My Tools\\ed\\ed.exe' {path}")).toBe('D:\\My Tools\\ed\\')
    expect(editorFolder('code {path}')).toBe('C:\\Program Files')
  })

  it('saves the default for an empty command', () => {
    expect(savedEditor({ editor: '  ', editorInTerminal: true })).toEqual({ editor: DEFAULT_CONFIG.editor, editorInTerminal: false })
    expect(savedEditor({ editor: ' vim {path} ', editorInTerminal: true })).toEqual({ editor: 'vim {path}', editorInTerminal: true })
  })
})
