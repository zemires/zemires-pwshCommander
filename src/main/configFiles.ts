// The user's files in %APPDATA%\pwshCommander: config.json, keys.ps1 (overlay) and session.json.
// No Electron imports (the folder is passed in), so it is unit-tested in configFiles.test.ts.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseLastPaths, type LastPaths } from '../shared/ipc'
import { DEFAULT_CONFIG, mergeConfig, type Config } from '../shared/config'
import { buildUserKeys, isOldFullCopy } from '../shared/keysfile'

/**
 * Writes `<file>.tmp`, then renames it over the file, so a crash or a full disk never leaves a half-written
 * file. If the rename is refused (an editor or a virus scanner holding the file), it writes in place.
 */
export function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, text)
  try {
    renameSync(tmp, path)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw e
    rmSync(tmp, { force: true })
    writeFileSync(path, text)
  }
}

function readJson(path: string): Record<string, unknown> {
  try {
    if (!existsSync(path)) return {}
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export class ConfigFiles {
  readonly configPath: string
  readonly keysPath: string
  readonly sessionPath: string
  /** The user's plugins folder (created only when opened from the app). */
  readonly pluginsDir: string
  /** Where an old full copy of the default keys.ps1 was moved; told once, in the next session's terminal. */
  private keysMigrated: string | null = null

  constructor(readonly dir: string) {
    this.configPath = join(dir, 'config.json')
    this.keysPath = join(dir, 'keys.ps1')
    this.sessionPath = join(dir, 'session.json')
    this.pluginsDir = join(dir, 'plugins')
  }

  /** The keys.ps1 migration to report (once): the backup's path, or undefined. */
  takeKeysMigrated(): string | undefined {
    const m = this.keysMigrated
    this.keysMigrated = null
    return m ?? undefined
  }

  /**
   * The user's keys.ps1 (an overlay on the app's default), created from the template plus legacy
   * config.json keys/commands if missing. A full copy of the default, as earlier versions created, is moved
   * aside and replaced by the template, or it would hide every new default.
   */
  ensureKeysFile(): string {
    const keysPath = this.keysPath
    try {
      if (existsSync(keysPath)) {
        if (!isOldFullCopy(readFileSync(keysPath, 'utf8'))) return keysPath
        let bak = `${keysPath}.bak`
        for (let n = 2; existsSync(bak); n++) bak = `${keysPath}.bak-${n}`
        renameSync(keysPath, bak)
        writeFileAtomic(keysPath, buildUserKeys({}))
        this.keysMigrated = bak
        return keysPath
      }
      writeFileAtomic(keysPath, buildUserKeys(readJson(this.configPath)))
    } catch (e) {
      console.error('Could not create keys.ps1:', e)
    }
    return keysPath
  }

  loadConfig(): Config {
    try {
      if (existsSync(this.configPath)) return mergeConfig(JSON.parse(readFileSync(this.configPath, 'utf8')))
    } catch (e) {
      console.error('config.json is invalid, using defaults:', e)
    }
    return mergeConfig(null)
  }

  /** Patches config.json, keeping whatever else the user has in the file. Returns the merged config. */
  saveConfig(patch: Partial<Config>): Config {
    const next: Record<string, unknown> = { ...readJson(this.configPath), ...patch }
    delete next.fontSize // superseded by terminalFontSize
    writeFileAtomic(this.configPath, JSON.stringify(next, null, 2))
    return mergeConfig(next)
  }

  /** config.json, created with the defaults if missing (to open it in an editor). */
  ensureConfigFile(): string {
    if (!existsSync(this.configPath)) writeFileAtomic(this.configPath, JSON.stringify(DEFAULT_CONFIG, null, 2))
    return this.configPath
  }

  /** The panels' folders, sorts and views from the last run. */
  lastPaths(): LastPaths {
    try {
      return parseLastPaths(JSON.parse(readFileSync(this.sessionPath, 'utf8')))
    } catch {
      return { left: '', right: '' }
    }
  }

  saveLastPaths(paths: unknown): void {
    try {
      writeFileAtomic(this.sessionPath, JSON.stringify(parseLastPaths(paths), null, 2))
    } catch (e) {
      console.error('Could not save session.json:', e)
    }
  }
}
