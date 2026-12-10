import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type PcApi } from '../shared/ipc'

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: Electron.IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: PcApi = {
  start: (cols, rows) => ipcRenderer.invoke(IPC.start, cols, rows),
  ptyWrite: (data) => ipcRenderer.send(IPC.ptyWrite, data),
  ptyResize: (cols, rows) => ipcRenderer.send(IPC.ptyResize, cols, rows),
  onPtyData: (cb) => subscribe(IPC.ptyData, cb),
  request: (op, args) => ipcRenderer.invoke(IPC.request, op, args),
  setSelection: (active, other) => ipcRenderer.send(IPC.selection, active, other),
  onEvent: (cb) => subscribe(IPC.event, cb),
  getConfig: () => ipcRenderer.invoke(IPC.config),
  openConfig: () => ipcRenderer.invoke(IPC.openConfig),
  saveConfig: (patch) => ipcRenderer.invoke(IPC.saveConfig, patch),
  lastPaths: () => ipcRenderer.invoke(IPC.lastPaths),
  saveLastPaths: (paths) => ipcRenderer.send(IPC.saveLastPaths, paths),
  about: () => ipcRenderer.invoke(IPC.about),
  openUrl: (url) => ipcRenderer.invoke(IPC.openUrl, url),
  icons: (requests) => ipcRenderer.invoke(IPC.icons, requests),
  openKeys: () => ipcRenderer.invoke(IPC.openKeys),
  shellMenu: (paths, x, y, extended, verb) => ipcRenderer.invoke(IPC.shellMenu, paths, x, y, extended, verb),
  updateState: () => ipcRenderer.invoke(IPC.updateState),
  checkUpdate: () => ipcRenderer.invoke(IPC.updateCheck),
  installUpdate: () => ipcRenderer.invoke(IPC.updateInstall),
  onUpdate: (cb) => subscribe(IPC.updateChanged, cb),
}

contextBridge.exposeInMainWorld('pc', api)
