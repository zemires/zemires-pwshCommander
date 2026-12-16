import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC, type PcApi } from '../shared/ipc'
import type { BridgeEvent } from '../shared/protocol'

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: Electron.IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: PcApi = {
  start: (cols, rows) => ipcRenderer.invoke(IPC.start, cols, rows),
  newSession: (cols, rows, cwd, command) => ipcRenderer.invoke(IPC.sessionNew, cols, rows, cwd, command),
  closeSession: (id) => ipcRenderer.invoke(IPC.sessionClose, id),
  activateSession: (id) => ipcRenderer.send(IPC.sessionActivate, id),
  ptyWrite: (id, data) => ipcRenderer.send(IPC.ptyWrite, id, data),
  ptyResize: (id, cols, rows) => ipcRenderer.send(IPC.ptyResize, id, cols, rows),
  onPtyData: (cb) => subscribe<{ id: number; data: string }>(IPC.ptyData, (m) => cb(m.id, m.data)),
  request: (op, args) => ipcRenderer.invoke(IPC.request, op, args),
  setSelection: (active, other) => ipcRenderer.send(IPC.selection, active, other),
  onEvent: (cb) => subscribe<{ id: number; e: BridgeEvent }>(IPC.event, (m) => cb(m.id, m.e)),
  getConfig: () => ipcRenderer.invoke(IPC.config),
  openConfig: () => ipcRenderer.invoke(IPC.openConfig),
  saveConfig: (patch) => ipcRenderer.invoke(IPC.saveConfig, patch),
  lastPaths: () => ipcRenderer.invoke(IPC.lastPaths),
  saveLastPaths: (paths) => ipcRenderer.send(IPC.saveLastPaths, paths),
  about: () => ipcRenderer.invoke(IPC.about),
  openUrl: (url) => ipcRenderer.invoke(IPC.openUrl, url),
  openNotices: (which) => ipcRenderer.invoke(IPC.openNotices, which),
  icons: (requests) => ipcRenderer.invoke(IPC.icons, requests),
  openKeys: () => ipcRenderer.invoke(IPC.openKeys),
  openPlugins: () => ipcRenderer.invoke(IPC.openPlugins),
  shellMenu: (paths, x, y, extended, verb) => ipcRenderer.invoke(IPC.shellMenu, paths, x, y, extended, verb),
  startDrag: (paths) => ipcRenderer.send(IPC.startDrag, paths),
  overwriteAnswer: (id, ask, answer) => ipcRenderer.invoke(IPC.overwriteAnswer, id, ask, answer),
  dialogRequest: (id, op, args) => ipcRenderer.invoke(IPC.dialogRequest, id, op, args),
  browsePath: (folder, start) => ipcRenderer.invoke(IPC.browsePath, folder, start),
  pathsForFiles: async (files) => files.map((f) => webUtils.getPathForFile(f)),
  dropStart: () => ipcRenderer.invoke(IPC.dropStart),
  dropWrite: (id, index, name, data) => ipcRenderer.invoke(IPC.dropWrite, id, index, name, data),
  dropEnd: (id) => ipcRenderer.send(IPC.dropEnd, id),
  updateState: () => ipcRenderer.invoke(IPC.updateState),
  checkUpdate: () => ipcRenderer.invoke(IPC.updateCheck),
  downloadUpdate: () => ipcRenderer.invoke(IPC.updateDownload),
  installUpdate: () => ipcRenderer.invoke(IPC.updateInstall),
  onUpdate: (cb) => subscribe(IPC.updateChanged, cb),
  agentSend: (text, context) => ipcRenderer.invoke(IPC.agentSend, text, context),
  agentCancel: () => ipcRenderer.send(IPC.agentCancel),
  agentReset: () => ipcRenderer.send(IPC.agentReset),
  agentToolResult: (callId, result) => ipcRenderer.send(IPC.agentToolResult, callId, result),
  onAgent: (cb) => subscribe(IPC.agentEvent, cb),
  agentModels: (providerId) => ipcRenderer.invoke(IPC.agentModels, providerId),
  agentTest: (providerId) => ipcRenderer.invoke(IPC.agentTest, providerId),
  agentSetSecret: (providerId, key) => ipcRenderer.invoke(IPC.agentSetSecret, providerId, key),
  agentSecretStatus: () => ipcRenderer.invoke(IPC.agentSecretStatus),
  openAgentInstructions: () => ipcRenderer.invoke(IPC.openAgentInstructions),
  agentInstructionsPath: () => ipcRenderer.invoke(IPC.agentInstructionsPath),
  agentSetCaps: (caps) => ipcRenderer.send(IPC.agentSetCaps, caps),
  agentGithubStart: (providerId) => ipcRenderer.invoke(IPC.agentGithubStart, providerId),
  agentGithubWait: (providerId) => ipcRenderer.invoke(IPC.agentGithubWait, providerId),
  agentGithubCancel: () => ipcRenderer.send(IPC.agentGithubCancel),
  agentGithubLogins: () => ipcRenderer.invoke(IPC.agentGithubLogins),
  agentScriptSave: (name, description, script) => ipcRenderer.invoke(IPC.agentScriptSave, name, description, script),
  agentScriptInfo: (name) => ipcRenderer.invoke(IPC.agentScriptInfo, name),
  openAgentScripts: () => ipcRenderer.invoke(IPC.openAgentScripts),
  openAgentScriptIndex: () => ipcRenderer.invoke(IPC.openAgentScriptIndex),
  openViewerWindow: (content) => ipcRenderer.invoke(IPC.viewerOpen, content),
  viewerContent: () => ipcRenderer.invoke(IPC.viewerContent),
  viewerReload: () => ipcRenderer.invoke(IPC.viewerReload),
}

contextBridge.exposeInMainWorld('pc', api)
