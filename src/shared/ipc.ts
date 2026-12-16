import type { BridgeEvent, BridgeOp, BridgeOps, FileHead, IconRequest, OverwriteAnswer, PanelSnapshot, PsColors } from './protocol'
import type { Config, SyntaxTheme } from './config'
import type { MediaKind } from './media'
import type { UpdateState } from './update'
import type { AgentEvent, Capabilities } from './agent'

export const IPC = {
  start: 'session:start',
  sessionNew: 'session:new',
  sessionClose: 'session:close',
  sessionActivate: 'session:activate',
  ptyWrite: 'pty:write',
  ptyResize: 'pty:resize',
  ptyData: 'pty:data',
  request: 'bridge:request',
  selection: 'bridge:selection',
  event: 'bridge:event',
  config: 'config:get',
  openConfig: 'config:open',
  saveConfig: 'config:save',
  icons: 'icons:get',
  openKeys: 'keys:open',
  openPlugins: 'plugins:open',
  shellMenu: 'shell:menu',
  startDrag: 'shell:startDrag',
  overwriteAnswer: 'bridge:overwriteAnswer',
  dialogRequest: 'bridge:dialogRequest',
  browsePath: 'app:browsePath',
  dropStart: 'drop:start',
  dropWrite: 'drop:write',
  dropEnd: 'drop:end',
  lastPaths: 'state:lastPaths',
  saveLastPaths: 'state:saveLastPaths',
  about: 'app:about',
  openUrl: 'app:openUrl',
  openNotices: 'app:openNotices',
  updateState: 'update:state',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  updateChanged: 'update:changed',
  agentSend: 'agent:send',
  agentCancel: 'agent:cancel',
  agentReset: 'agent:reset',
  agentToolResult: 'agent:toolResult',
  agentEvent: 'agent:event',
  agentModels: 'agent:models',
  agentTest: 'agent:test',
  agentSetSecret: 'agent:setSecret',
  agentSecretStatus: 'agent:secretStatus',
  openAgentInstructions: 'agent:openInstructions',
  agentInstructionsPath: 'agent:instructionsPath',
  agentSetCaps: 'agent:setCaps',
  agentGithubStart: 'agent:githubStart',
  agentGithubWait: 'agent:githubWait',
  agentGithubCancel: 'agent:githubCancel',
  agentGithubLogins: 'agent:githubLogins',
  agentScriptSave: 'agent:scriptSave',
  agentScriptInfo: 'agent:scriptInfo',
  openAgentScripts: 'agent:openScripts',
  openAgentScriptIndex: 'agent:openScriptIndex',
  viewerOpen: 'viewer:open',
  viewerContent: 'viewer:content',
  viewerReload: 'viewer:reload',
} as const

/**
 * What an F3 viewer moved into a window of its own shows: the file (text or media) and the colours its
 * code is highlighted in. The window asks main for it once it has loaded, and again for a refresh.
 */
export interface ViewerContent {
  /** The file's path (a zip entry's virtual path, another provider's path). */
  title: string
  /** The path's provider (FileSystem, Archive…), for reading it again; '' when unknown (no refresh). */
  provider: string
  /** The path is in a content store (Azure:…), whose media the bridge downloads first; for reading it again. */
  content?: boolean
  head: FileHead | null
  /** Images, video and audio, from a pcmedia: URL. */
  media: { kind: MediaKind; url: string; size: number } | null
  /** The find box's text. */
  find: string
  syntax: SyntaxTheme
  /** The session's PSReadLine colours, for the 'powershell' syntax theme. */
  psColors: PsColors | null
}

/** Versions shown in the About dialog. */
export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
}

/** A panel's sort column and direction. */
export interface PanelSort {
  key: 'name' | 'ext' | 'size' | 'time'
  desc: boolean
}

/** The panels' folders and sort orders when the app last ran (%APPDATA%\pwshCommander\session.json). */
export interface LastPaths {
  left: string
  right: string
  leftSort?: PanelSort
  rightSort?: PanelSort
  /** 'format': the panel showed the PowerShell format view. */
  leftView?: SavedView
  rightView?: SavedView
  /** The panels' folder history (Alt+Left / Alt+Right, the history menu). */
  leftHistory?: PanelHistory
  rightHistory?: PanelHistory
}

/** A panel's visited folders, oldest first; index is the current one (-1 when empty). */
export interface PanelHistory {
  paths: string[]
  index: number
}

/** The most entries session.json keeps per panel. */
const SAVED_HISTORY = 50

