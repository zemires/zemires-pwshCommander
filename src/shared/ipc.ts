import type { BridgeEvent, BridgeOp, BridgeOps, IconRequest, PanelSnapshot } from './protocol'
import type { Config } from './config'

export const IPC = {
  start: 'session:start',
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
  shellMenu: 'shell:menu',
  lastPaths: 'state:lastPaths',
  saveLastPaths: 'state:saveLastPaths',
  about: 'app:about',
  openUrl: 'app:openUrl',
} as const

/** Versions shown in the About dialog. */
export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
}

/** The panels' folders when the app last ran (%APPDATA%\pwshCommander\session.json). */
export interface LastPaths {
  left: string
  right: string
}

export type { IconRequest } from './protocol'

/** The API the preload script exposes as `window.pc`. */
export interface PcApi {
  start(cols: number, rows: number): Promise<{ home: string; configPath: string }>
  ptyWrite(data: string): void
  ptyResize(cols: number, rows: number): void
  onPtyData(cb: (data: string) => void): () => void
  request<K extends BridgeOp>(op: K, args: BridgeOps[K]['args']): Promise<BridgeOps[K]['reply']>
  setSelection(active: PanelSnapshot, other: PanelSnapshot): void
  onEvent(cb: (e: BridgeEvent) => void): () => void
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
  /** Windows shell icons as data URLs, keyed like the requests ("" when there is none). */
  icons(requests: IconRequest[]): Promise<Record<string, string>>
  /** Open %APPDATA%\pwshCommander\keys.ps1 in the default editor. */
  openKeys(): Promise<void>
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
}
