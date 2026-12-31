// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { BridgeEvent, BridgeOp, BridgeOps, FileHead, IconRequest, OverwriteAnswer, PanelSnapshot, PsColors } from './protocol'
import type { AppTheme, Config, SyntaxTheme } from './config'
import type { MediaKind } from './media'
import type { ViewMode } from './viewer'
import type { UpdateState } from './update'
import type { AgentEvent, AskMore, Capabilities, CopilotCode, CopilotRuntime, CopilotStatus, ExplainEvent, ExplainRequest, ExplainResult } from './agent'
import type { DeviceJoin, LicenceInfo } from './licence'
import type { NativeDrag } from './drop'

/**
 * What an F3 viewer moved into a window of its own shows: the file (text or media) and the colours its
 * code is highlighted in. The window asks main for it once it has loaded, and again for a refresh.
 */
export interface ViewerContent {
  /** The file's path (a zip entry's virtual path, another provider's path). */
  title: string
  /** The path's provider (FileSystem, Archive…), for reading it again; '' when unknown (no refresh). */
  provider: string
  /** The path is in a content store (Az:…), whose media the bridge downloads first; for reading it again. */
  content?: boolean
  head: FileHead | null
  /** Images, video and audio, from a pcmedia: URL. */
  media: { kind: MediaKind; url: string; size: number; fullAvailable?: boolean } | null
  /** The find box's text. */
  find: string
  /** A file that is not media shown as text or as its bytes (#164); none: hex for binary files, else text. */
  mode?: ViewMode
  /** The line text opens at. */
  line?: number
  /** Where a Markdown document opens (the anchor of the link that opened it). */
  anchor?: string
  /** The app window's theme when the viewer window opened. */
  theme?: AppTheme
  syntax: SyntaxTheme
  /** The session's PSReadLine colours, for the 'powershell' syntax theme. */
  psColors: PsColors | null
  /** F3/Alt+F3 on a folder (#163): its files as a gallery; `title` is the folder then. */
  gallery?: GalleryContent | null
  /** A detached explanation (#174): what "Ask more in agent chat" hands to the conversation. */
  askMore?: AskMore | null
}

/** A folder's gallery in the viewer: its files (no subfolders) and the thumbnail size. */
export interface GalleryContent {
  path: string
  provider: string
  items: GalleryItem[]
  size: number
}

/** A file of a gallery: name, size and time (ms), as the listing's entry. */
export interface GalleryItem {
  n: string
  s: number
  m: number
}

/** Versions shown in the About dialog. */
export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
  /** The Tauri build's Tauri version; there electron and node are empty and chrome is WebView2's version. */
  tauri?: string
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
  /** 'format': the panel showed the PowerShell format view; 'gallery': thumbnails. */
  leftView?: SavedView
  rightView?: SavedView
  /** Each panel's gallery thumbnail size in px. */
  leftThumbSize?: number
  rightThumbSize?: number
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

export type SavedView = 'normal' | 'format' | 'gallery'

/** What the app's title bar asks of the window (PcApi.windowControl). */
export type WindowAction = 'minimize' | 'maximize' | 'close' | 'drag' | 'menu' | 'state'

/** A view read from session.json, or undefined when it is missing or unknown. */
export function parseView(v: unknown): SavedView | undefined {
  return v === 'normal' || v === 'format' || v === 'gallery' ? v : undefined
}

/** Gallery thumbnail sizes in px (the slider's range); session.json values are clamped to it. */
export const THUMB_MIN = 48
export const THUMB_MAX = 512
export const THUMB_DEFAULT = 96

/** A thumbnail size read from session.json, clamped; undefined when it is missing or not a number. */
export function parseThumbSize(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(THUMB_MAX, Math.max(THUMB_MIN, v))) : undefined
}

const SORT_KEYS: readonly string[] = ['name', 'ext', 'size', 'time']

/** A sort read from session.json, or undefined when it is missing or malformed. */
export function parseSort(v: unknown): PanelSort | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const { key, desc } = v as Record<string, unknown>
  return typeof key === 'string' && SORT_KEYS.includes(key) ? { key: key as PanelSort['key'], desc: desc === true } : undefined
}

/** session.json holds no folders yet: the app starts for the first time (it is written once the start folders are open). */
export const isFirstStart = (last: LastPaths): boolean => !last.left && !last.right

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
    leftThumbSize: parseThumbSize(s.leftThumbSize),
    rightThumbSize: parseThumbSize(s.rightThumbSize),
    leftHistory: parseHistory(s.leftHistory),
    rightHistory: parseHistory(s.rightHistory),
  }
}

export type { IconRequest } from './protocol'

