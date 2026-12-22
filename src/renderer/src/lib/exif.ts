// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The viewer's info panel (#167): a photo's EXIF (Exif.cs → ImageInfo) as labelled lines. Pure, unit-tested.
import type { ImageInfo } from '@shared/protocol'

export interface InfoField {
  /** The panel's heading it goes under. */
  section: 'File' | 'Camera'
  label: string
  value: string
  /** A web link for the value (GPS: a map). */
  href?: string
}

/** Image formats by extension; camera raws name their maker. */
const FORMATS: Record<string, string> = {
  jpg: 'JPEG',
  jpeg: 'JPEG',
  jfif: 'JPEG',
  png: 'PNG',
  gif: 'GIF',
  webp: 'WebP',
  bmp: 'BMP',
  tif: 'TIFF',
  tiff: 'TIFF',
  heic: 'HEIF (HEVC)',
  heif: 'HEIF',
  hif: 'HEIF',
  avif: 'AVIF',
  jxl: 'JPEG XL',
  jxr: 'JPEG XR',
  wdp: 'JPEG XR',
  dds: 'DirectDraw Surface',
  ico: 'Windows icon',
  svg: 'SVG',
  raf: 'Fujifilm RAF',
  dng: 'Adobe DNG',
  nef: 'Nikon NEF',
  nrw: 'Nikon NRW',
  cr2: 'Canon CR2',
  cr3: 'Canon CR3',
  crw: 'Canon CRW',
  arw: 'Sony ARW',
  srf: 'Sony SRF',
  sr2: 'Sony SR2',
  orf: 'Olympus ORF',
  rw2: 'Panasonic RW2',
  pef: 'Pentax PEF',
  srw: 'Samsung SRW',
  '3fr': 'Hasselblad 3FR',
  iiq: 'Phase One IIQ',
  erf: 'Epson ERF',
  mos: 'Leaf MOS',
  mef: 'Mamiya MEF',
  x3f: 'Sigma X3F',
}

/** "Fujifilm RAF (camera raw)", "JPEG", "XYZ" for an unknown extension. */
export function formatName(path: string, raw = false): string {
  const ext = /\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase() ?? ''
  const name = FORMATS[ext] ?? ext.toUpperCase()
  return raw && name ? `${name} (camera raw)` : name
}

/** WPF's pixel format as a photographer reads it: "8-bit RGB", "16-bit RGB with alpha", "Indexed, 256 colours". */
export function pixelFormatText(format: string): string {
  const indexed = /^Indexed(\d+)$/.exec(format)
  if (indexed) return `Indexed, ${2 ** Number(indexed[1])} colours`
  const known: Record<string, string> = {
    BlackWhite: '1-bit black and white',
    Gray2: '2-bit grayscale',
    Gray4: '4-bit grayscale',
    Gray8: '8-bit grayscale',
    Gray16: '16-bit grayscale',
    Gray32Float: '32-bit float grayscale',
    Bgr555: '5-bit RGB',
    Bgr565: '5/6-bit RGB',
    Bgr24: '8-bit RGB',
    Rgb24: '8-bit RGB',
    Bgr32: '8-bit RGB',
    Bgra32: '8-bit RGB with alpha',
    Pbgra32: '8-bit RGB with alpha',
    Bgr101010: '10-bit RGB',
    Rgb48: '16-bit RGB',
    Rgba64: '16-bit RGB with alpha',
    Prgba64: '16-bit RGB with alpha',
    Rgb128Float: '32-bit float RGB',
    Rgba128Float: '32-bit float RGB with alpha',
    Prgba128Float: '32-bit float RGB with alpha',
    Cmyk32: '8-bit CMYK',
  }
  return known[format] ?? format
}

/** The ICC profile's name, else what EXIF says ("R03" is Adobe RGB, whatever ColorSpace says). */
export function colorText(i: Pick<ImageInfo, 'colorProfile' | 'colorSpace' | 'interop'>): string | null {
  if (i.colorProfile) return i.colorProfile
  if (i.interop === 'R03' || i.colorSpace === 2) return 'Adobe RGB'
  if (i.colorSpace === 1 || i.interop === 'R98') return 'sRGB'
  if (i.colorSpace !== undefined) return 'Uncalibrated'
  return null
}

