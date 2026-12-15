// pcmedia: serves local files to the media viewer (F3 on images, video, audio). The renderer is
// sandboxed and loads no file: URLs; this protocol streams a file with HTTP range support, so video
// and audio can seek. URL: pcmedia://file/<encodeURIComponent(absolute path)>.
import { protocol } from 'electron'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { Readable } from 'node:stream'
import { MEDIA_SCHEME, mimeFor } from '../shared/media'

/** Call before app is ready. */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: MEDIA_SCHEME, privileges: { stream: true, supportFetchAPI: true, secure: true, standard: true, bypassCSP: false } },
  ])
}

/** Call once the app is ready. */
export function handleMediaScheme(): void {
  protocol.handle(MEDIA_SCHEME, async (req) => {
    const path = decodeURIComponent(new URL(req.url).pathname.slice(1))
    let size: number
    try {
      const st = await stat(path)
      if (!st.isFile()) return new Response('Not a file', { status: 404 })
      size = st.size
    } catch {
      return new Response('Not found', { status: 404 })
    }
    const type = mimeFor(extname(path))
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') ?? '')
    if (range && size > 0) {
      let start = range[1] ? Number(range[1]) : size - Number(range[2])
      let end = range[1] && range[2] ? Number(range[2]) : size - 1
      start = Math.max(0, start)
      end = Math.min(size - 1, end)
      if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
      const body = Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream
      return new Response(body, {
        status: 206,
        headers: {
          'Content-Type': type,
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      })
    }
    const body = Readable.toWeb(createReadStream(path)) as ReadableStream
    return new Response(body, {
      headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' },
    })
  })
}
