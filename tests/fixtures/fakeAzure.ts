// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// A small fake of Azure Resource Manager and the Blob service for the Azure plugin's integration tests, served on
// 127.0.0.1 (the plugin honours PWSHCMD_AZURE_ARM_URL only on loopback). ARM lives under /arm, the blob service of
// account <a> under /blob/<a>/. Every request must carry `Authorization: Bearer test-token`; blob requests also
// `x-ms-version`.
//
// Accounts for saved connections and the emulator live at the root, as in Azurite (`/<account>/<container>/…`), and
// take no bearer token: `devstoreaccount1` and `keyed` check the Shared Key signature of every request, `shared` a
// SAS (SAS_SIG, `expired` in place of it is refused), `public` answers reads without any authorization.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHmac } from 'node:crypto'

export const TEST_TOKEN = 'test-token'

/** The emulator's published key, and one made up for `keyed`. */
const DEV_KEY = 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=='
export const TEST_KEY = Buffer.from('only for tests, opens no account').toString('base64')
/** The signature part of the SAS `shared` accepts, as it stands in a URL. */
export const SAS_SIG = 'dGVzdCtzYXM%2Bc2ln%3D'

export interface FakeBlob {
  data: Buffer
  contentType: string
  metadata: Record<string, string>
  lastModified: Date
  etag: string
}

export interface FakeState {
  /** account → container → blob name → blob */
  accounts: Map<string, Map<string, Map<string, FakeBlob>>>
  /** Uncommitted blocks: "account/container/blob" → block id → bytes. */
  blocks: Map<string, Map<string, Buffer>>
  /** Items per List Blobs / List Containers page (Azure's default is 5000). */
  maxResults: number
  /** Every request seen: method and path with query. */
  requests: { method: string; url: string }[]
  /** The next Blob service request fails with this status and Azure error code. */
  failNext(status: number, code: string): void
  /** The next request (ARM or Blob) answers 401 whatever its token. */
  unauthorizedOnce(): void
  /** Creates the container if needed. */
  container(account: string, name: string): Map<string, FakeBlob>
  put(account: string, container: string, name: string, data: string | Buffer, metadata?: Record<string, string>): void
  /** Removes every container and blob (accounts stay). */
  reset(): void
}

export const TENANT = { tenantId: '0b1c2d3e-0000-4000-8000-000000000001', defaultDomain: 'contoso.com', displayName: 'Contoso' }
export const SUBSCRIPTION = { subscriptionId: '5a5a5a5a-0000-4000-8000-000000000002', displayName: 'Sub A', state: 'Enabled', tenantId: TENANT.tenantId }

