import { app, BrowserWindow, ipcMain, Menu, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PwshSession } from './session'
import { IPC, type IconRequest } from '../shared/ipc'
import { DEFAULT_CONFIG, mergeConfig, type Config } from '../shared/config'
import type { BridgeOp, PanelSnapshot } from '../shared/protocol'

const configDir = join(app.getPath('appData'), 'pwshCommander')
const configPath = join(configDir, 'config.json')

function loadConfig(): Config {
  try {
    if (existsSync(configPath)) return mergeConfig(JSON.parse(readFileSync(configPath, 'utf8')))
  } catch (e) {
    console.error('config.json is invalid, using defaults:', e)
  }
  return mergeConfig(null)
}

function bridgeDir(): string {
  // Packaged: resources/bridge next to app.asar. Dev: <repo>/resources/bridge (built by `pnpm bridge`).
  const packaged = join(process.resourcesPath, 'bridge')
  return app.isPackaged ? packaged : join(app.getAppPath(), 'resources', 'bridge')
}

let win: BrowserWindow | null = null
let session: PwshSession | null = null

function createWindow(): void {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 500,
    show: false,
    backgroundColor: '#141210',
    title: 'pwshCommander',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  })
  win.once('ready-to-show', () => win?.show())
  win.on('closed', () => {
    session?.dispose()
    session = null
    win = null
  })

  // Dev tools stay reachable without an app menu.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.control && input.shift && input.key.toLowerCase() === 'i') {
      win?.webContents.toggleDevTools()
      e.preventDefault()
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

function startSession(cols: number, rows: number): void {
  session?.dispose()
  const s = new PwshSession({ bridgeDir: bridgeDir(), cwd: homedir(), cols, rows })
  session = s

  // Coalesce terminal output: one IPC message per event-loop turn instead of per read.
  let pending = ''
  let scheduled = false
  s.on('data', (d: string) => {
    pending += d
    if (scheduled) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      const out = pending
      pending = ''
      win?.webContents.send(IPC.ptyData, out)
    })
  })
  s.on('event', (e) => win?.webContents.send(IPC.event, e))
  s.start().catch((e: Error) => {
    win?.webContents.send(IPC.ptyData, `\r\n\x1b[31mFailed to start pwsh: ${e.message}\x1b[0m\r\n`)
  })
}

ipcMain.handle(IPC.start, (_e, cols: number, rows: number) => {
  startSession(cols, rows)
  return { home: homedir(), configPath }
})
ipcMain.on(IPC.ptyWrite, (_e, data: string) => session?.write(data))
ipcMain.on(IPC.ptyResize, (_e, cols: number, rows: number) => session?.resize(cols, rows))
ipcMain.on(IPC.selection, (_e, active: PanelSnapshot, other: PanelSnapshot) => session?.setSelection(active, other))
ipcMain.handle(IPC.request, async (_e, op: BridgeOp, args: Record<string, unknown>) => {
  if (!session) throw new Error('No session')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return session.request(op, args as any)
})
ipcMain.handle(IPC.config, () => loadConfig())
ipcMain.handle(IPC.saveConfig, (_e, patch: Partial<Config>) => {
  // Keep whatever else the user has in the file (comments are not supported by JSON anyway).
  let raw: Record<string, unknown> = {}
  try {
    if (existsSync(configPath)) raw = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    raw = {}
  }
  const next: Record<string, unknown> = { ...raw, ...patch }
  delete next.fontSize // superseded by terminalFontSize
  mkdirSync(configDir, { recursive: true })
  writeFileSync(configPath, JSON.stringify(next, null, 2))
  return mergeConfig(next)
})

// Shell icons come from the bridge (SHGetFileInfo inside pwsh): Electron's app.getFileIcon
// returns a generic file icon for folders on Windows.
ipcMain.handle(IPC.icons, async (_e, items: IconRequest[]) => {
  if (!session) return {}
  return session.request('icons', { items })
})

ipcMain.handle(IPC.openConfig, async () => {
  if (!existsSync(configPath)) {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2))
  }
  await shell.openPath(configPath)
})

app.whenReady().then(() => {
  Menu.setApplicationMenu(null) // keys like F5, Ctrl+R, Alt belong to the panels, not to a menu
  createWindow()
})

app.on('window-all-closed', () => app.quit())
