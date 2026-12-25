// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The F4 editor of Settings → General → Operations: the commands it suggests, and the command for a chosen program.

import { DEFAULT_CONFIG, type Config } from '@shared/config'
import { q } from './ps'

export type EditorSetting = Pick<Config, 'editor' | 'editorInTerminal'>

interface EditorPreset extends EditorSetting {
  name: string
  /** What was suggested before {line}, so a saved one is still known. */
  before?: string
}

/** Typical editors, the default first. Programs that are not on PATH after their setup use its default folder. */
export const EDITOR_PRESETS: readonly EditorPreset[] = [
  { name: 'Notepad (default)', editor: DEFAULT_CONFIG.editor, editorInTerminal: DEFAULT_CONFIG.editorInTerminal },
  { name: 'Visual Studio Code', editor: 'code -g {path}:{line}', before: 'code {path}', editorInTerminal: false },
  { name: 'Notepad++', editor: "& 'C:\\Program Files\\Notepad++\\notepad++.exe' -n{line} {path}", before: "& 'C:\\Program Files\\Notepad++\\notepad++.exe' {path}", editorInTerminal: false },
  { name: 'Sublime Text', editor: "& 'C:\\Program Files\\Sublime Text\\subl.exe' {path}:{line}", before: "& 'C:\\Program Files\\Sublime Text\\subl.exe' {path}", editorInTerminal: false },
  { name: 'Microsoft Edit', editor: 'edit {path}', editorInTerminal: true },
  { name: 'Vim', editor: 'vim +{line} {path}', before: 'vim {path}', editorInTerminal: true },
  { name: 'Neovim', editor: 'nvim +{line} {path}', before: 'nvim {path}', editorInTerminal: true },
  { name: 'nano', editor: 'nano +{line} {path}', before: 'nano {path}', editorInTerminal: true },
  { name: 'micro', editor: 'micro +{line} {path}', before: 'micro {path}', editorInTerminal: true },
]

export const EDITOR_COMMANDS: readonly string[] = EDITOR_PRESETS.map((p) => p.editor)
export const EDITOR_NAMES: Readonly<Record<string, string>> = Object.fromEntries(EDITOR_PRESETS.map((p) => [p.editor, p.name]))

/** Programs that draw in the terminal instead of opening a window. */
const TERMINAL_PROGRAMS = /^(edit|vim|vi|nvim|nano|micro|hx|helix)$/i

/** The setting for a typed or picked command: a known one also says where it runs, else `inTerminal` stays. */
export function editorFor(command: string, inTerminal: boolean): EditorSetting {
  const known = EDITOR_PRESETS.find((p) => p.editor === command.trim() || p.before === command.trim())
  return { editor: command, editorInTerminal: known ? known.editorInTerminal : inTerminal }
}

/** How the known programs take a line; others open at the top. */
const LINE_ARGS: readonly [RegExp, string][] = [
  [/^code( - insiders)?$/i, '-g {path}:{line}'],
  [/^notepad\+\+$/i, '-n{line} {path}'],
  [/^(subl|sublime_text)$/i, '{path}:{line}'],
  [/^(vim|gvim|nvim|nano|micro)$/i, '+{line} {path}'],
]

/** The setting for a program chosen with Browse. */
export function editorForProgram(path: string): EditorSetting {
  const name = path.slice(path.lastIndexOf('\\') + 1).replace(/\.[^.]*$/, '')
  const args = LINE_ARGS.find(([r]) => r.test(name))?.[1] ?? '{path}'
  return { editor: `& ${q(path)} ${args}`, editorInTerminal: TERMINAL_PROGRAMS.test(name) }
}

/** Where Browse starts: the folder of the program a command names with its full path, else Program Files. */
export function editorFolder(command: string): string {
  return /[a-z]:\\(?:[^'"\\]+\\)*(?=[^'"\\]+\.(?:exe|com|cmd|bat)\b)/i.exec(command)?.[0] ?? 'C:\\Program Files'
}

/** What Save writes: an empty command means the default editor. */
export function savedEditor(s: EditorSetting): EditorSetting {
  const editor = s.editor.trim()
  return editor ? { editor, editorInTerminal: s.editorInTerminal } : { editor: DEFAULT_CONFIG.editor, editorInTerminal: DEFAULT_CONFIG.editorInTerminal }
}