let etagSeq = 0

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export async function startFakeAzure(): Promise<{ url: string; state: FakeState; close(): Promise<void> }> {
  let fail: { status: number; code: string } | null = null
  let unauthorized = false
  const state: FakeState = {
    accounts: new Map([
      ['acct', new Map()],
      ['hns', new Map()],
      ['devstoreaccount1', new Map()],
      ['keyed', new Map()],
      ['shared', new Map()],
      ['public', new Map()],
    ]),
    blocks: new Map(),
    maxResults: 5000,
    requests: [],
    failNext(status, code) {
      fail = { status, code }
    },
    unauthorizedOnce() {
      unauthorized = true
    },
    container(account, name) {
      const acct = state.accounts.get(account)
      if (!acct) throw new Error(`no account ${account}`)
      let c = acct.get(name)
      if (!c) acct.set(name, (c = new Map()))
      return c
    },
    put(account, container, name, data, metadata = {}) {
      state.container(account, container).set(name, {
        data: Buffer.isBuffer(data) ? data : Buffer.from(data),
        contentType: 'application/octet-stream',
        metadata,
        lastModified: new Date(),
        etag: `"0x${(++etagSeq).toString(16)}"`,
      })
    },
    reset() {
      for (const acct of state.accounts.values()) acct.clear()
      state.blocks.clear()
      state.maxResults = 5000
      fail = null
      unauthorized = false
    },
  }

  let base = ''

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      try {
        handle(req, res, Buffer.concat(chunks))
      } catch (e) {
        // The details go to the test's output, not to the client.
        console.error('fakeAzure:', e)
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('Internal error')
      }
    })
  })

  function handle(req: IncomingMessage, res: ServerResponse, body: Buffer): void {
    const url = new URL(req.url ?? '/', base)
    const method = req.method ?? 'GET'
    state.requests.push({ method, url: url.pathname + url.search })
    const isArm = url.pathname.startsWith('/arm/')
    const local = /^\/(devstoreaccount1|keyed|shared|public)(\/|$)/.exec(url.pathname)
    if (local) {
      const refused = req.headers['x-ms-version'] === undefined ? 'MissingRequiredHeader' : refuse(req, url, method, local[1])
      if (refused) return blobError(res, 403, refused, 'Server failed to authenticate the request.')
      if (fail) {
        const f = fail
        fail = null
        return blobError(res, f.status, f.code, `Failed as asked (${f.code}).`)
      }
      return blob(req, method, new URL('/blob' + url.pathname + url.search, base), body, res)
    }
    if (unauthorized || req.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
      unauthorized = false
      return isArm ? armError(res, 401, 'InvalidAuthenticationToken', 'The access token is invalid.') : blobError(res, 401, 'InvalidAuthenticationInfo', 'Server failed to authenticate the request.')
    }
    if (isArm) return arm(url, res)
    if (!url.pathname.startsWith('/blob/')) return blobError(res, 404, 'ResourceNotFound', 'Not found.')
    if (req.headers['x-ms-version'] === undefined) return blobError(res, 400, 'MissingRequiredHeader', 'x-ms-version is required.')
    if (fail) {
      const f = fail
      fail = null
      return blobError(res, f.status, f.code, `Failed as asked (${f.code}).`)
    }
    blob(req, method, url, body, res)
  }

  /** Why a request to an account at the root is refused, or null. */
  function refuse(req: IncomingMessage, url: URL, method: string, account: string): string | null {
    if (account === 'public') return req.headers.authorization === undefined && (method === 'GET' || method === 'HEAD') ? null : 'AuthenticationFailed'
    if (account === 'shared') return req.headers.authorization === undefined && url.search.includes(`sig=${SAS_SIG}`) ? null : 'AuthenticationFailed'
    const h = (name: string): string => String(req.headers[name] ?? '')
    const canonical = Object.keys(req.headers)
      .filter((k) => k.startsWith('x-ms-'))
      .sort()
      .map((k) => `${k}:${h(k)}\n`)
      .join('')
    const query = [...url.searchParams.keys()]
      .sort()
      .map((k) => `\n${k.toLowerCase()}:${url.searchParams.get(k)}`)
      .join('')
    const length = h('content-length')
    const text =
      [method, h('content-encoding'), h('content-language'), length === '0' ? '' : length, h('content-md5'), h('content-type'), '', '', '', '', '', h('range')].join('\n') +
      `\n${canonical}/${account}${(req.url ?? '').split('?')[0]}${query}`
    const key = Buffer.from(account === 'keyed' ? TEST_KEY : DEV_KEY, 'base64')
    return h('authorization') === `SharedKey ${account}:${createHmac('sha256', key).update(text, 'utf8').digest('base64')}` ? null : 'AuthenticationFailed'
  }

  function armError(res: ServerResponse, status: number, code: string, message: string): void {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code, message } }))
  }

  function blobError(res: ServerResponse, status: number, code: string, message: string): void {
    res.writeHead(status, { 'content-type': 'application/xml', 'x-ms-error-code': code })
    res.end(`<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${xml(message)}</Message></Error>`)
  }

  function json(res: ServerResponse, value: unknown): void {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(value))
  }

  function arm(url: URL, res: ServerResponse): void {
    const path = url.pathname.slice('/arm'.length)
    if (path === '/tenants') return json(res, { value: [TENANT] })
    if (path === '/subscriptions') return json(res, { value: [SUBSCRIPTION] })
    const m = /^\/subscriptions\/([^/]+)\/providers\/Microsoft\.Storage\/storageAccounts$/.exec(path)
    if (m && m[1] === SUBSCRIPTION.subscriptionId) {
      const account = (name: string, hns: boolean): unknown => ({
        id: `/subscriptions/${m[1]}/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/${name}`,
        name,
        location: 'westeurope',
        kind: 'StorageV2',
        sku: { name: 'Standard_LRS' },
        properties: { isHnsEnabled: hns, primaryEndpoints: { blob: `${base}/blob/${name}/` } },
      })
      return json(res, { value: [account('acct', false), account('hns', true)] })
    }
    armError(res, 404, 'NotFound', `No such resource: ${path}`)
  }

  function send(res: ServerResponse, status: number, headers: Record<string, string> = {}, body: string | Buffer = ''): void {
    res.writeHead(status, headers)
    res.end(body)
  }

  /** The items of a page from `marker` on, at most `maxresults` (else state.maxResults), and the next marker. */
  function page<T extends { name: string }>(items: T[], q: URLSearchParams): { items: T[]; next: string } {
    const marker = q.get('marker')
    const max = Number(q.get('maxresults')) || state.maxResults
    const start = marker ? items.findIndex((i) => i.name >= marker) : 0
    const from = start < 0 ? items.length : start
    const taken = items.slice(from, from + max)
    const next = items[from + max]?.name ?? ''
    return { items: taken, next }
  }

  function blobHeaders(b: FakeBlob): Record<string, string> {
    const h: Record<string, string> = {
      'content-type': b.contentType,
      'last-modified': b.lastModified.toUTCString(),
      etag: b.etag,
      'x-ms-blob-type': 'BlockBlob',
      'x-ms-access-tier': 'Hot',
    }
    for (const [k, v] of Object.entries(b.metadata)) h[`x-ms-meta-${k}`] = v
    return h
  }

  function blob(req: IncomingMessage, method: string, url: URL, body: Buffer, res: ServerResponse): void {
    const parts = url.pathname.slice('/blob/'.length).split('/')
    const account = decodeURIComponent(parts[0])
    const acct = state.accounts.get(account)
    if (!acct) return blobError(res, 404, 'AccountNotFound', 'No such account.')
    const q = url.searchParams
    const containerName = parts.length > 1 ? decodeURIComponent(parts[1]) : ''
    const blobName = parts.slice(2).map(decodeURIComponent).join('/')

    // List Containers
    if (!containerName && q.get('comp') === 'list') {
      const names = [...acct.keys()].sort().map((name) => ({ name }))
      const p = page(names, q)
      return send(
        res,
        200,
        { 'content-type': 'application/xml' },
        `<?xml version="1.0" encoding="utf-8"?><EnumerationResults><Containers>${p.items
          .map((c) => `<Container><Name>${xml(c.name)}</Name><Properties><Last-Modified>${new Date().toUTCString()}</Last-Modified><LeaseState>available</LeaseState></Properties></Container>`)
          .join('')}</Containers><NextMarker>${xml(p.next)}</NextMarker></EnumerationResults>`,
      )
    }
    if (!containerName) return blobError(res, 400, 'InvalidQueryParameterValue', 'Unsupported request.')

    // Container operations
    if (!blobName && q.get('restype') === 'container') {
      if (method === 'PUT') {
        if (acct.has(containerName)) return blobError(res, 409, 'ContainerAlreadyExists', 'The specified container already exists.')
        acct.set(containerName, new Map())
        return send(res, 201)
      }
      if (method === 'DELETE') {
        if (!acct.delete(containerName)) return blobError(res, 404, 'ContainerNotFound', 'The specified container does not exist.')
        return send(res, 202)
      }
      const c = acct.get(containerName)
      if (!c) return blobError(res, 404, 'ContainerNotFound', 'The specified container does not exist.')
      if (q.get('comp') === 'list') return listBlobs(c, q, res)
      return send(res, 200)
    }

    const c = acct.get(containerName)
    if (!c) return blobError(res, 404, 'ContainerNotFound', 'The specified container does not exist.')
    if (!blobName) return blobError(res, 400, 'InvalidQueryParameterValue', 'Unsupported request.')
    const key = `${account}/${containerName}/${blobName}`

    if (method === 'PUT' && q.get('comp') === 'block') {
      const id = q.get('blockid') ?? ''
      let staged = state.blocks.get(key)
      if (!staged) state.blocks.set(key, (staged = new Map()))
      staged.set(id, body)
      return send(res, 201)
    }
    if (method === 'PUT' && q.get('comp') === 'blocklist') {
      const ids = [...body.toString('utf8').matchAll(/<Latest>([^<]*)<\/Latest>/g)].map((m) => m[1])
      const staged = state.blocks.get(key) ?? new Map<string, Buffer>()
      if (ids.some((id) => !staged.has(id))) return blobError(res, 400, 'InvalidBlockList', 'The specified block list is invalid.')
      state.put(account, containerName, blobName, Buffer.concat(ids.map((id) => staged.get(id)!)))
      c.get(blobName)!.contentType = String(req.headers['x-ms-blob-content-type'] ?? 'application/octet-stream')
      state.blocks.delete(key)
      return send(res, 201)
    }
    if (method === 'PUT') {
      const source = req.headers['x-ms-copy-source']
      let data = body
      if (typeof source === 'string') {
        if (req.headers['x-ms-copy-source-authorization'] !== `Bearer ${TEST_TOKEN}`) return blobError(res, 403, 'CannotVerifyCopySource', 'Copy source authorization failed.')
        const src = new URL(source)
        const sp = src.pathname.slice('/blob/'.length).split('/').map(decodeURIComponent)
        const from = state.accounts.get(sp[0])?.get(sp[1])?.get(sp.slice(2).join('/'))
        if (!from) return blobError(res, 404, 'CannotVerifyCopySource', 'The copy source does not exist.')
        data = from.data
      }
      const metadata: Record<string, string> = {}
      for (const [h, v] of Object.entries(req.headers)) if (h.startsWith('x-ms-meta-') && typeof v === 'string') metadata[h.slice('x-ms-meta-'.length)] = v
      state.put(account, containerName, blobName, data, metadata)
      c.get(blobName)!.contentType = String(req.headers['x-ms-blob-content-type'] ?? 'application/octet-stream')
      return send(res, 201)
    }
    const b = c.get(blobName)
    if (method === 'DELETE') {
      if (!b) return blobError(res, 404, 'BlobNotFound', 'The specified blob does not exist.')
      c.delete(blobName)
      return send(res, 202)
    }
    if (method === 'HEAD') {
      if (!b) return send(res, 404, { 'x-ms-error-code': 'BlobNotFound' })
      return send(res, 200, { ...blobHeaders(b), 'content-length': String(b.data.length) })
    }
    if (method === 'GET') {
      if (!b) return blobError(res, 404, 'BlobNotFound', 'The specified blob does not exist.')
      const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? req.headers['x-ms-range'] ?? ''))
      if (range) {
        const start = Number(range[1])
        const end = Math.min(range[2] ? Number(range[2]) : b.data.length - 1, b.data.length - 1)
        if (start >= b.data.length) return blobError(res, 416, 'InvalidRange', 'The range specified is invalid for the current size of the resource.')
        return send(res, 206, { ...blobHeaders(b), 'content-range': `bytes ${start}-${end}/${b.data.length}` }, b.data.subarray(start, end + 1))
      }
      return send(res, 200, blobHeaders(b), b.data)
    }
    blobError(res, 405, 'UnsupportedHttpVerb', 'Unsupported.')
  }

  function listBlobs(c: Map<string, FakeBlob>, q: URLSearchParams, res: ServerResponse): void {
    const prefix = q.get('prefix') ?? ''
    const delimiter = q.get('delimiter') ?? ''
    const metadata = (q.get('include') ?? '').split(',').includes('metadata')
    const entries: { name: string; blob?: FakeBlob }[] = []
    const prefixes = new Set<string>()
    for (const name of [...c.keys()].sort()) {
      if (!name.startsWith(prefix)) continue
      const rest = name.slice(prefix.length)
      const at = delimiter ? rest.indexOf(delimiter) : -1
      if (at >= 0) {
        const p = prefix + rest.slice(0, at + delimiter.length)
        if (!prefixes.has(p)) {
          prefixes.add(p)
          entries.push({ name: p })
        }
      } else entries.push({ name, blob: c.get(name) })
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const p = page(entries, q)
    const items = p.items
      .map((e) => {
        if (!e.blob) return `<BlobPrefix><Name>${xml(e.name)}</Name></BlobPrefix>`
        const b = e.blob
        const meta = metadata ? `<Metadata>${Object.entries(b.metadata).map(([k, v]) => `<${k}>${xml(v)}</${k}>`).join('')}</Metadata>` : ''
        return (
          `<Blob><Name>${xml(e.name)}</Name><Properties><Last-Modified>${b.lastModified.toUTCString()}</Last-Modified><Etag>${b.etag}</Etag>` +
          `<Content-Length>${b.data.length}</Content-Length><Content-Type>${xml(b.contentType)}</Content-Type><BlobType>BlockBlob</BlobType>` +
          `<AccessTier>Hot</AccessTier></Properties>${meta}</Blob>`
        )
      })
      .join('')
    send(
      res,
      200,
      { 'content-type': 'application/xml' },
      `<?xml version="1.0" encoding="utf-8"?><EnumerationResults><Prefix>${xml(prefix)}</Prefix><Blobs>${items}</Blobs><NextMarker>${xml(p.next)}</NextMarker></EnumerationResults>`,
    )
  }

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    url: base,
    state,
    close: () =>
      new Promise<void>((res) => {
        server.close(() => res())
        server.closeAllConnections()
      }),
  }
}