/** "24.3 MB", "812 KB", "512 bytes" (1024-based, as Explorer). */
export function fileSizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${trim(v, v >= 100 ? 0 : 1)} ${units[u]}`
}

/** "6246 × 4170 (26.0 MP)". */
export function dimensionsText(w: number, h: number): string {
  const mp = (w * h) / 1e6
  return mp >= 0.1 ? `${w} × ${h} (${mp.toFixed(1)} MP)` : `${w} × ${h}`
}

/**
 * Fujifilm's FilmMode (MakerNote 0x1401), as exiftool's FujiFilm table names them, with the names the cameras'
 * menus use. Monochrome simulations are not here: those cameras write them as Saturation (MONOCHROME).
 */
const FILM_MODE: Record<number, string> = {
  0x000: 'Provia / Standard',
  0x100: 'Studio Portrait',
  0x110: 'Studio Portrait Enhanced Saturation',
  0x120: 'Astia / Soft',
  0x130: 'Studio Portrait Increased Sharpness',
  0x200: 'Velvia / Vivid',
  0x300: 'Studio Portrait Ex',
  0x400: 'Velvia',
  0x500: 'Pro Neg. Std',
  0x501: 'Pro Neg. Hi',
  0x600: 'Classic Chrome',
  0x700: 'Eterna / Cinema',
  0x800: 'Classic Neg.',
  0x900: 'Eterna Bleach Bypass',
  0xa00: 'Nostalgic Neg.',
  0xb00: 'Reala Ace',
}

/** Fujifilm's Saturation values that are monochrome simulations (exiftool's FujiFilm Saturation). */
const MONOCHROME: Record<number, string> = {
  0x300: 'Monochrome',
  0x301: 'Monochrome + R Filter',
  0x302: 'Monochrome + Ye Filter',
  0x303: 'Monochrome + G Filter',
  0x310: 'Sepia',
  0x500: 'Acros',
  0x501: 'Acros + R Filter',
  0x502: 'Acros + Ye Filter',
  0x503: 'Acros + G Filter',
}

/** A Fujifilm film simulation from its MakerNote values; null when there is none (other makes). */
export function filmSimulation(filmMode?: number, saturation?: number): string | null {
  if (saturation !== undefined && MONOCHROME[saturation]) return MONOCHROME[saturation]
  if (filmMode === undefined) return null
  return FILM_MODE[filmMode] ?? `Unknown (0x${filmMode.toString(16)})`
}

/** "1/250 s", "0.5 s", "2 s", "30 s": fractions under a second as 1/n. */
export function shutterText([num, den]: [number, number]): string {
  if (num <= 0 || den <= 0) return ''
  const s = num / den
  if (s >= 1) return `${trim(s, s >= 10 ? 0 : 1)} s`
  const n = den / num
  // 1/3, 1/250…; values the camera wrote as 0.3 s and the like stay decimal.
  return Math.abs(n - Math.round(n)) < 0.05 || n >= 4 ? `1/${Math.round(n)} s` : `${trim(s, 1)} s`
}

/** "f/2.8", "f/11". */
export function apertureText(f: number): string {
  return `f/${trim(f, f >= 10 ? 0 : 1)}`
}

/** "+0.7 EV", "−1.3 EV", "0 EV". */
export function biasText(ev: number): string {
  const r = Math.round(ev * 10) / 10
  if (r === 0) return '0 EV'
  return `${r > 0 ? '+' : '−'}${trim(Math.abs(r), 1)} EV`
}

/** "2026:01:03 14:22:05" → "2026-01-03 14:22:05" (+ the offset). */
export function dateText(date: string, offset?: string): string {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(date)
  const text = m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}` : date
  return offset ? `${text} ${offset}` : text
}

/** "47.37690° N, 8.54170° E" and a map link. */
export function gpsField(lat: number, lon: number): InfoField {
  const deg = (v: number, pos: string, neg: string): string => `${Math.abs(v).toFixed(5)}° ${v < 0 ? neg : pos}`
  return {
    section: 'Camera',
    label: 'Location',
    value: `${deg(lat, 'N', 'S')}, ${deg(lon, 'E', 'W')}`,
    href: `https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lon.toFixed(6)}#map=15/${lat.toFixed(6)}/${lon.toFixed(6)}`,
  }
}

/** "Canon EOS R5" (not "Canon Canon EOS R5"), "FUJIFILM X-T5". */
export function cameraText(make?: string, model?: string): string {
  if (!model) return make ?? ''
  if (!make || model.toLowerCase().startsWith(make.toLowerCase().split(' ')[0])) return model
  return `${make} ${model}`
}

/**
 * The panel's lines: the file (format, size, pixels, colour), then the camera in a photographer's order. Fields
 * the file lacks are left out. `path` names the format; `raw` marks a camera raw.
 */
export function infoFields(i: ImageInfo, path = '', raw = false): InfoField[] {
  const out: InfoField[] = []
  let section: InfoField['section'] = 'File'
  const add = (label: string, value: string | null | undefined): void => {
    if (value) out.push({ section, label, value })
  }
  add('Format', formatName(path, raw))
  if (i.fileSize !== undefined) add('File size', fileSizeText(i.fileSize))
  // The decoder's size first; EXIF's (PixelXDimension) only without it.
  const w = i.pixelWidth ?? i.width
  const h = i.pixelHeight ?? i.height
  if (w && h) add('Dimensions', dimensionsText(w, h))
  if (i.pixelFormat) add('Pixels', pixelFormatText(i.pixelFormat))
  add(i.colorProfile ? 'Colour profile' : 'Colour space', colorText(i))
  if (i.frames && i.frames > 1) add('Frames', String(i.frames))
  if (i.modified) add('Modified', i.modified)
  section = 'Camera'
  add('Camera', cameraText(i.make, i.model))
  add('Lens', i.lens)
  add('Film simulation', filmSimulation(i.filmMode, i.saturation))
  if (i.focal !== undefined) add('Focal length', `${trim(i.focal, 1)} mm${i.focal35 && Math.round(i.focal35) !== Math.round(i.focal) ? ` (${i.focal35} mm in 35 mm)` : ''}`)
  if (i.fNumber) add('Aperture', apertureText(i.fNumber))
  if (i.exposure) add('Shutter', shutterText(i.exposure))
  if (i.iso) add('ISO', String(i.iso))
  if (i.bias !== undefined) add('Exposure comp.', biasText(i.bias))
  if (i.flash !== undefined && (i.flash & 0x20) === 0) add('Flash', i.flash & 1 ? 'Fired' : 'Did not fire')
  if (i.date) add('Taken', dateText(i.date, i.offset))
  if (i.lat !== undefined && i.lon !== undefined && (i.lat !== 0 || i.lon !== 0)) out.push(gpsField(i.lat, i.lon))
  add('Software', i.software)
  return out
}

/** At most `digits` decimals, without trailing zeros. */
function trim(v: number, digits: number): string {
  return String(Number(v.toFixed(digits)))
}
