// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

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

const SCRIPT_NAME = 'The file name without .ps1, Verb-Noun with an approved verb, e.g. Rename-PhotoByDate (letters, digits, - and _).'
const SCRIPT_DESCRIPTION = 'One or two sentences for scripts.md: what it does and its parameters.'

const PATH = 'A folder or file: absolute, or relative to the active panel. Any PowerShell provider path (C:\\x, HKCU:\\Software, Network:\\server), or a path inside an archive (C:\\a\\b.zip\\sub).'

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
    description: 'Reads the beginning of a text file (also an entry inside an archive). Binary files are reported, not shown.',
    parameters: object(
      { path: str(PATH), maxBytes: int(`Bytes to read (default ${TOOL_LIMITS.readBytes.def}, at most ${TOOL_LIMITS.readBytes.max}).`) },
      ['path'],
    ),
    changes: false,
  },
  {
    name: 'find_items',
    description:
      'Searches files and folders by name and/or content with Find-PcItem (fast, skips binary files for text search, can search inside archives). Results are full paths; the user can see the same search with Find-PcItem in the terminal.',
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
      archives: bool('Also search inside archives.'),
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

const SIDE = { type: 'string', enum: ['active', 'other'], description: 'Which panel: the active one (default) or the other one.' }
const PATHS = 'Items: absolute paths, or names relative to the active panel. Spell every path out (the tools quote them); do not use $sel or other variables here.'

/** Change only what the panels show: no card. */
export const PANEL_TOOLS: ToolSpec[] = [
  {
    name: 'select_items',
    description:
      'Selects items in a panel (all in one folder; the panel goes to that folder first if needed), so the user sees them and $sel/$selPaths hold them. Use it to show results of a search, or before the user acts on them.',
    parameters: object({ paths: strings(PATHS), side: SIDE, add: bool('Add to the current selection instead of replacing it.') }, ['paths']),
    changes: false,
  },
  {
    name: 'navigate',
    description: 'Opens a folder in a panel (the active panel also moves the terminal there).',
    parameters: object({ path: str(PATH), side: SIDE }, ['path']),
    changes: false,
  },
]

/**
 * Changing tools: each shows a card with the exact PowerShell; it runs, typed into the active terminal session,
 * only when the user approves it. The result says whether it succeeded and what the terminal showed.
 */
export const CHANGE_TOOLS: ToolSpec[] = [
  {
    name: 'run_command',
    description:
      'Runs a PowerShell script in the active terminal session, after the user approves it on a card. Use it for anything the specific tools do not cover. Write best-practice PowerShell (full cmdlet and parameter names, -LiteralPath, pwshCommander cmdlets and variables). The script is checked first: one that does not parse comes back as an error to fix.',
    parameters: object(
      {
        script: str('The PowerShell to run (at most 20000 characters). Multi-line is fine.'),
        explanation: str('One line for the card: what it does, e.g. "Number the 12 selected photos by date".'),
        saveAs: object(
          {
            name: str(SCRIPT_NAME),
            description: str(SCRIPT_DESCRIPTION),
          },
          ['name', 'description'],
        ),
        arguments: str('Only with saveAs: the arguments for this run of the saved script, as PowerShell (e.g. "-Digits 3"). Empty for none.'),
      },
      ['script', 'explanation'],
    ),
    changes: true,
  },
  {
    name: 'copy_items',
    description:
      'Copies files and folders (Copy-PcItem: asks the user before overwriting unless force; folders merge). Into archives too. Destination: an existing folder receives the items; for one item a new path is its new name.',
    parameters: object({ paths: strings(PATHS), destination: str(PATH), force: bool('Overwrite existing files without asking (only when the user asked for it).') }, ['paths', 'destination']),
    changes: true,
  },
  {
    name: 'move_items',
    description: 'Moves files and folders (Move-PcItem: asks before overwriting unless force; folders merge). Same destination rules as copy_items.',
    parameters: object({ paths: strings(PATHS), destination: str(PATH), force: bool('Overwrite existing files without asking (only when the user asked for it).') }, ['paths', 'destination']),
    changes: true,
  },
  {
    name: 'rename_items',
    description:
      'Renames items in place (one Rename-Item each; the card shows an old → new table). Check for collisions first: a new name that exists fails. For many items or names computed from data, plan the names with read tools first.',
    parameters: object(
      {
        items: {
          type: 'array',
          description: 'The renames, at most 200.',
          items: object({ path: str(PATH), newName: str('The new name only (no folder), e.g. "001 holiday.jpg".') }, ['path', 'newName']),
        },
      },
      ['items'],
    ),
    changes: true,
  },
  {
    name: 'delete_items',
    description: 'Deletes items: to the Recycle Bin by default, permanently only when the user says so. Inside archives always permanently.',
    parameters: object({ paths: strings(PATHS), permanent: bool('Delete permanently instead of to the Recycle Bin.') }, ['paths']),
    changes: true,
  },
  {
    name: 'new_folder',
    description: 'Creates a folder (also inside an archive).',
    parameters: object({ path: str(PATH) }, ['path']),
    changes: true,
  },
  {
    name: 'save_script',
    description:
      'Saves a reusable script into the script library (shown under Saved scripts) without running it, after the user approves it on a card. A script of the same name is replaced: read it first (read_file on its path). To save and run at once, use run_command with saveAs.',
    parameters: object({ name: str(SCRIPT_NAME), description: str(SCRIPT_DESCRIPTION), script: str('The script (at most 20000 characters): comment-based help and a param() block.') }, [
      'name',
      'description',
      'script',
    ]),
    changes: true,
  },
  {
    name: 'run_script',
    description: 'Runs a script from the library (Saved scripts) by its full path in the active terminal session, after the user approves it on a card.',
    parameters: object({ name: str("The saved script's name, as listed under Saved scripts."), arguments: str('Its arguments as PowerShell, e.g. "-Path $selPaths -Digits 3". Empty for none.') }, ['name']),
    changes: true,
  },
]

/** Everything main offers the model. */
export const AGENT_TOOLS: ToolSpec[] = [...READ_TOOLS, ...PANEL_TOOLS, ...CHANGE_TOOLS]
