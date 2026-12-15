// GitHub sign-in for GitHub Models: the OAuth device flow. The user enters a code on github.com while main
// polls for the token, which is stored as the provider's key (SecretStore, DPAPI) with the account's login.
// The renderer never sees the token. The GitHub App behind it is zemires': Device Flow on, account permission
// "Models: read", user token expiration off. Its client ID is public, and the device flow needs no secret.

import { isLoopback } from '../../shared/update'
import type { Fetch } from './providers/types'
import type { SecretStore } from './secrets'

/** Client ID of the GitHub App used for sign-in ('' = this build has none: tokens are stored by hand). */
export const GITHUB_CLIENT_ID = 'Iv23lic0Zi4r4x0v7508'

export interface GithubEndpoints {
  /** github.com: the device code and token requests, and the page where the user enters the code. */
  web: string
  /** api.github.com: the signed-in user. */
  api: string
}

type Env = Record<string, string | undefined>

/** github.com, or for tests `PWSHCMD_GITHUB_URL` when it points at loopback (anything else is ignored). */
export function githubEndpoints(env: Env): GithubEndpoints {
  const raw = env.PWSHCMD_GITHUB_URL?.trim()
  if (raw) {
    try {
      const u = new URL(raw)
      if ((u.protocol === 'http:' || u.protocol === 'https:') && isLoopback(u)) return { web: u.origin, api: u.origin }
    } catch {
      // not a URL: the default
    }
  }
  return { web: 'https://github.com', api: 'https://api.github.com' }
}

export const githubClientId = (env: Env): string => env.PWSHCMD_GITHUB_CLIENT_ID?.trim() || GITHUB_CLIENT_ID

/** Where the login of the account a provider's token belongs to is kept, next to the token. */
export const loginKey = (providerId: string): string => `${providerId}#github-login`

export interface DeviceCode {
  deviceCode: string
  userCode: string
  verificationUri: string
  /** Seconds until the code expires. */
  expiresIn: number
  /** Seconds to wait between polls. */
  interval: number
}

const REQUEST_TIMEOUT = 20_000

const cancelled = (): Error => new Error('Sign-in cancelled')

async function post(fetchImpl: Fetch, url: string, params: Record<string, string>, signal: AbortSignal): Promise<Record<string, unknown>> {
  let res: Response
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
      redirect: 'error',
    })
  } catch (e) {
    if (signal.aborted) throw cancelled()
    throw new Error(`Could not reach GitHub: ${(e as Error).message}`)
  }
  const text = await res.text()
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    v = undefined
  }
  if (!res.ok || typeof v !== 'object' || v === null) throw new Error(`GitHub answered ${res.status}: ${text.slice(0, 200)}`)
  return v as Record<string, unknown>
}

const errorText = (r: Record<string, unknown>): string => String(r.error_description || r.error)

/** Asks GitHub for a device code and the code the user enters. */
export async function requestDeviceCode(clientId: string, ep: GithubEndpoints, fetchImpl: Fetch, signal: AbortSignal): Promise<DeviceCode> {
  if (!clientId) throw new Error('This build has no GitHub sign-in: store a GitHub token with the "Models: read" permission as the key instead.')
  const r = await post(fetchImpl, `${ep.web}/login/device/code`, { client_id: clientId, scope: '' }, signal)
  if (r.error) throw new Error(`GitHub refused the sign-in: ${errorText(r)}`)
  const { device_code, user_code, verification_uri, expires_in, interval } = r
  if (typeof device_code !== 'string' || typeof user_code !== 'string' || typeof verification_uri !== 'string' || typeof expires_in !== 'number')
    throw new Error('GitHub sent an unexpected answer to the sign-in request')
  // The page is opened in the browser: only GitHub's own.
  let origin = ''
  try {
    origin = new URL(verification_uri).origin
  } catch {
    // stays ''
  }
  if (origin !== ep.web) throw new Error(`GitHub sent a verification page on another site: ${verification_uri}`)
  return { deviceCode: device_code, userCode: user_code, verificationUri: verification_uri, expiresIn: expires_in, interval: typeof interval === 'number' ? interval : 5 }
}