/** A history read from session.json, or undefined when it is missing or malformed. */
export function parseHistory(v: unknown): PanelHistory | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const { paths, index } = v as Record<string, unknown>
  if (!Array.isArray(paths)) return undefined
  const all = paths.filter((p): p is string => typeof p === 'string' && p !== '')
  if (all.length === 0) return undefined
  const drop = Math.max(0, all.length - SAVED_HISTORY)
  const kept = all.slice(drop)
  const i = typeof index === 'number' && Number.isInteger(index) ? index - drop : kept.length - 1
  return { paths: kept, index: Math.min(kept.length - 1, Math.max(0, i)) }
}

export type SavedView = 'normal' | 'format'

/** A view read from session.json, or undefined when it is missing or unknown. */
export function parseView(v: unknown): SavedView | undefined {
  return v === 'normal' || v === 'format' ? v : undefined
}

const SORT_KEYS: readonly string[] = ['name', 'ext', 'size', 'time']

/** A sort read from session.json, or undefined when it is missing or malformed. */
export function parseSort(v: unknown): PanelSort | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const { key, desc } = v as Record<string, unknown>
  return typeof key === 'string' && SORT_KEYS.includes(key) ? { key: key as PanelSort['key'], desc: desc === true } : undefined
}

/** session.json's content, whatever the file holds. */
export function parseLastPaths(v: unknown): LastPaths {
  const s = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
  const str = (x: unknown): string => (typeof x === 'string' ? x : '')
  return {
    left: str(s.left),
    right: str(s.right),
    leftSort: parseSort(s.leftSort),
    rightSort: parseSort(s.rightSort),
    leftView: parseView(s.leftView),
    rightView: parseView(s.rightView),
    leftHistory: parseHistory(s.leftHistory),
    rightHistory: parseHistory(s.rightHistory),
  }
}

export type { IconRequest } from './protocol'

