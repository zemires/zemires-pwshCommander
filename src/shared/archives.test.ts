import { describe, expect, it } from 'vitest'
import { archiveBaseName, isArchiveName, isArchivePath, isInsideArchive } from './archives'

describe('archives', () => {
  it('knows archives by their names', () => {
    for (const n of ['a.zip', 'A.7Z', 'b.rar', 'c.tar', 'c.tar.gz', 'c.tgz', 'log.gz', 'x.tar.zst', 'C:\\x\\a.txz']) expect(isArchiveName(n), n).toBe(true)
    for (const n of ['zip', 'a.zipper', 'a.docx', 'a.jar', 'tar.txt', 'a.7z.txt', 'C:\\a.zip\\b.txt']) expect(isArchiveName(n), n).toBe(false)
  })

  it('tells the archive itself from what is inside', () => {
    expect(isArchivePath('C:\\x\\a.tar.gz')).toBe(true)
    expect(isArchivePath('C:\\x\\A.RAR\\sub\\f.txt')).toBe(true)
    expect(isArchivePath('C:\\x\\a.gzip\\f')).toBe(false)
    expect(isInsideArchive('C:\\x\\a.7z')).toBe(false)
    expect(isInsideArchive('C:\\x\\a.7z\\')).toBe(false)
    expect(isInsideArchive('C:\\x\\a.7z\\f.txt')).toBe(true)
    expect(isInsideArchive('C:/x/a.zip/f.txt')).toBe(true)
  })

  it('takes the whole extension off', () => {
    expect(archiveBaseName('backup.tar.gz')).toBe('backup')
    expect(archiveBaseName('my.data.ZIP')).toBe('my.data')
    expect(archiveBaseName('readme.md.gz')).toBe('readme.md')
    expect(archiveBaseName('app.jar')).toBe('app')
  })
})
