// Media files the F3 viewer shows (shared by the renderer and main's pcmedia: protocol).

export const MEDIA_SCHEME = 'pcmedia'

export type MediaKind = 'image' | 'video' | 'audio'

interface MediaType {
  kind: MediaKind
  mime: string
  /** Chromium cannot show it: Windows (WIC) decodes it to PNG first. */
  decode?: boolean
}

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

/** The URL the viewer loads a local file from. */
export function mediaUrl(path: string): string {
  return `${MEDIA_SCHEME}://file/${encodeURIComponent(path)}`
}
