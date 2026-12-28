// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// User configuration: %APPDATA%\pwshCommander\config.json, merged over these defaults.
// Key mappings, commands and the item menu live in keys.ps1 (resources/keys.ps1 is the default).

import { AGENT_LIMITS, DEFAULT_AGENT, parseAgentConfig, parseDock, type AgentConfig, type AgentDock } from './agent'
import { parseColumnLayouts, type ColumnLayouts } from './columns'
import { isDate, parseUsage, type Usage } from './licence'

export interface Config {
  /** Starting folders when the last run's folder (session.json) is gone. Empty = user profile. */
  leftPath: string
  rightPath: string
  /** List hidden and system files and folders (Ctrl+H toggles it). */
  showHidden: boolean
  /** F8/Del moves to the Recycle Bin; Shift+F8/Shift+Del deletes permanently. Off: the other way round. */
  deleteToRecycleBin: boolean
  /** Editor command for F4. `{path}` is replaced by the quoted path, `{line}` by the line to open at (left out without one). */
  editor: string
  /** Editor runs inside the terminal (vim, nano, micro...): focus moves to the terminal. */
  editorInTerminal: boolean
  /** Terminal share of the window height, 0.15–0.85 */
  terminalHeight: number
  /** The left panel's share of the panels' width, 0.15–0.85 */
  panelSplit: number
  /** The panels' columns by provider: order, widths and hidden ones (src/shared/columns.ts). None: the defaults. */
  columns: ColumnLayouts
  /** The same for the PowerShell format view and the list popup, by provider and type. */
  formatColumns: ColumnLayouts
  /** File list font. "" = design-system font (Stack Sans Text). */
  listFontFamily: string
  listFontSize: number
  /** Show the Windows shell icon of each file and folder. */
  showIcons: boolean
  /** Terminal font. "" = Cascadia Mono, with Nerd Font fallbacks for prompt glyphs. */
  terminalFontFamily: string
  terminalFontSize: number
  /** Terminal line height as a multiple of the font size. */
  terminalLineHeight: number
  /** Ctrl+D directory hotlist */
  hotlist: string[]
  /** The hotlist also lists common folders (Documents, Downloads, OneDrive, AppData, PowerShell…). */
  hotlistFolders: boolean
  /** Names of plugins not to load (Settings → Plugins). */
  disabledPlugins: string[]
  /** Agent providers and model (API keys are in secrets.json, encrypted). */
  agent: AgentConfig
  /** Where the agent pane sits next to the terminal. */
  agentDock: AgentDock
  /** Agent pane share of the terminal area, 0.15–0.7 */
  agentSize: number
  /** The title bar's toolbar (keys.ps1 Add-PcToolbarItem): icons, icons and text, text, or hidden. */
  toolbarStyle: ToolbarStyle
  /** The function key bar at the bottom of the window. */
  showFkeyBar: boolean
  /** Light or dark colours, or as Windows is set. The terminal and the agent pane are always dark. */
  appTheme: AppTheme
  /** Syntax colours of highlighted code in the F3 viewer and the agent pane. */
  syntaxTheme: SyntaxTheme
  /** Colour of selected items in the panels, the gallery and the list popup (cyan marks focus and the cursor). */
  selectionColor: SelectionColor
  /** An update version the user chose to skip: automatic checks do not offer it again. */
  skippedUpdate: string
  /** How pwshCommander is used: '' until the first-start dialog asks (src/shared/licence.ts). */
  usage: Usage
  /** The first day of the business evaluation (YYYY-MM-DD, local), '' before switching to business. */
  evaluationStart: string
  /**
   * The company-device hint (#58) was answered on this join (`DeviceJoin.key`: `entra:<tenant>` or `domain:<name>`),
   * so it is not asked again; '' = never answered.
   */
  companyDevice: string
  /** What the app logs (%LOCALAPPDATA%\pwshCommander\logs, 30 days; src-tauri/src/applog.rs). */
  logLevel: LogLevel
}

/** From nothing to every request; each level includes the ones before it. */
export type LogLevel = 'off' | 'error' | 'warn' | 'info' | 'debug'
export const LOG_LEVELS: readonly LogLevel[] = ['off', 'error', 'warn', 'info', 'debug']
export const parseLogLevel = (v: unknown): LogLevel => (LOG_LEVELS.includes(v as LogLevel) ? (v as LogLevel) : 'info')

/** system: Windows' app mode (Settings → Personalization → Colors), followed live. */
export type AppTheme = 'system' | 'light' | 'dark'
export const APP_THEMES: readonly AppTheme[] = ['system', 'light', 'dark']
export const parseAppTheme = (v: unknown): AppTheme => (APP_THEMES.includes(v as AppTheme) ? (v as AppTheme) : 'system')

/**
 * powershell: the session's PSReadLine colours through the terminal's palette, on the window's own background;
 * vs-dark / vs: Visual Studio Code's dark and light colours, on their own background.
 */
export type SyntaxTheme = 'powershell' | 'vs-dark' | 'vs'
export const SYNTAX_THEMES: readonly SyntaxTheme[] = ['powershell', 'vs-dark', 'vs']
export const parseSyntaxTheme = (v: unknown): SyntaxTheme => (SYNTAX_THEMES.includes(v as SyntaxTheme) ? (v as SyntaxTheme) : 'powershell')

