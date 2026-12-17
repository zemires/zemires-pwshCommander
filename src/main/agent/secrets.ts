// API keys and tokens of the agent's providers: %APPDATA%\pwshCommander\secrets.json, each value encrypted
// with the cipher main passes in (Electron safeStorage = DPAPI, bound to the Windows user). No Electron
// imports, so it is unit-tested. Values never leave main: the renderer only learns whether one is stored.

import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from '../configFiles'

export interface Cipher {
  available(): boolean
  encrypt(text: string): Buffer
  decrypt(data: Buffer): string
}

/** What the retired GitHub sign-in stored next to a provider's token (its login). */
const GITHUB_LOGIN = '#github-login'

export class SecretStore {
  constructor(
    private readonly path: string,
    private readonly cipher: Cipher,
  ) {}

  private read(): Record<string, string> {
    try {
      if (!existsSync(this.path)) return {}
      const v: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return {}
      return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'))
    } catch {
      return {}
    }
  }

  get(id: string): string | undefined {
    const enc = this.read()[id]
    if (enc === undefined || !this.cipher.available()) return undefined
    try {
      return this.cipher.decrypt(Buffer.from(enc, 'base64'))
    } catch {
      return undefined
    }
  }

  /** Stores the value encrypted; '' deletes it. */
  set(id: string, value: string): void {
    const all = this.read()
    if (value === '') {
      if (!(id in all)) return
      delete all[id]
    } else {
      if (!this.cipher.available()) throw new Error('Secure storage is not available on this system')
      all[id] = this.cipher.encrypt(value).toString('base64')
    }
    writeFileAtomic(this.path, JSON.stringify(all, null, 2))
  }

  has(id: string): boolean {
    return this.get(id) !== undefined
  }

  /** The ids of every stored value. */
  ids(): string[] {
    return Object.keys(this.read())
  }

  /**
   * Removes the tokens of the GitHub sign-in that GitHub Models used (retired by GitHub, removed from the app):
   * a provider signed in that way has its login stored as `<id>#github-login` next to the token. Returns the
   * provider ids it removed.
   */
  dropGithubSignIns(): string[] {
    const ids = this.ids()
    const signedIn = ids.filter((k) => k.endsWith(GITHUB_LOGIN)).map((k) => k.slice(0, -GITHUB_LOGIN.length))
    for (const id of signedIn) {
      if (ids.includes(id)) this.set(id, '')
      this.set(id + GITHUB_LOGIN, '')
    }
    return signedIn
  }

  status(ids: string[]): Record<string, boolean> {
    return Object.fromEntries(ids.map((id) => [id, this.has(id)]))
  }
}
