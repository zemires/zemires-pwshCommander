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
  /** File list font. "" = design-system font (Stack Sans Text). */
  listFontFamily: string
  listFontSize: number
  /** Show the Windows shell icon of each file and folder. */
  showIcons: boolean
  /** Terminal font. "" = design-system font (Caskaydia Cove) with Nerd Font fallbacks. */
  terminalFontFamily: string
  terminalFontSize: number
  /** Terminal line height as a multiple of the font size. */
  terminalLineHeight: number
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
  listFontFamily: '',
  listFontSize: 13,
  showIcons: true,
  terminalFontFamily: '',
  terminalFontSize: 13,
  terminalLineHeight: 1,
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

export const LIMITS = {
  listFontSize: [9, 24],
  terminalFontSize: [8, 32],
  terminalLineHeight: [0.8, 2],
} as const

const clamp = (v: unknown, [lo, hi]: readonly [number, number], fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback

export function mergeConfig(user: (Partial<Config> & { fontSize?: number }) | null | undefined): Config {
  if (!user || typeof user !== 'object') return { ...DEFAULT_CONFIG }
  return {
    ...DEFAULT_CONFIG,
    ...user,
    listFontSize: clamp(user.listFontSize, LIMITS.listFontSize, DEFAULT_CONFIG.listFontSize),
    // `fontSize` was the terminal font size before the settings screen existed.
    terminalFontSize: clamp(user.terminalFontSize ?? user.fontSize, LIMITS.terminalFontSize, DEFAULT_CONFIG.terminalFontSize),
    terminalLineHeight: clamp(user.terminalLineHeight, LIMITS.terminalLineHeight, DEFAULT_CONFIG.terminalLineHeight),
    keys: { ...DEFAULT_CONFIG.keys, ...(user.keys ?? {}) },
    commands: Array.isArray(user.commands) ? user.commands : DEFAULT_CONFIG.commands,
    hotlist: Array.isArray(user.hotlist) ? user.hotlist : DEFAULT_CONFIG.hotlist,
  }
}