/** A design-system tag colour (`--tag-<name>`, `--tag-<name>-soft`); `blue` is the accent cyan. */
export type SelectionColor = 'yellow' | 'orange' | 'red' | 'pink' | 'purple' | 'green' | 'blue'
export const SELECTION_COLORS: readonly SelectionColor[] = ['yellow', 'orange', 'red', 'pink', 'purple', 'green', 'blue']
export const parseSelectionColor = (v: unknown): SelectionColor =>
  SELECTION_COLORS.includes(v as SelectionColor) ? (v as SelectionColor) : 'yellow'

export type ToolbarStyle = 'icon' | 'iconText' | 'text' | 'hidden'
export const TOOLBAR_STYLES: readonly ToolbarStyle[] = ['icon', 'iconText', 'text', 'hidden']
export const parseToolbarStyle = (v: unknown): ToolbarStyle => (TOOLBAR_STYLES.includes(v as ToolbarStyle) ? (v as ToolbarStyle) : 'icon')

export const DEFAULT_CONFIG: Config = {
  leftPath: '',
  rightPath: '',
  showHidden: false,
  deleteToRecycleBin: true,
  editor: 'Start-Process notepad.exe -ArgumentList {path}',
  editorInTerminal: false,
  terminalHeight: 0.4,
  panelSplit: 0.5,
  columns: {},
  formatColumns: {},
  listFontFamily: '',
  listFontSize: 13,
  showIcons: true,
  terminalFontFamily: '',
  terminalFontSize: 13,
  terminalLineHeight: 1,
  hotlist: [],
  hotlistFolders: true,
  disabledPlugins: [],
  agent: DEFAULT_AGENT,
  agentDock: 'right',
  agentSize: 0.35,
  toolbarStyle: 'icon',
  showFkeyBar: true,
  appTheme: 'system',
  syntaxTheme: 'powershell',
  selectionColor: 'yellow',
  skippedUpdate: '',
  usage: '',
  evaluationStart: '',
  companyDevice: '',
  logLevel: 'info',
}

export const LIMITS = {
  agentSize: AGENT_LIMITS.agentSize,
  panelSplit: [0.15, 0.85],
  listFontSize: [9, 24],
  terminalFontSize: [8, 32],
  terminalLineHeight: [0.8, 2],
} as const

const clamp = (v: unknown, [lo, hi]: readonly [number, number], fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback

export function mergeConfig(user: (Partial<Config> & { fontSize?: number; keys?: unknown; commands?: unknown }) | null | undefined): Config {
  if (!user || typeof user !== 'object') return { ...DEFAULT_CONFIG }
  // keys/commands moved to keys.ps1 (carried over once when it is created).
  const { keys: _keys, commands: _commands, ...rest } = user
  return {
    ...DEFAULT_CONFIG,
    ...rest,
    listFontSize: clamp(user.listFontSize, LIMITS.listFontSize, DEFAULT_CONFIG.listFontSize),
    panelSplit: clamp(user.panelSplit, LIMITS.panelSplit, DEFAULT_CONFIG.panelSplit),
    columns: parseColumnLayouts(user.columns),
    formatColumns: parseColumnLayouts(user.formatColumns),
    // `fontSize` was the terminal font size before the settings screen existed.
    terminalFontSize: clamp(user.terminalFontSize ?? user.fontSize, LIMITS.terminalFontSize, DEFAULT_CONFIG.terminalFontSize),
    terminalLineHeight: clamp(user.terminalLineHeight, LIMITS.terminalLineHeight, DEFAULT_CONFIG.terminalLineHeight),
    hotlist: Array.isArray(user.hotlist) ? user.hotlist.filter((p): p is string => typeof p === 'string' && p.trim() !== '') : DEFAULT_CONFIG.hotlist,
    hotlistFolders: typeof user.hotlistFolders === 'boolean' ? user.hotlistFolders : DEFAULT_CONFIG.hotlistFolders,
    disabledPlugins: Array.isArray(user.disabledPlugins) ? user.disabledPlugins.filter((n): n is string => typeof n === 'string') : [],
    deleteToRecycleBin: typeof user.deleteToRecycleBin === 'boolean' ? user.deleteToRecycleBin : DEFAULT_CONFIG.deleteToRecycleBin,
    agent: parseAgentConfig(user.agent),
    agentDock: parseDock(user.agentDock),
    agentSize: clamp(user.agentSize, LIMITS.agentSize, DEFAULT_CONFIG.agentSize),
    toolbarStyle: parseToolbarStyle(user.toolbarStyle),
    showFkeyBar: typeof user.showFkeyBar === 'boolean' ? user.showFkeyBar : DEFAULT_CONFIG.showFkeyBar,
    appTheme: parseAppTheme(user.appTheme),
    syntaxTheme: parseSyntaxTheme(user.syntaxTheme),
    selectionColor: parseSelectionColor(user.selectionColor),
    skippedUpdate: typeof user.skippedUpdate === 'string' ? user.skippedUpdate : '',
    usage: parseUsage(user.usage),
    evaluationStart: isDate(user.evaluationStart) ? user.evaluationStart : '',
    companyDevice: typeof user.companyDevice === 'string' ? user.companyDevice : '',
    logLevel: parseLogLevel(user.logLevel),
  }
}
