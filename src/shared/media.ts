// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Media files the F3 viewer shows (shared by the renderer and the pcmedia: protocol, src-tauri/src/media.rs).

export const MEDIA_SCHEME = 'pcmedia'

/** `font`: a font file, previewed with its sample text (#169). `document`: a PDF, in WebView2's PDF viewer (#168). */
export type MediaKind = 'image' | 'video' | 'audio' | 'font' | 'document'

interface MediaType {
  kind: MediaKind
  mime: string
  /** Chromium cannot show it: Windows (WIC) decodes it to PNG first. */
  decode?: boolean
  /** A camera raw (#166): the bridge hands over its embedded JPEG preview. */
  raw?: boolean
}

/** The Microsoft Store page of the Raw Image Extension (#167; the app's open_url allows exactly this one). */
export const RAW_EXTENSION_URL = 'ms-windows-store://pdp/?ProductId=9NCTDW2W1BH8'

/** Camera raw extensions (#166): Fujifilm, the TIFF family, Canon CR3/CRW, Sigma X3F (no preview read). */
export const RAW_EXTENSIONS = ['raf', 'dng', 'nef', 'nrw', 'cr2', 'cr3', 'crw', 'arw', 'srf', 'sr2', 'orf', 'rw2', 'pef', 'srw', '3fr', 'iiq', 'erf', 'mos', 'mef', 'x3f'] as const

const TYPES: Record<string, MediaType> = {
  png: { kind: 'image', mime: 'image/png' },
  apng: { kind: 'image', mime: 'image/apng' },
  jpg: { kind: 'image', mime: 'image/jpeg' },
  jpeg: { kind: 'image', mime: 'image/jpeg' },
  jfif: { kind: 'image', mime: 'image/jpeg' },
  gif: { kind: 'image', mime: 'image/gif' },
  webp: { kind: 'image', mime: 'image/webp' },
  avif: { kind: 'image', mime: 'image/avif' },
  bmp: { kind: 'image', mime: 'image/bmp' },
  ico: { kind: 'image', mime: 'image/x-icon' },
  cur: { kind: 'image', mime: 'image/x-icon' },
  svg: { kind: 'image', mime: 'image/svg+xml' },
  heic: { kind: 'image', mime: 'image/heic', decode: true },
  heif: { kind: 'image', mime: 'image/heif', decode: true },
  hif: { kind: 'image', mime: 'image/heif', decode: true },
  tif: { kind: 'image', mime: 'image/tiff', decode: true },
  tiff: { kind: 'image', mime: 'image/tiff', decode: true },
  jxr: { kind: 'image', mime: 'image/jxr', decode: true },
  dds: { kind: 'image', mime: 'image/vnd-ms.dds', decode: true },
  // Windows 11's JPEG XL Image Extension decodes it (#168).
  jxl: { kind: 'image', mime: 'image/jxl', decode: true },
  pdf: { kind: 'document', mime: 'application/pdf' },
  mp4: { kind: 'video', mime: 'video/mp4' },
  m4v: { kind: 'video', mime: 'video/mp4' },
  mov: { kind: 'video', mime: 'video/quicktime' },
  webm: { kind: 'video', mime: 'video/webm' },
  mkv: { kind: 'video', mime: 'video/x-matroska' },
  ogv: { kind: 'video', mime: 'video/ogg' },
  mp3: { kind: 'audio', mime: 'audio/mpeg' },
  wav: { kind: 'audio', mime: 'audio/wav' },
  ogg: { kind: 'audio', mime: 'audio/ogg' },
  oga: { kind: 'audio', mime: 'audio/ogg' },
  opus: { kind: 'audio', mime: 'audio/ogg' },
  flac: { kind: 'audio', mime: 'audio/flac' },
  m4a: { kind: 'audio', mime: 'audio/mp4' },
  aac: { kind: 'audio', mime: 'audio/aac' },
  weba: { kind: 'audio', mime: 'audio/webm' },
  ttf: { kind: 'font', mime: 'font/ttf' },
  otf: { kind: 'font', mime: 'font/otf' },
  woff: { kind: 'font', mime: 'font/woff' },
  woff2: { kind: 'font', mime: 'font/woff2' },
  ...Object.fromEntries(RAW_EXTENSIONS.map((e) => [e, { kind: 'image', mime: `image/x-${e}`, raw: true }])),
}

const ext = (name: string): string => {
  const leaf = name.split(/[\\/]/).pop() ?? ''
  const dot = leaf.lastIndexOf('.')
  return dot > 0 ? leaf.slice(dot + 1).toLowerCase() : ''
}

/** The media type of a file name, or null for anything else. */
export function mediaType(name: string): MediaType | null {
  return TYPES[ext(name)] ?? null
}

/** MIME type by extension (".png" or "png"); application/octet-stream when unknown. */
export function mimeFor(extension: string): string {
  return TYPES[extension.replace(/^\./, '').toLowerCase()]?.mime ?? 'application/octet-stream'
}

/**
 * The URL the viewer loads a local file from. `version` (a new one per open or refresh, `mediaVersion()`)
 * makes the URL unique: Chromium keeps images by URL whatever the caching headers say, so the same URL
 * would show a file as it was when first viewed. pcmedia: serves the path only and ignores the query.
 */
export function mediaUrl(path: string, version?: string): string {
  const url = `${MEDIA_SCHEME}://file/${encodeURIComponent(path)}`
  return version ? `${url}?v=${encodeURIComponent(version)}` : url
}

let versionSeq = 0
/** A version for `mediaUrl` that no earlier load in this process had. */
export function mediaVersion(): string {
  return `${Date.now().toString(36)}.${(++versionSeq).toString(36)}`
}

/** The viewer reads at most this much of a text file. */
export const VIEWER_READ_MAX = 4 * 1024 * 1024

/**
 * How the viewer shows a path of `provider`: media (images, video, audio of the file system, a zip or a content
 * store such as Az:, `content`) or, when null, text. `direct`: a plain file Chromium shows from disk; otherwise
 * the bridge's `media` op first downloads the store's file or extracts the zip entry and/or decodes the image
 * (all cached by the source's size and time stamp).
 */
export function viewerMedia(path: string, provider: string, content = false): { type: MediaType; direct: boolean } | null {
  const type = provider === 'FileSystem' || provider === 'Archive' || content ? mediaType(path) : null
  if (!type) return null
  return { type, direct: provider === 'FileSystem' && !type.decode && !type.raw }
}
