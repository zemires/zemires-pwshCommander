// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Which files are archives, by their names. The bridge's ArchiveFormats.cs has the same list (an integration test
// compares them) and decides by a file's content what it can do with it.

/** The extensions of the archives that open like folders, longer ones first. */
export const ARCHIVE_EXTENSIONS: readonly string[] = [
  '.tar.bz2',
  '.tar.zst',
  '.tar.gz',
  '.tar.xz',
  '.tbz2',
  '.tzst',
  '.bz2',
  '.rar',
  '.tar',
  '.tbz',
  '.tgz',
  '.txz',
  '.zip',
  '.zst',
  '.7z',
  '.gz',
  '.xz',
]

const EXT = `(?:${ARCHIVE_EXTENSIONS.map((e) => e.replaceAll('.', '\\.')).join('|')})`
const NAME = new RegExp(`${EXT}$`, 'i')
const PATH = new RegExp(`${EXT}(?:[\\\\/]|$)`, 'i')
const INSIDE = new RegExp(`${EXT}[\\\\/]+[^\\\\/]`, 'i')

/** A file (name or path) that is an archive itself. */
export function isArchiveName(name: string): boolean {
  return NAME.test(name)
}

/** A path that is an archive or goes on inside one (C:\dir\backup.zip\sub\file.txt). */
export function isArchivePath(path: string): boolean {
  return PATH.test(path)
}

/** A path inside an archive, not the archive file itself. */
export function isInsideArchive(path: string): boolean {
  return INSIDE.test(path)
}

/** path is one of these archives or inside it: for those opened under another name (app.jar). */
export function isBelowArchive(path: string, archives: readonly string[]): boolean {
  const norm = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return archives.some((a) => a !== '' && `${norm(path)}\\`.startsWith(`${norm(a)}\\`))
}

/**
 * Whether copying to dest means into an archive. One archive copied or moved to another archive's name (b.7z to
 * D:\t\b.7z, as F6 proposes) is that file under a new name. shown: the archives the panels show.
 */
export function goesIntoArchive(sources: readonly string[], dest: string, shown: readonly string[] = []): boolean {
  if (isBelowArchive(dest, shown) || isInsideArchive(dest)) return true
  return isArchivePath(dest) && !(sources.length === 1 && isArchiveName(sources[0]))
}

/** The name without its whole archive extension: backup.tar.gz → backup. */
export function archiveBaseName(name: string): string {
  return NAME.test(name) ? name.replace(NAME, '') : name.replace(/\.[^.\\/]*$/, '')
}

export interface PackFormat {
  ext: string
  label: string
  /** Other extensions of the same format. */
  aliases?: readonly string[]
  /** A compressed file without a container: it holds one file. */
  single?: boolean
}

/** The formats a new archive can have, as the pack dialog lists them (the bridge's CanCreate; an integration test compares them). */
export const PACK_FORMATS: readonly PackFormat[] = [
  { ext: '.zip', label: 'ZIP (.zip)' },
  { ext: '.7z', label: '7-Zip (.7z)' },
  { ext: '.tar', label: 'Tar, not compressed (.tar)' },
  { ext: '.tar.gz', label: 'Tar + gzip (.tar.gz)', aliases: ['.tgz'] },
  { ext: '.tar.bz2', label: 'Tar + bzip2 (.tar.bz2)', aliases: ['.tbz2', '.tbz'] },
  { ext: '.tar.zst', label: 'Tar + Zstandard (.tar.zst)', aliases: ['.tzst'] },
  { ext: '.gz', label: 'gzip, one file (.gz)', single: true },
  { ext: '.bz2', label: 'bzip2, one file (.bz2)', single: true },
  { ext: '.zst', label: 'Zstandard, one file (.zst)', single: true },
]

/** The format (its PACK_FORMATS ext) an archive created under this name gets; '' when it cannot be created (.rar). */
export function packExtension(name: string): string {
  const ext = NAME.exec(name)?.[0].toLowerCase()
  if (ext === undefined) return '.zip'
  return PACK_FORMATS.find((f) => f.ext === ext || f.aliases?.includes(ext))?.ext ?? ''
}

/**
 * The archive's path with another format's extension. file: the name of the one file that is packed, which a single
 * compressed file keeps whole (notes.zip ↔ notes.txt.gz), since it stores no other name.
 */
export function withPackExtension(path: string, ext: string, file?: string): string {
  const at = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1
  const leaf = path.slice(at)
  if (!leaf) return path
  const single = (e: string): boolean => PACK_FORMATS.some((f) => f.ext === e && f.single)
  let base = leaf.replace(NAME, '')
  if (file) {
    const stem = file.replace(/(.)\.[^.]*$/, '$1')
    if (single(ext) && base === stem && packExtension(file + ext) === ext) base = file
    else if (!single(ext) && base === file && single(packExtension(leaf))) base = stem
  }
  // a.tar.zip as .gz: a.tar.gz would be another format.
  while (NAME.test(base) && packExtension(base + ext) !== ext) base = base.replace(NAME, '')
  return path.slice(0, at) + base + ext
}
