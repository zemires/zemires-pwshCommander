// The tools the agent may call. Main offers them to the model; the renderer runs them (lib/agentTools.ts
// parses the arguments and formats the results, store/agent.ts runs them). Read-only tools run without asking.

import type { ToolSpec } from './agent'

/** Limits the renderer applies to the arguments (defaults and maximums). */
export const TOOL_LIMITS = {
  listMax: { def: 200, max: 500 },
  readBytes: { def: 20_000, max: 100_000 },
  findMax: { def: 200, max: 1000 },
  terminalLines: { def: 100, max: 400 },
} as const

const str = (description: string): Record<string, unknown> => ({ type: 'string', description })
const int = (description: string): Record<string, unknown> => ({ type: 'integer', description })
const bool = (description: string): Record<string, unknown> => ({ type: 'boolean', description })
const strings = (description: string): Record<string, unknown> => ({ type: 'array', items: { type: 'string' }, description })
const object = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const PATH = 'A folder or file: absolute, or relative to the active panel. Any PowerShell provider path (C:\\x, HKCU:\\Software, Network:\\server), or a path inside a zip archive (C:\\a\\b.zip\\sub).'

export const READ_TOOLS: ToolSpec[] = [
  {
    name: 'get_context',
    description:
      'The current state: both panels (folder, provider, cursor, selected items), the terminal session (location, busy), PowerShell version and whether the administrator helper runs. Use it when the state given at the start of the turn may be out of date.',
    parameters: object({}),
    changes: false,
  },
  {
    name: 'list_dir',
    description: 'Lists a folder: folders first, then files with size (bytes) and last write time.',
    parameters: object({ path: str(PATH), max: int(`Most items to return (default ${TOOL_LIMITS.listMax.def}, at most ${TOOL_LIMITS.listMax.max}).`) }, ['path']),
    changes: false,
  },
  {
    name: 'read_file',
    description: 'Reads the beginning of a text file (also an entry inside a zip archive). Binary files are reported, not shown.',
    parameters: object(
      { path: str(PATH), maxBytes: int(`Bytes to read (default ${TOOL_LIMITS.readBytes.def}, at most ${TOOL_LIMITS.readBytes.max}).`) },
      ['path'],
    ),
    changes: false,
  },
  {
    name: 'find_items',
    description:
      'Searches files and folders by name and/or content with Find-PcItem (fast, skips binary files for text search, can search inside zip archives). Results are full paths; the user can see the same search with Find-PcItem in the terminal.',
    parameters: object({
      paths: strings('Folders to search (default: the active panel\'s folder).'),
      names: strings('Name masks, e.g. ["*.log", "report*"]. A mask without wildcards matches inside names. Default: all.'),
      exclude: strings('Name masks to leave out.'),
      regex: bool('The names are regular expressions.'),
      depth: int('Subfolder depth: 0 = only the folders given; default: all.'),
      text: str('Only files containing this text.'),
      textRegex: bool('text is a regular expression.'),
      caseSensitive: bool('Match text case-sensitively.'),
      wholeWord: bool('Match text as a whole word.'),
      notContaining: bool('Only files NOT containing text.'),
      archives: bool('Also search inside zip archives.'),
      files: bool('Only files.'),
      dirs: bool('Only folders.'),
      max: int(`Most results (default ${TOOL_LIMITS.findMax.def}, at most ${TOOL_LIMITS.findMax.max}).`),
    }),
    changes: false,
  },
  {
    name: 'dir_size',
    description: 'Total size of a folder with its subfolders (files and folders counted; junctions not followed).',
    parameters: object({ path: str(PATH) }, ['path']),
    changes: false,
  },
  {
    name: 'read_terminal',
    description: 'The last lines of the terminal (the active PowerShell session) as plain text: commands the user ran and their output.',
    parameters: object({ lines: int(`How many lines (default ${TOOL_LIMITS.terminalLines.def}, at most ${TOOL_LIMITS.terminalLines.max}).`) }),
    changes: false,
  },
  {
    name: 'get_last_error',
    description:
      'The error of the last command in the terminal, if it failed: message, the command line, error id, category, exception type, position and script stack.',
    parameters: object({}),
    changes: false,
  },
  {
    name: 'get_help',
    description:
      'A PowerShell command\'s syntax and full help (Get-Help -Full), for cmdlets, functions and modules installed on this machine. Does not see functions defined only in the user\'s session.',
    parameters: object({ command: str('The command name, e.g. Copy-PcItem or Get-ChildItem.') }, ['command']),
    changes: false,
  },
]
