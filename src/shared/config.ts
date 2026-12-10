// User configuration: %APPDATA%\pwshCommander\config.json, merged over these defaults.

export interface CustomCommand {
  /** Shown in the command bar / used as action id `cmd:<name>` */
  name: string
  title?: string
  /** PowerShell. Selection variables ($sel, $selPaths, $cur, $other, $target, $source) are available. */
  script: string
  /** typed (default): echoed in the terminal and added to history. silent: runs quietly. */
  kind?: 'typed' | 'silent'
  /** Move focus to the terminal while it runs (interactive commands). */
  terminal?: boolean
}

export interface Config {
  /** Starting folders. Empty = user profile. */
  leftPath: string
  rightPath: string
  showHidden: boolean
  /** Editor command for F4. `{path}` is replaced by the quoted path. */
  editor: string
  /** Editor runs inside the terminal (vim, nano, micro...): focus moves to the terminal. */
  editorInTerminal: boolean
  /** Terminal share of the window height, 0.15–0.85 */
  terminalHeight: number
  fontSize: number
  /** Chord → action id. Overrides/extends the built-in Total Commander keymap. Use "" to unbind. */
  keys: Record<string, string>
  commands: CustomCommand[]
  /** Ctrl+D directory hotlist */
  hotlist: string[]
}

export const DEFAULT_CONFIG: Config = {
  leftPath: '',
  rightPath: '',
  showHidden: true,
  editor: 'Start-Process notepad.exe -ArgumentList {path}',
  editorInTerminal: false,
  terminalHeight: 0.4,
  fontSize: 13,
  keys: {},
  commands: [
    {
      name: 'zip',
      title: 'Compress selection to archive.zip',
      script: 'Compress-Archive -LiteralPath $selPaths -DestinationPath (Join-Path $target "archive.zip") -Force',
    },
  ],
  hotlist: [],
}

export function mergeConfig(user: Partial<Config> | null | undefined): Config {
  if (!user || typeof user !== 'object') return { ...DEFAULT_CONFIG }
  return {
    ...DEFAULT_CONFIG,
    ...user,
    keys: { ...DEFAULT_CONFIG.keys, ...(user.keys ?? {}) },
    commands: Array.isArray(user.commands) ? user.commands : DEFAULT_CONFIG.commands,
    hotlist: Array.isArray(user.hotlist) ? user.hotlist : DEFAULT_CONFIG.hotlist,
  }
}