/** What Go to file would index for a folder (src-tauri/src/search/place.rs). */
export interface SearchPlace {
  /** The git work tree's root, else the folder itself. */
  root: string
  /** cloud: file names only, nothing is downloaded; network, drive: may take long; git; folder: any other. */
  kind: 'cloud' | 'network' | 'drive' | 'git' | 'folder'
  /** The root is a git work tree. */
  git: boolean
}

/**
 * A file found: path below the root (with /), size, last write (Unix seconds), matched parts (UTF-8 byte ranges). For
 * a match in its text also the line (from 1), where that line starts (bytes) and the line itself, which `h` is in then.
 * `g`: its state in git, when it is not as committed. `w`: why it is suggested without anything typed.
 */
export interface SearchItem {
  p: string
  s: number
  m: number
  h: [number, number][]
  l?: number
  o?: number
  t?: string
  g?: GitState
  w?: 'opened' | 'changed'
}

export type GitState = 'conflict' | 'untracked' | 'added' | 'renamed' | 'modified'

export interface SearchReply {
  /** The best matches first, at most the limit. */
  items: SearchItem[]
  total: number
  files: number
  /** The index is still being built or renewed: ask again. */
  busy: boolean
  /** This search opened the index (absent otherwise). */
  started?: boolean
  /** Text search: the time budget ran out before every file was searched; there may be more matches than these. */
  cut?: boolean
  more?: boolean
  ms: number
}

