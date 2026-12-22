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
