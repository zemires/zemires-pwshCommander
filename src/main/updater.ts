import { app, BrowserWindow } from 'electron'
import electronUpdater, { type UpdateInfo } from 'electron-updater'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveFeedUrl, type UpdateState } from '../shared/update'
import { IPC } from '../shared/ipc'

// electron-updater is CommonJS: its named exports are getters on the default export.
const { autoUpdater } = electronUpdater

/** The first check runs soon after start-up, then every few hours while the app stays open. */
const firstCheckDelay = 5_000
const checkInterval = 4 * 60 * 60 * 1000

/**
 * Automatic updates with electron-updater from a static web source (generic provider: `latest.yml`, the
 * installer and its blockmap, SHA-512 checked), published by the release workflow. A new version is only
 * announced (`available`); the renderer asks the user, and only on their yes does `download` fetch it, after
 * which the app restarts into it (quitting installs a downloaded update too). Only the app version reaches
 * the update server.
 */
export class Updater {
  private state: UpdateState = { status: 'disabled' }
  private feedUrl: string | undefined
  private timer: NodeJS.Timeout | undefined

  /** @param beforeInstall ends what still uses the app's files (pwsh loads the bridge dll from resources). */
  constructor(private readonly beforeInstall: () => Promise<void>) {}

  get current(): UpdateState {
    return this.state
  }

  /**
   * Starts checking when the app is packaged with an update URL, or PWSHCMD_UPDATE_URL is set (packaged:
   * only a loopback one, see resolveFeedUrl).
   */
  start(): void {
    const yml = join(process.resourcesPath, 'app-update.yml')
    const shipped = app.isPackaged && existsSync(yml) ? readFileSync(yml, 'utf8') : undefined
    this.feedUrl = app.isPackaged || process.env.PWSHCMD_UPDATE_URL ? resolveFeedUrl(process.env, shipped, app.isPackaged) : undefined
    if (!this.feedUrl) return

    // The NSIS updater reads app-update.yml again while downloading; give a build without one its own.
    if (!shipped) {
      const config = join(app.getPath('userData'), 'app-update.yml')
      writeFileSync(config, `provider: generic\nurl: ${this.feedUrl}\nupdaterCacheDirName: pwshcommander-updater\n`)
      autoUpdater.updateConfigPath = config
    }
    autoUpdater.setFeedURL({ provider: 'generic', url: this.feedUrl })
    // The user decides (Download and install / Skip this version / Later); nothing downloads before that.
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.logger = null
    if (!app.isPackaged) autoUpdater.forceDevUpdateConfig = true

    autoUpdater.on('checking-for-update', () => {
      if (!this.downloadingOrReady) this.set({ status: 'checking' })
    })
    autoUpdater.on('update-not-available', () => {
      if (!this.downloadingOrReady) this.set({ status: 'none' })
    })
    autoUpdater.on('update-available', (info: UpdateInfo) => {
      if (!this.downloadingOrReady) this.set({ status: 'available', version: info.version })
    })
    autoUpdater.on('download-progress', (p) => {
      if (this.state.status === 'downloading') this.set({ ...this.state, percent: Math.round(p.percent) })
    })
    autoUpdater.on('update-downloaded', (info: UpdateInfo) => this.set({ status: 'ready', version: info.version }))
    // Offline, server down, bad checksum: keep a downloaded update, otherwise try again at the next interval.
    autoUpdater.on('error', (e: Error) => {
      if (this.state.status !== 'ready') this.set({ status: 'error', message: e.message.split('\n')[0] })
    })

    this.set({ status: 'idle' })
    setTimeout(() => void this.check(), firstCheckDelay).unref()
    this.timer = setInterval(() => void this.check(), checkInterval)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
  }

  async check(): Promise<UpdateState> {
    if (this.feedUrl && this.state.status !== 'checking' && !this.downloadingOrReady) {
      try {
        await autoUpdater.checkForUpdates()
      } catch {
        // Reported through the 'error' event.
      }
    }
    return this.state
  }

  /** The user agreed: download the announced version (progress through `downloading`, then `ready`). */
  async download(): Promise<void> {
    if (this.state.status !== 'available') return
    this.set({ status: 'downloading', version: this.state.version, percent: 0 })
    try {
      await autoUpdater.downloadUpdate()
    } catch {
      // Reported through the 'error' event.
    }
  }

  private get downloadingOrReady(): boolean {
    return this.state.status === 'downloading' || this.state.status === 'ready'
  }

  /** Ready: end pwsh, quit, install silently and start the new version. */
  async install(): Promise<void> {
    if (this.state.status !== 'ready') return
    await this.beforeInstall()
    autoUpdater.quitAndInstall(true, true)
  }

  private set(state: UpdateState): void {
    this.state = state
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(IPC.updateChanged, state)
  }
}
