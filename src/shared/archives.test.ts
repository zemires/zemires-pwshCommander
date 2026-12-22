// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { archiveBaseName, isArchiveName, isArchivePath, isInsideArchive, packExtension, withPackExtension } from './archives'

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

describe('the format of a new archive', () => {
  it.each([
    ['D:\\t\\a.zip', '.zip'],
    ['a.TGZ', '.tar.gz'],
    ['a.tar.bz2', '.tar.bz2'],
    ['a.7z', '.7z'],
    ['a.txt.gz', '.gz'],
    // Any other name becomes a zip.
    ['a.cbz', '.zip'],
    ['a', '.zip'],
    // Read, but not created.
    ['a.rar', ''],
    ['a.tar.xz', ''],
  ])('%s is %s', (name, ext) => expect(packExtension(name)).toBe(ext))

  it.each([
    ['D:\\t\\my.data.zip', '.7z', 'D:\\t\\my.data.7z'],
    ['D:\\t.zip\\a.tar.gz', '.zip', 'D:\\t.zip\\a.zip'],
    ['a.tgz', '.tar.zst', 'a.tar.zst'],
    ['a.rar', '.7z', 'a.7z'],
    ['my.data', '.tar', 'my.data.tar'],
    ['a.cbz', '.7z', 'a.cbz.7z'],
    ['D:\\t\\', '.7z', 'D:\\t\\'],
    // Not a.tar.gz, which is another format.
    ['a.tar.zip', '.gz', 'a.gz'],
  ])('%s as %s is %s', (name, ext, to) => expect(withPackExtension(name, ext)).toBe(to))

  it('keeps the whole name of a single compressed file, and only there', () => {
    expect(withPackExtension('D:\\t\\notes.zip', '.gz', 'notes.txt')).toBe('D:\\t\\notes.txt.gz')
    expect(withPackExtension('D:\\t\\notes.txt.gz', '.zst', 'notes.txt')).toBe('D:\\t\\notes.txt.zst')
    expect(withPackExtension('D:\\t\\notes.txt.gz', '.7z', 'notes.txt')).toBe('D:\\t\\notes.7z')
    expect(withPackExtension('other.zip', '.gz', 'notes.txt')).toBe('other.gz')
    expect(withPackExtension('a.zip', '.gz', 'a.tar')).toBe('a.gz')
  })
})
