import type { BridgeEvent, BridgeOp, BridgeOps, PanelSnapshot } from './protocol'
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
} as const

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
}
