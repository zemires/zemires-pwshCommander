// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// A small fake of Amazon S3 for the S3 plugin's integration tests, served on 127.0.0.1 (the plugin honours
// PWSHCMD_AWS_TEST_URL only on loopback). Path style: /<bucket>/<key>. Every request must be signed with SigV4 by one
// of `KEYS` (header signing, or a presigned query); the payload's SHA-256 must match x-amz-content-sha256.
import { createHash, createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** Access key id → secret. */
export const KEYS: Record<string, string> = {
  AKIDINTTEST00001: 'int-secret-1',
  AKIDLIMITED00001: 'limited-secret',
  ASIACLITEST00001: 'cli-secret',
}

export interface FakeObject {
  data: Buffer
  contentType: string
  lastModified: Date
}

export interface FakeS3State {
  /** bucket → key → object */
  buckets: Map<string, Map<string, FakeObject>>
  /** bucket → region (default eu-north-1) */
  regions: Map<string, string>
  /** Open multipart uploads: id → parts. */
  uploads: Map<string, { bucket: string; key: string; parts: Map<number, Buffer> }>
  /** Access key ids that ListBuckets refuses. */
  denyListBuckets: Set<string>
  /** Access key ids whose session has expired: every request gets 400 ExpiredToken (a HEAD without a body). */
  expired: Set<string>
  /** Keys per ListObjectsV2 page (S3's default is 1000). */
  pageSize: number
  /** Every request seen: method, path with query, the access key id. */
  requests: { method: string; url: string; key: string }[]
  bucket(name: string): Map<string, FakeObject>
  put(bucket: string, key: string, data: string | Buffer): void
}

const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex')
const hmac = (k: Buffer | string, d: string): Buffer => createHmac('sha256', k).update(d).digest()
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** A key as S3 writes it with encoding-type=url. */
const urlKey = (s: string): string => enc(s).replace(/%2F/g, '/')

function signature(secret: string, date: string, region: string, toSign: string): string {
  let k = hmac('AWS4' + secret, date)
  k = hmac(k, region)
  k = hmac(k, 's3')
  k = hmac(k, 'aws4_request')
  return createHmac('sha256', k).update(toSign).digest('hex')
}

function canonicalQuery(raw: string, skip?: string): string {
  return raw
    .split('&')
    .filter((p) => p.length > 0)
    .map((p) => {
      const i = p.indexOf('=')
      const k = decodeURIComponent(i < 0 ? p : p.slice(0, i))
      const v = i < 0 ? '' : decodeURIComponent(p.slice(i + 1))
      return [enc(k), enc(v)] as const
    })
    .filter(([k]) => k !== skip)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

const trim = (v: string): string => v.trim().replace(/ +/g, ' ')

/** The access key id of a correctly signed request, or an error text. */
function verify(req: IncomingMessage, path: string, rawQuery: string, body: Buffer): { key: string } | { error: string } {
  const header = (n: string): string => {
    const v = req.headers[n]
    return Array.isArray(v) ? v.join(',') : (v ?? '')
  }
  const q = new URLSearchParams(rawQuery)
  let keyId: string, date: string, region: string, signed: string[], given: string, payload: string, stamp: string, query: string
  if (q.get('X-Amz-Algorithm')) {
    const cred = (q.get('X-Amz-Credential') ?? '').split('/')
    ;[keyId, date, region] = cred
    signed = (q.get('X-Amz-SignedHeaders') ?? '').split(';')
    given = q.get('X-Amz-Signature') ?? ''
    stamp = q.get('X-Amz-Date') ?? ''
    payload = 'UNSIGNED-PAYLOAD'
    query = canonicalQuery(rawQuery, 'X-Amz-Signature')
    const t = Date.UTC(+stamp.slice(0, 4), +stamp.slice(4, 6) - 1, +stamp.slice(6, 8), +stamp.slice(9, 11), +stamp.slice(11, 13), +stamp.slice(13, 15))
    if (Date.now() > t + Number(q.get('X-Amz-Expires')) * 1000) return { error: 'AccessDenied: Request has expired' }
  } else {
    const auth = header('authorization')
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth)
    if (!m) return { error: 'AccessDenied: no or malformed Authorization' }
    ;[, keyId, date, region] = m
    signed = m[4].split(';')
    given = m[5]
    stamp = header('x-amz-date')
    payload = header('x-amz-content-sha256')
    if (payload !== sha256(body)) return { error: 'XAmzContentSHA256Mismatch' }
    query = canonicalQuery(rawQuery)
  }
  const secret = KEYS[keyId]
  if (!secret) return { error: 'InvalidAccessKeyId' }
  const headers = signed.map((h) => `${h}:${trim(header(h))}\n`).join('')
  const canonical = [req.method, path, query, headers, signed.join(';'), payload].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', stamp, `${date}/${region}/s3/aws4_request`, sha256(canonical)].join('\n')
  return signature(secret, date, region, toSign) === given ? { key: keyId } : { error: 'SignatureDoesNotMatch' }
}

export async function startFakeS3(): Promise<{ url: string; state: FakeS3State; close(): Promise<void> }> {
  let uploadSeq = 0
  const state: FakeS3State = {
    buckets: new Map(),
    regions: new Map(),
    uploads: new Map(),
    denyListBuckets: new Set(['AKIDLIMITED00001']),
    expired: new Set(),
    pageSize: 1000,
    requests: [],
    bucket(name) {
      let b = state.buckets.get(name)
      if (!b) state.buckets.set(name, (b = new Map()))
      return b
    },
    put(bucket, key, data) {
      state.bucket(bucket).set(key, { data: Buffer.isBuffer(data) ? data : Buffer.from(data), contentType: 'application/octet-stream', lastModified: new Date() })
    },
  }

  const send = (res: ServerResponse, status: number, body: string | Buffer = '', headers: Record<string, string> = {}): void => {
    res.writeHead(status, { 'content-type': typeof body === 'string' && body.startsWith('<') ? 'application/xml' : 'application/octet-stream', ...headers })
    res.end(body)
  }
  const error = (res: ServerResponse, status: number, code: string, message = code, headers: Record<string, string> = {}): void =>
    send(res, status, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xml(message)}</Message></Error>`, headers)

  function handle(req: IncomingMessage, res: ServerResponse, body: Buffer): void {
    const raw = req.url ?? '/'
    const qi = raw.indexOf('?')
    const path = qi < 0 ? raw : raw.slice(0, qi)
    const rawQuery = qi < 0 ? '' : raw.slice(qi + 1)
    const v = verify(req, path, rawQuery, body)
    state.requests.push({ method: req.method ?? '', url: raw, key: 'key' in v ? v.key : '' })
    if ('error' in v) return error(res, 403, v.error.split(':')[0], v.error)
    if (state.expired.has(v.key)) return req.method === 'HEAD' ? send(res, 400) : error(res, 400, 'ExpiredToken', 'The provided token has expired.')
    const q = new URLSearchParams(rawQuery)
    const parts = path.slice(1).split('/')
    const bucket = decodeURIComponent(parts[0] ?? '')
    const key = decodeURIComponent(parts.slice(1).join('/'))
    const m = req.method

    if (!bucket) {
      if (state.denyListBuckets.has(v.key)) return error(res, 403, 'AccessDenied', 'not authorized to perform s3:ListAllMyBuckets')
      const items = [...state.buckets.keys()].sort().map(
        (b) => `<Bucket><Name>${xml(b)}</Name><CreationDate>2025-01-01T00:00:00.000Z</CreationDate><BucketRegion>${state.regions.get(b) ?? 'eu-north-1'}</BucketRegion></Bucket>`,
      )
      return send(res, 200, `<ListAllMyBucketsResult><Buckets>${items.join('')}</Buckets></ListAllMyBucketsResult>`)
    }
    const objects = state.buckets.get(bucket)
    if (!objects) return m === 'HEAD' ? send(res, 404) : error(res, 404, 'NoSuchBucket')
    const region = { 'x-amz-bucket-region': state.regions.get(bucket) ?? 'eu-north-1' }

    if (!key) {
      if (m === 'HEAD') return send(res, 200, '', region)
      if (m === 'POST' && q.has('delete')) {
        if (req.headers['content-md5'] !== createHash('md5').update(body).digest('base64')) return error(res, 400, 'InvalidDigest')
        for (const k of body.toString('utf8').matchAll(/<Key>([^<]*)<\/Key>/g)) objects.delete(k[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'))
        return send(res, 200, '<DeleteResult></DeleteResult>')
      }
      const prefix = q.get('prefix') ?? ''
      const delimiter = q.get('delimiter') ?? ''
      const max = Number(q.get('max-keys') ?? state.pageSize)
      const after = q.get('continuation-token')
      const entries: { key: string; prefix: boolean }[] = []
      for (const k of [...objects.keys()].sort()) {
        if (!k.startsWith(prefix)) continue
        const rest = k.slice(prefix.length)
        const d = delimiter ? rest.indexOf(delimiter) : -1
        const e = d < 0 ? { key: k, prefix: false } : { key: prefix + rest.slice(0, d + 1), prefix: true }
        if (!entries.some((x) => x.key === e.key && x.prefix === e.prefix)) entries.push(e)
      }
      let start = after ? entries.findIndex((e) => e.key > after) : 0
      if (start < 0) start = entries.length
      const page = entries.slice(start, start + max)
      const more = start + page.length < entries.length
      const contents = page
        .filter((e) => !e.prefix)
        .map((e) => {
          const o = objects.get(e.key)!
          return `<Contents><Key>${urlKey(e.key)}</Key><LastModified>${o.lastModified.toISOString()}</LastModified><ETag>"e"</ETag><Size>${o.data.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`
        })
      const prefixes = page.filter((e) => e.prefix).map((e) => `<CommonPrefixes><Prefix>${urlKey(e.key)}</Prefix></CommonPrefixes>`)
      return send(
        res,
        200,
        `<ListBucketResult><EncodingType>url</EncodingType><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${xml(page[page.length - 1].key)}</NextContinuationToken>` : ''}${contents.join('')}${prefixes.join('')}</ListBucketResult>`,
        region,
      )
    }

    const source = (): Buffer | undefined => {
      const s = decodeURIComponent(String(req.headers['x-amz-copy-source'] ?? '').replace(/^\//, ''))
      const i = s.indexOf('/')
      return state.buckets.get(s.slice(0, i))?.get(s.slice(i + 1))?.data
    }
    if (m === 'POST' && q.has('uploads')) {
      const id = `up${++uploadSeq}`
      state.uploads.set(id, { bucket, key, parts: new Map() })
      return send(res, 200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
    }
    const uploadId = q.get('uploadId')
    if (uploadId) {
      const up = state.uploads.get(uploadId)
      if (!up) return error(res, 404, 'NoSuchUpload')
      if (m === 'DELETE') {
        state.uploads.delete(uploadId)
        return send(res, 204)
      }
      if (m === 'PUT') {
        const n = Number(q.get('partNumber'))
        if (req.headers['x-amz-copy-source']) {
          const data = source()
          if (!data) return error(res, 404, 'NoSuchKey')
          const [from, to] = String(req.headers['x-amz-copy-source-range']).slice(6).split('-').map(Number)
          up.parts.set(n, data.subarray(from, to + 1))
          return send(res, 200, `<CopyPartResult><ETag>"p${n}"</ETag></CopyPartResult>`)
        }
        up.parts.set(n, body)
        return send(res, 200, '', { etag: `"p${n}"` })
      }
      if (m === 'POST') {
        const numbers = [...body.toString('utf8').matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((x) => Number(x[1]))
        state.put(bucket, key, Buffer.concat(numbers.map((n) => up.parts.get(n)!)))
        state.uploads.delete(uploadId)
        return send(res, 200, `<CompleteMultipartUploadResult><Key>${xml(key)}</Key></CompleteMultipartUploadResult>`)
      }
    }
    if (m === 'PUT') {
      if (req.headers['x-amz-copy-source']) {
        const data = source()
        if (!data) return error(res, 404, 'NoSuchKey')
        state.put(bucket, key, Buffer.from(data))
        return send(res, 200, '<CopyObjectResult><ETag>"c"</ETag></CopyObjectResult>')
      }
      state.put(bucket, key, body)
      objects.get(key)!.contentType = String(req.headers['content-type'] ?? 'application/octet-stream')
      return send(res, 200)
    }
    if (m === 'DELETE') {
      objects.delete(key)
      return send(res, 204)
    }
    const o = objects.get(key)
    if (!o) return m === 'HEAD' ? send(res, 404) : error(res, 404, 'NoSuchKey')
    const meta = { 'last-modified': o.lastModified.toUTCString(), etag: '"e"', 'content-type': o.contentType }
    if (m === 'HEAD') {
      res.writeHead(200, { ...meta, 'content-length': String(o.data.length) })
      return void res.end()
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''))
    if (range) {
      const data = o.data.subarray(Number(range[1]), Number(range[2]) + 1)
      res.writeHead(206, { ...meta, 'content-length': String(data.length) })
      return void res.end(data)
    }
    res.writeHead(200, { ...meta, 'content-length': String(o.data.length) })
    res.end(o.data)
  }

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      try {
        handle(req, res, Buffer.concat(chunks))
      } catch (e) {
        error(res, 500, 'InternalError', String(e))
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}