/** The API the preload script exposes as `window.pc`. */
export interface PcApi {
  /** Starts the first pwsh session (once per window load; restarts all sessions on a reload). */
  start(cols: number, rows: number): Promise<{ home: string; configPath: string; id: number }>
  /**
   * Starts another pwsh session in cwd (home when cwd is not an existing folder); resolves with its id. With command
   * (New-PcSession), the session types it once it is ready.
   */
  newSession(cols: number, rows: number, cwd: string, command?: string): Promise<number>
  /** Ends a session (its pwsh is killed). */
  closeSession(id: number): Promise<void>
  /** The session bridge requests (request, setSelection, icons, shellMenu) go to. */
  activateSession(id: number): void
  ptyWrite(id: number, data: string): void
  ptyResize(id: number, cols: number, rows: number): void
  onPtyData(cb: (id: number, data: string) => void): () => void
  /** Sent to the active session. */
  request<K extends BridgeOp>(op: K, args: BridgeOps[K]['args']): Promise<BridgeOps[K]['reply']>
  /** Sent to the active session. */
  setSelection(active: PanelSnapshot, other: PanelSnapshot): void
  onEvent(cb: (id: number, e: BridgeEvent) => void): () => void
  getConfig(): Promise<Config>
  openConfig(): Promise<void>
  /** Persist a partial config to config.json (other keys in the file are kept). Returns the merged config. */
  saveConfig(patch: Partial<Config>): Promise<Config>
  /** The panels' folders from the last run (empty strings when unknown). */
  lastPaths(): Promise<LastPaths>
  /** Remember the panels' folders for the next start. */
  saveLastPaths(paths: LastPaths): void
  /** App and runtime versions for the About dialog. */
  about(): Promise<AppInfo>
  /** Open an http(s) link in the default browser. */
  openUrl(url: string): Promise<void>
  /** Open the third-party notices: the app's (THIRD_PARTY_NOTICES.txt) or Chromium's (LICENSES.chromium.html). */
  openNotices(which: 'app' | 'chromium'): Promise<void>
  /** Windows shell icons as data URLs, keyed like the requests ("" when there is none). */
  icons(requests: IconRequest[]): Promise<Record<string, string>>
  /** Open %APPDATA%\pwshCommander\keys.ps1 in the default editor. */
  openKeys(): Promise<void>
  /** Opens the user's plugins folder in Explorer, creating it first. */
  openPlugins(): Promise<void>
  /**
   * Show the Windows (Explorer) context menu for file-system paths at a point in the window (CSS px,
   * client coordinates). Resolves with the chosen verb (null if dismissed); "rename" is left to the app.
   * With verb ("properties"…) the menu is skipped and that verb is invoked.
   */
  shellMenu(
    paths: string[],
    x: number,
    y: number,
    extended?: boolean,
    verb?: string,
  ): Promise<{ verb: string | null; invoked: boolean }>
  /**
   * Starts a Windows (OLE) drag of file-system paths, to Explorer, other apps or back into this window.
   * Call it from a dragstart handler that prevented the default.
   */
  startDrag(paths: string[]): void
  /** Answers an overwrite question of session `id` (which may not be the active one). */
  overwriteAnswer(id: number, ask: string, answer: OverwriteAnswer): Promise<void>
  /** A plugin form's preview, OK or close, sent to session `id`, the one that showed it (which may not be the active one). */
  dialogRequest<K extends 'dialogPreview' | 'dialogOk' | 'dialogClose'>(id: number, op: K, args: BridgeOps[K]['args']): Promise<BridgeOps[K]['reply']>
  /** Windows' file (or folder) picker, starting at `start`; null when cancelled. */
  browsePath(folder: boolean, start: string): Promise<string | null>
  /** The file-system paths of Files dropped on the page, in order ("" for one that has none). */
  pathsForFiles(files: File[]): Promise<string[]>
  /**
   * Virtual files (dropped with no path, e.g. Outlook attachments) are saved in a temp folder of their own:
   * dropStart gives its id, dropWrite sends a file's bytes in chunks of at most DROP_CHUNK (the first chunk
   * of an index creates the file) and returns its path, dropEnd forgets the drop.
   */
  dropStart(): Promise<number>
  dropWrite(id: number, index: number, name: string, data: Uint8Array): Promise<string>
  dropEnd(id: number): void
  /** Automatic updates (src/main/updater.ts). */
  updateState(): Promise<UpdateState>
  checkUpdate(): Promise<UpdateState>
  /** Downloads the `available` version (the user agreed). */
  downloadUpdate(): Promise<void>
  /** Ends pwsh, quits, installs the downloaded update and starts the new version. */
  installUpdate(): Promise<void>
  onUpdate(cb: (state: UpdateState) => void): () => void
  /** Agent (src/main/agent): sends a message with the current state; resolves when the reply is complete. */
  agentSend(text: string, context: string): Promise<void>
  agentCancel(): void
  /** Starts a new conversation. */
  agentReset(): void
  /** The result of a tool call the agent asked for ({t:'tool'} event). */
  agentToolResult(callId: string, result: string): void
  onAgent(cb: (e: AgentEvent) => void): () => void
  agentModels(providerId: string): Promise<string[]>
  /** Lists the provider's models as a connection test. */
  agentTest(providerId: string): Promise<{ ok: boolean; models: string[]; error?: string }>
  /** Stores a provider's API key encrypted in main ('' deletes it); the renderer never reads it back. */
  agentSetSecret(providerId: string, key: string): Promise<void>
  /** Which providers have a stored key. */
  agentSecretStatus(): Promise<Record<string, boolean>>
  /** Opens the user's agent.md (created with a short template when missing). */
  openAgentInstructions(): Promise<void>
  /** The shipped instructions.md, for the viewer. */
  agentInstructionsPath(): Promise<string>
  /** What pwshCommander offers (its cmdlets, keys.ps1 commands, UI actions), for the agent's system prompt. */
  agentSetCaps(caps: Capabilities): void
  /** GitHub sign-in (device flow) for a GitHub Models provider: the code to enter on GitHub, copied to the clipboard. */
  agentGithubStart(providerId: string): Promise<{ userCode: string; verificationUri: string; expiresIn: number }>
  /** Resolves with the account's login once its token is stored as the provider's key. */
  agentGithubWait(providerId: string): Promise<string>
  agentGithubCancel(): void
  /** The login of each provider signed in with GitHub. */
  agentGithubLogins(): Promise<Record<string, string>>
  /** Saves a script into the agent's library (<name>.ps1 plus its scripts.md entry); resolves with its full path. */
  agentScriptSave(name: string, description: string, script: string): Promise<string>
  /** A library script: its full path, whether it exists and its text. */
  agentScriptInfo(name: string): Promise<{ path: string; exists: boolean; text: string | null }>
  /** Opens the script folder (created when missing) / scripts.md. */
  openAgentScripts(): Promise<void>
  openAgentScriptIndex(): Promise<void>
  /** Opens an F3 viewer's content in a window of its own. */
  openViewerWindow(content: ViewerContent): Promise<void>
  /** In a viewer window: what it shows. Main refuses every other call from such a window. */
  viewerContent(): Promise<ViewerContent>
  /** In a viewer window: its file read again (through the active session), as it is now. */
  viewerReload(): Promise<ViewerContent>
}