/** Waits ms, or rejects at once when the signal aborts. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancelled())
    const done = (): void => {
      clearTimeout(t)
      signal.removeEventListener('abort', abort)
    }
    const abort = (): void => {
      done()
      reject(cancelled())
    }
    const t = setTimeout(() => {
      done()
      resolve()
    }, ms)
    signal.addEventListener('abort', abort)
  })
}

/** Polls until the user has entered the code (the token), refused, or the code expired. */
export async function pollToken(
  clientId: string,
  code: DeviceCode,
  ep: GithubEndpoints,
  fetchImpl: Fetch,
  signal: AbortSignal,
  sleep: (ms: number, signal: AbortSignal) => Promise<void> = abortableSleep,
): Promise<string> {
  const deadline = Date.now() + code.expiresIn * 1000
  let interval = code.interval
  for (;;) {
    await sleep(interval * 1000, signal)
    if (signal.aborted) throw cancelled()
    const r = await post(
      fetchImpl,
      `${ep.web}/login/oauth/access_token`,
      { client_id: clientId, device_code: code.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
      signal,
    )
    if (typeof r.access_token === 'string' && r.access_token) return r.access_token
    switch (r.error) {
      case 'authorization_pending':
        break
      case 'slow_down':
        interval = typeof r.interval === 'number' ? r.interval : interval + 5
        break
      case 'expired_token':
        throw new Error('The code expired: sign in again.')
      case 'access_denied':
        throw new Error('Sign-in was cancelled on GitHub.')
      default:
        throw new Error(`GitHub refused the sign-in: ${errorText(r)}`)
    }
    if (Date.now() > deadline) throw new Error('The code expired: sign in again.')
  }
}

/** The login of the account the token belongs to. */
export async function githubLogin(token: string, ep: GithubEndpoints, fetchImpl: Fetch, signal: AbortSignal): Promise<string> {
  const res = await fetchImpl(`${ep.api}/user`, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'pwshCommander' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
    redirect: 'error',
  })
  const v = (await res.json().catch(() => undefined)) as { login?: unknown } | undefined
  if (!res.ok || typeof v?.login !== 'string') throw new Error(`GitHub answered ${res.status} for the signed-in user`)
  return v.login
}

export interface GithubSignInOptions {
  secrets: SecretStore
  env?: Env
  fetchImpl?: Fetch
}

/** One sign-in at a time: start shows the code, wait ends with the login once the token is stored. */
export class GithubSignIn {
  private flow?: { id: string; abort: AbortController; done: Promise<string> }

  constructor(private readonly o: GithubSignInOptions) {}

  private get env(): Env {
    return this.o.env ?? process.env
  }

  async start(providerId: string): Promise<{ userCode: string; verificationUri: string; expiresIn: number }> {
    this.cancel()
    const abort = new AbortController()
    const fetchImpl = this.o.fetchImpl ?? fetch
    const ep = githubEndpoints(this.env)
    const clientId = githubClientId(this.env)
    const code = await requestDeviceCode(clientId, ep, fetchImpl, abort.signal)
    const done = (async () => {
      const token = await pollToken(clientId, code, ep, fetchImpl, abort.signal)
      const login = await githubLogin(token, ep, fetchImpl, abort.signal)
      if (abort.signal.aborted) throw cancelled()
      this.o.secrets.set(providerId, token)
      this.o.secrets.set(loginKey(providerId), login)
      return login
    })()
    done.catch(() => undefined)
    this.flow = { id: providerId, abort, done }
    return { userCode: code.userCode, verificationUri: code.verificationUri, expiresIn: code.expiresIn }
  }

  /** Resolves with the login once the token is stored; rejects when refused, expired or cancelled. */
  async wait(providerId: string): Promise<string> {
    const flow = this.flow
    if (!flow || flow.id !== providerId) throw new Error('No sign-in is in progress')
    try {
      return await flow.done
    } finally {
      if (this.flow === flow) this.flow = undefined
    }
  }

  cancel(): void {
    this.flow?.abort.abort()
    this.flow = undefined
  }

  /** The login of each provider signed in with GitHub. */
  logins(ids: string[]): Record<string, string> {
    const out: Record<string, string> = {}
    for (const id of ids) {
      const login = this.o.secrets.get(loginKey(id))
      if (login) out[id] = login
    }
    return out
  }
}
