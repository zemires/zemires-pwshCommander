import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GithubSignIn, githubClientId, githubEndpoints, githubLogin, loginKey, pollToken, requestDeviceCode, type DeviceCode } from './github'
import { SecretStore, type Cipher } from './secrets'
import { startMock, type Mock, type MockHandler } from './testServer'

const reverse: Cipher = {
  available: () => true,
  encrypt: (t) => Buffer.from([...t].reverse().join(''), 'utf8'),
  decrypt: (b) => [...b.toString('utf8')].reverse().join(''),
}

let mock: Mock | undefined
afterEach(async () => {
  await mock?.close()
  mock = undefined
})

const json = (res: Parameters<MockHandler>[1], status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const form = (body: unknown): Record<string, string> => Object.fromEntries(new URLSearchParams(String(body)))

const ep = (m: Mock): { web: string; api: string } => ({ web: m.url, api: m.url })
const noSleep = async (): Promise<void> => undefined

describe('github endpoints', () => {
  it('uses github.com, or a loopback override only', () => {
    expect(githubEndpoints({})).toEqual({ web: 'https://github.com', api: 'https://api.github.com' })
    expect(githubEndpoints({ PWSHCMD_GITHUB_URL: 'http://127.0.0.1:4000/x' })).toEqual({ web: 'http://127.0.0.1:4000', api: 'http://127.0.0.1:4000' })
    expect(githubEndpoints({ PWSHCMD_GITHUB_URL: 'https://evil.example' })).toEqual({ web: 'https://github.com', api: 'https://api.github.com' })
    expect(githubClientId({ PWSHCMD_GITHUB_CLIENT_ID: ' Iv1.abc ' })).toBe('Iv1.abc')
  })
})

describe('device flow', () => {
  it('requests a device code with the client id', async () => {
    mock = await startMock((req, res) =>
      json(res, 200, { device_code: 'dc', user_code: 'ABCD-1234', verification_uri: `${mock!.url}/login/device`, expires_in: 900, interval: 5 }),
    )
    const code = await requestDeviceCode('Iv1.abc', ep(mock), fetch, AbortSignal.timeout(5000))
    expect(code).toEqual({ deviceCode: 'dc', userCode: 'ABCD-1234', verificationUri: `${mock.url}/login/device`, expiresIn: 900, interval: 5 })
    expect(mock.requests[0].path).toBe('/login/device/code')
    expect(mock.requests[0].headers.accept).toBe('application/json')
    expect(form(mock.requests[0].body)).toEqual({ client_id: 'Iv1.abc', scope: '' })
  })

  it('refuses a verification page on another site', async () => {
    mock = await startMock((req, res) => json(res, 200, { device_code: 'dc', user_code: 'U', verification_uri: 'https://evil.example/login', expires_in: 900, interval: 5 }))
    await expect(requestDeviceCode('Iv1.abc', ep(mock), fetch, AbortSignal.timeout(5000))).rejects.toThrow(/verification/i)
  })

  it('needs a client id, without asking GitHub', async () => {
    mock = await startMock((req, res) => json(res, 200, {}))
    await expect(requestDeviceCode('', ep(mock), fetch, AbortSignal.timeout(5000))).rejects.toThrow(/token/i)
    expect(mock.requests).toHaveLength(0)
  })

  it('polls until the token comes, slowing down when asked', async () => {
    const answers = [{ error: 'authorization_pending' }, { error: 'slow_down', interval: 10 }, { access_token: 'ghu_tok', token_type: 'bearer' }]
    mock = await startMock((req, res) => json(res, 200, answers.shift()))
    const sleeps: number[] = []
    const code: DeviceCode = { deviceCode: 'dc', userCode: 'U', verificationUri: '', expiresIn: 900, interval: 5 }
    const token = await pollToken('Iv1.abc', code, ep(mock), fetch, AbortSignal.timeout(5000), async (ms) => void sleeps.push(ms))
    expect(token).toBe('ghu_tok')
    expect(sleeps).toEqual([5000, 5000, 10_000])
    expect(mock.requests[0].path).toBe('/login/oauth/access_token')
    expect(form(mock.requests[0].body)).toEqual({ client_id: 'Iv1.abc', device_code: 'dc', grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })
  })

  it('reports a sign-in refused or expired on GitHub', async () => {
    const code: DeviceCode = { deviceCode: 'dc', userCode: 'U', verificationUri: '', expiresIn: 900, interval: 5 }
    mock = await startMock((req, res) => json(res, 200, { error: 'access_denied' }))
    await expect(pollToken('c', code, ep(mock), fetch, AbortSignal.timeout(5000), noSleep)).rejects.toThrow(/cancelled on GitHub/)
    await mock.close()
    mock = await startMock((req, res) => json(res, 200, { error: 'expired_token' }))
    await expect(pollToken('c', code, ep(mock), fetch, AbortSignal.timeout(5000), noSleep)).rejects.toThrow(/expired/)
  })

  it('stops polling when aborted', async () => {
    mock = await startMock((req, res) => json(res, 200, { error: 'authorization_pending' }))
    const code: DeviceCode = { deviceCode: 'dc', userCode: 'U', verificationUri: '', expiresIn: 900, interval: 0.01 }
    const abort = new AbortController()
    const p = pollToken('c', code, ep(mock), fetch, abort.signal)
    setTimeout(() => abort.abort(), 50)
    await expect(p).rejects.toThrow(/cancelled/i)
  })

  it('reads the login with the token', async () => {
    mock = await startMock((req, res) => (req.headers.authorization === 'Bearer ghu_tok' ? json(res, 200, { login: 'octo' }) : json(res, 401, { message: 'Bad credentials' })))
    expect(await githubLogin('ghu_tok', ep(mock), fetch, AbortSignal.timeout(5000))).toBe('octo')
    expect(mock.requests[0].path).toBe('/user')
    await expect(githubLogin('wrong', ep(mock), fetch, AbortSignal.timeout(5000))).rejects.toThrow(/401/)
  })
})

describe('GithubSignIn', () => {
  const secretsFile = (): SecretStore => new SecretStore(join(mkdtempSync(join(tmpdir(), 'pc-gh-')), 'secrets.json'), reverse)

  /** A GitHub that answers pending until `allow()` is called. */
  async function github(): Promise<{ allow(): void }> {
    let allowed = false
    mock = await startMock((req, res) => {
      if (req.path === '/login/device/code')
        return json(res, 200, { device_code: 'dc', user_code: 'WXYZ-0000', verification_uri: `${mock!.url}/login/device`, expires_in: 900, interval: 0.01 })
      if (req.path === '/login/oauth/access_token') return json(res, 200, allowed ? { access_token: 'ghu_new' } : { error: 'authorization_pending' })
      if (req.path === '/user') return json(res, 200, { login: 'octo' })
      json(res, 404, {})
    })
    return { allow: () => (allowed = true) }
  }

  it('stores the token as the key and the login', async () => {
    const gh = await github()
    const secrets = secretsFile()
    const s = new GithubSignIn({ secrets, env: { PWSHCMD_GITHUB_URL: mock!.url, PWSHCMD_GITHUB_CLIENT_ID: 'Iv1.abc' } })
    expect(await s.start('gh')).toEqual({ userCode: 'WXYZ-0000', verificationUri: `${mock!.url}/login/device`, expiresIn: 900 })
    gh.allow()
    expect(await s.wait('gh')).toBe('octo')
    expect(secrets.get('gh')).toBe('ghu_new')
    expect(secrets.get(loginKey('gh'))).toBe('octo')
    expect(s.logins(['gh', 'other'])).toEqual({ gh: 'octo' })
  })

  it('stores nothing once cancelled', async () => {
    const gh = await github()
    const secrets = secretsFile()
    const s = new GithubSignIn({ secrets, env: { PWSHCMD_GITHUB_URL: mock!.url, PWSHCMD_GITHUB_CLIENT_ID: 'Iv1.abc' } })
    await s.start('gh')
    const waiting = s.wait('gh')
    s.cancel()
    gh.allow()
    await expect(waiting).rejects.toThrow(/cancelled/i)
    await new Promise((r) => setTimeout(r, 100))
    expect(secrets.get('gh')).toBeUndefined()
    await expect(s.wait('gh')).rejects.toThrow(/no sign-in/i)
  })

  it('a new start replaces the running one', async () => {
    const gh = await github()
    const secrets = secretsFile()
    const s = new GithubSignIn({ secrets, env: { PWSHCMD_GITHUB_URL: mock!.url, PWSHCMD_GITHUB_CLIENT_ID: 'Iv1.abc' } })
    await s.start('a')
    const first = s.wait('a').catch((e: Error) => e)
    await s.start('b')
    gh.allow()
    expect(((await first) as Error).message).toMatch(/cancelled/i)
    expect(await s.wait('b')).toBe('octo')
    expect(secrets.get('a')).toBeUndefined()
    expect(secrets.get('b')).toBe('ghu_new')
  })
})