/** What the page may log. No text of the user's: no messages, paths, names or commands. */
export interface LogEvents {
  /** An uncaught error: its type and the places in our own scripts ("index-abc.js:12:345"). */
  pageError: { kind: 'error' | 'rejection'; name: string; frames: string[] }
  /** A UI action (ACTION_TITLES), at level debug. */
  action: { id: string }
  agentTurn: { ms: number; steps: number; input: number; output: number; ok: boolean }
}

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
  /** Sent to the active session, or to the one named. */
  request<K extends BridgeOp>(op: K, args: BridgeOps[K]['args'], session?: number): Promise<BridgeOps[K]['reply']>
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
  /** The registered licence key (#56), checked by the app; null when there is none or it is not genuine. */
  licenceStatus(): Promise<LicenceInfo | null>
  /** Checks a pasted licence key and keeps it; rejects with the reason when it is not genuine. */
  licenceRegister(text: string): Promise<LicenceInfo>
  licenceRemove(): Promise<void>
  /** The device's Entra ID or Active Directory join (#58), read locally; null on a personal device. */
  deviceJoin(): Promise<DeviceJoin | null>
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
  /** Opens the app's log folder (%LOCALAPPDATA%\pwshCommander\logs) in Explorer, creating it first. */
  openLogs(): Promise<void>
  /** Adds an event to the app's log; Rust rebuilds it from the fields it knows (applog.rs `page_record`). */
  logEvent<K extends keyof LogEvents>(event: K, fields: LogEvents[K]): void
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
  /**
   * The app's own title bar (the window has no native one): minimize, maximize (or restore), close, drag (from a
   * mouse down on its free area), Windows' window menu at the mouse (a right click) or only ask. Resolves to whether the window is maximized afterwards.
   */
  windowControl(action: WindowAction): Promise<boolean>
  /** Go to file: what would be indexed for this folder. Rejects when it is no folder on disk. */
  searchPlace(path: string): Promise<SearchPlace>
  /**
   * Fuzzy file search below `root`, from the index in the app's helper process; the first query starts it (another
   * root ends the one before). `rescan` reads the folder again, answering from the present index meanwhile.
   * With `budget` (ms, at most 2000) it finds `text` in the files, as it is typed; with `definitions` as well only
   * where a line defines a function, class, type… with that in its name.
   */
  searchQuery(root: string, text: string, limit: number, rescan: boolean, budget: number | null, definitions: boolean): Promise<SearchReply>
  /** Notes that a file was opened: Go to file shows it first and ranks it higher. */
  searchOpened(path: string): Promise<void>
  /** Answers an overwrite question of session `id` (which may not be the active one). */
  overwriteAnswer(id: number, ask: string, answer: OverwriteAnswer): Promise<void>
  /** A plugin form's preview, OK or close, sent to session `id`, the one that showed it (which may not be the active one). */
  dialogRequest<K extends 'dialogPreview' | 'dialogOk' | 'dialogClose'>(id: number, op: K, args: BridgeOps[K]['args']): Promise<BridgeOps[K]['reply']>
  /** Windows' file (or folder) picker, starting at `start`; `programs` shows only programs at first. Null when cancelled. */
  browsePath(folder: boolean, start: string, programs?: boolean): Promise<string | null>
  /**
   * Drags over the window (the app's own drop target, src/shared/drop.ts): each enter/over is answered with
   * `answerDrag` (DROPEFFECT bits, 0 refuses), which the next step of the drag returns to the source.
   */
  onDrag(cb: (e: NativeDrag) => void): void
  answerDrag(effect: number): void
  /**
   * Virtual files of a drop (VirtualDrop): dropShare hands them to the active session, where they are
   * `Drop:\<id>\<name>`, and gives the names there; dropFinish ends the drop (`none`: cancelled or failed), telling
   * a source that waits for it how it went.
   */
  dropShare(id: number): Promise<{ names: string[] }>
  dropFinish(id: number, effect: 'copy' | 'move' | 'none'): void
  /** Automatic updates (src-tauri/src/updater.rs). */
  updateState(): Promise<UpdateState>
  checkUpdate(): Promise<UpdateState>
  /** Downloads the `available` version (the user agreed). */
  downloadUpdate(): Promise<void>
  /** Ends pwsh, quits, installs the downloaded update and starts the new version. */
  installUpdate(): Promise<void>
  onUpdate(cb: (state: UpdateState) => void): () => void
  /** Agent (src/renderer/src/agent, platform/agent.ts): sends a message with the current state; resolves when the reply is complete. */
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
  /** Saves a script into the agent's library (<name>.ps1 plus its scripts.md entry); resolves with its full path. */
  agentScriptSave(name: string, description: string, script: string): Promise<string>
  /** A library script: its full path, whether it exists and its text. */
  agentScriptInfo(name: string): Promise<{ path: string; exists: boolean; text: string | null }>
  /**
   * Explain viewer (#174): one explanation from the provider in use, apart from the chat (parts and a combining call,
   * read tools run by the page); `emit` gets the deltas and steps. Rejects when no provider is usable, on errors and
   * when `signal` aborts.
   */
  agentExplain(req: ExplainRequest, emit: (e: ExplainEvent) => void, signal: AbortSignal): Promise<ExplainResult>
  /** The explain viewer's cache (src-tauri/src/agent/explain_cache.rs), by a SHA-256 key in hex. */
  /** Adds an explanation to the agent's conversation without a model call ("Ask more in agent chat", #174). */
  agentAdopt(user: string, assistant: string): Promise<void>
  explainCacheGet(key: string): Promise<unknown>
  explainCachePut(key: string, value: unknown): Promise<void>
  explainCacheClear(): Promise<void>
  /** Opens the script folder (created when missing) / scripts.md. */
  openAgentScripts(): Promise<void>
  openAgentScriptIndex(): Promise<void>
  /** GitHub Copilot (src-tauri/src/agent/copilot): its runtime and the GitHub sign-in. */
  copilotStatus(): Promise<CopilotStatus>
  /** Downloads and installs the pinned runtime; `progress` gets each step. */
  copilotRuntimeInstall(progress: (s: CopilotRuntime) => void): Promise<CopilotRuntime>
  copilotRuntimeCancel(): Promise<void>
  copilotRuntimeRemove(): Promise<void>
  /** GitHub's device flow: `code` gets the code to enter; resolves with the login once signed in. */
  copilotSignIn(code: (c: CopilotCode) => void): Promise<string>
  copilotSignInCancel(): Promise<void>
  copilotSignOut(): Promise<void>
  /** Opens an F3 viewer's content in a window of its own. */
  openViewerWindow(content: ViewerContent): Promise<void>
  /** In a viewer window: what it shows. Main refuses every other call from such a window. */
  viewerContent(): Promise<ViewerContent>
  /** In a viewer window: its file read again (through the active session), as it is now. */
  viewerReload(): Promise<ViewerContent>
  /** In a viewer window on a Markdown file: opens another one it links to, at `anchor`, in a window of its own. */
  viewerOpenLink(path: string, anchor: string): Promise<void>
  /** In a detached explanation's window: hands its explanation to the app window's agent chat (#174 §6). */
  viewerAskMore(): Promise<void>
  /** In the app window: explanations a viewer window hands to the agent chat. */
  onViewerAskMore(cb: (a: AskMore) => void): () => void
  /**
   * In a viewer window: read, media or readRange (the hex mode, #164) of its own file, or, in a gallery window
   * (#163), read, media or thumbs of its own folder's files, through the active session; the app refuses any other path
   * (but `media` of a document's images, on its drive or share).
   */
  viewerRequest<K extends 'read' | 'readRange' | 'findBytes' | 'media' | 'thumbs' | 'imageInfo'>(op: K, args: BridgeOps[K]['args']): Promise<BridgeOps[K]['reply']>
}
