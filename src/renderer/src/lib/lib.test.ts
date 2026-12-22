// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import type { Entry, PcMenuItem } from '@shared/protocol'
import { buildUserKeys, isOldFullCopy, USER_KEYS_TEMPLATE } from '@shared/keysfile'
import { menuFor } from './menu'
import {
  UP,
  emptyColumns,
  exactSize,
  findMatch,
  folderOf,
  formatNameColumn,
  formatSize,
  indexRange,
  itemProvider,
  joinPath,
  listShowsFolder,
  maskToRegExp,
  nextSort,
  quickPattern,
  samePath,
  sortEntries,
  splitExt,
  splitPath,
} from './entries'
import { cmdLineToken, copyCmd, deleteCmd, editCmd, moveCmd, openCmd, pathsArg, q } from './ps'
import {
  altSearchChar,
  bindingLabel,
  chord,
  DEFAULT_IN_TERMINAL,
  defaultBaseKeymap,
  defaultKeymap,
  keyHints,
  keymapFromDef,
  normalizeChord,
  printable,
  terminalKeyAction,
} from './keys'
import { iconKey } from './icons'
import { accelKey, mnemonic } from './accel'
import { fontStack, formatColumns, listMetrics } from './layout'
import { mergeConfig } from '@shared/config'
import { formatDuration, isJobActive, jobStatus } from './jobs'
import { isArchivePath } from '@shared/archives'
import { jobCmd, packCmd, packName, archiveCopyCmd, unpackCmd, unpackSubfolder, findAndShowCmd, findCmd, type FindOptions } from './ps'
import { adminCmd, isAdminCmd, findListTitle, viewerFindText, clipboardCmd } from './ps'
import { parseLastPaths, parseSort } from '@shared/ipc'
import { languageFor } from './languages'
import { allowsEffect, baseName, dropEffectFor, dropHoverFor, parentOf, planDrop, sameHover, virtualDropTitle, virtualPaths } from './drop'
import { sessionLabel, tabTitle, titleLocation, windowTitle } from './sessions'
import { listActionMap } from './listActions'
import { keysReloaded, mirrored, newSessionInfo } from '../store/types'
import type { DriveInfo } from '@shared/protocol'
import { driveIcon, driveMenuHint, driveMenuLabel, driveMenuOrder, driveOpBlocked, folderGone } from './scriptDrive'
import { driveCopyCmd } from './ps'
import { TOOLBAR_ICONS } from './toolbar'
import type { PcCommand, PcScope } from '@shared/protocol'
import { commandFor, commandsFor, type KeyContext, keyContextOf, sameScope, scopeMatches } from './scope'
import { keymapFor } from './keys'
import type { ListAction, PcDialogField, PcDialogFieldType } from '@shared/protocol'
import { PreviewGate, formKey, initialValues, invalidNumber, numberValue } from './form'
import { allKeys, clampCursor, invertSelection, moveTarget, selectRange, selectTo, toggleAt, type CursorModel } from './cursor'

describe('drag and drop', () => {
  it('plans a drop into a folder', () => {
    const plan = planDrop(['C:\\src\\a.txt', 'C:\\src\\dir\\', 'D:\\other\\b'], 'C:\\dest')
    expect(plan.names).toEqual(['a.txt', 'dir', 'b'])
    expect(plan.paths).toEqual(['C:\\src\\a.txt', 'C:\\src\\dir\\', 'D:\\other\\b'])
    expect(plan.skipped).toEqual([])
  })
  it('names virtual files (Outlook attachments) and their Drop: paths', () => {
    expect(virtualDropTitle(['x.pdf'])).toBe('Save "x.pdf"')
    expect(virtualDropTitle(['x.pdf', 'y.msg'])).toBe('Save 2 attachments')
    expect(virtualDropTitle(['x.msg'], true)).toBe('Move "x.msg"')
    expect(virtualPaths(3, ['Re_ a.msg', 'docs'])).toEqual(['Drop:\\3\\Re_ a.msg', 'Drop:\\3\\docs'])
    expect(copyCmd(pathsArg([], virtualPaths(3, ['a.pdf']), false, Infinity), 'C:\\x')).toBe(
      "Copy-PcItem -LiteralPath 'Drop:\\3\\a.pdf' -Destination 'C:\\x'",
    )
  })
  it('decides the feedback of a drag from where the pointer is', () => {
    const panel = { target: 'panel', side: 'left', canDrop: true, row: 4 } as const
    expect(dropHoverFor(panel, 'files', 'copyMove', false)).toEqual({ effect: 'copy', hover: { target: 'panel', side: 'left', row: 4, move: false } })
    expect(dropHoverFor(panel, 'virtual', 'copyMove', true)).toEqual({ effect: 'move', hover: { target: 'panel', side: 'left', row: 4, move: true } })
    // A move-only source moves without Shift.
    expect(dropHoverFor(panel, 'files', 'move', false).hover).toMatchObject({ move: true })
    // A registry panel takes nothing.
    expect(dropHoverFor({ ...panel, canDrop: false }, 'files', 'copy', false)).toEqual({ effect: null, hover: null })
    // The terminal takes paths, by copy or link, never virtual files or a move.
    expect(dropHoverFor({ target: 'terminal' }, 'files', 'copyMove', true)).toEqual({ effect: 'copy', hover: { target: 'terminal' } })
    expect(dropHoverFor({ target: 'terminal' }, 'virtual', 'copy', false).effect).toBeNull()
    expect(dropHoverFor({ target: 'terminal' }, 'files', 'move', false).effect).toBeNull()
    expect(dropHoverFor(null, 'files', 'all', false)).toEqual({ effect: null, hover: null })
    expect(sameHover({ target: 'terminal' }, { target: 'terminal' })).toBe(true)
    expect(sameHover({ target: 'panel', side: 'left', row: 1, move: false }, { target: 'panel', side: 'left', row: 1, move: true })).toBe(false)
    expect(sameHover(null, { target: 'terminal' })).toBe(false)
  })
  it('answers a drag with an effect its source allows', () => {
    // Explorer (copyMove): copy, Shift moves.
    expect(dropEffectFor('copyMove', 'copy')).toBe('copy')
    expect(dropEffectFor('copyMove', 'move')).toBe('move')
    // Our own drags (copyLink): Shift cannot move, the drop still copies.
    expect(dropEffectFor('copyLink', 'move')).toBe('copy')
    // A document offered for move only (the no-drop cursor before): moves.
    expect(dropEffectFor('move', 'copy')).toBe('move')
    expect(dropEffectFor('move', 'copy', true)).toBeNull()
    expect(dropEffectFor('link', 'copy', true)).toBe('link')
    expect(dropEffectFor('all', 'move')).toBe('move')
    expect(dropEffectFor('uninitialized', 'copy')).toBe('copy')
    expect(dropEffectFor('none', 'copy')).toBeNull()
    expect(allowsEffect('linkMove', 'move')).toBe(true)
    expect(allowsEffect('linkMove', 'copy')).toBe(false)
  })
  it('leaves out items already there and folders dropped into themselves', () => {
    const plan = planDrop(['c:\\Dest\\a.txt', 'C:\\dest', 'C:\\', 'C:\\x\\f'], 'C:\\dest\\sub')
    expect(plan.paths).toEqual(['c:\\Dest\\a.txt', 'C:\\x\\f'])
    expect(plan.skipped).toEqual(['C:\\dest', 'C:\\'])
    expect(planDrop(['C:\\dest\\a.txt'], 'C:\\DEST\\').skipped).toEqual(['C:\\dest\\a.txt'])
  })
  it('splits paths', () => {
    expect(parentOf('C:\\a\\b.txt')).toBe('C:\\a')
    expect(baseName('\\\\srv\\share\\f\\')).toBe('f')
  })
  it('builds the clipboard command', () => {
    expect(clipboardCmd("'a','b'", false)).toBe("Set-PcClipboard -LiteralPath 'a','b'")
    expect(clipboardCmd('$selPaths', true)).toBe('Set-PcClipboard -LiteralPath $selPaths -Cut')
  })
  it('inlines every dropped path', () => {
    expect(pathsArg(['a', 'b', 'c', 'd'], ['C:\\a', 'C:\\b', 'C:\\c', 'C:\\d'], false, Infinity)).toBe("'C:\\a','C:\\b','C:\\c','C:\\d'")
  })
})

describe('exactSize', () => {
  it('groups the digits and names the unit', () => {
    expect(exactSize(0)).toBe('0 bytes')
    expect(exactSize(1)).toBe('1 byte')
    // formatBytes groups with a narrow space, as the status bar does.
    expect(exactSize(1234567)?.replace(/\s/g, ' ')).toBe('1 234 567 bytes')
  })
  it('has no tooltip without a size', () => {
    expect(exactSize(-1)).toBeUndefined()
    expect(exactSize(null)).toBeUndefined()
    expect(exactSize(undefined)).toBeUndefined()
  })
})

describe('sessionLabel', () => {
  const home = 'C:\\Users\\me'
  it('shortens the home folder to ~', () => {
    expect(sessionLabel('C:\\Users\\me', home)).toBe('~')
    expect(sessionLabel('c:\\users\\ME\\', home)).toBe('~')
    expect(sessionLabel('C:\\Users\\me\\src\\app', home)).toBe('~\\src\\app')
  })
  it('keeps other paths, without a trailing separator except on roots', () => {
    expect(sessionLabel('C:\\Users\\mel', home)).toBe('C:\\Users\\mel')
    expect(sessionLabel('D:\\work\\', home)).toBe('D:\\work')
    expect(sessionLabel('D:\\', home)).toBe('D:\\')
    expect(sessionLabel('HKCU:\\', home)).toBe('HKCU:\\')
    expect(sessionLabel('HKCU:\\Software', '')).toBe('HKCU:\\Software')
  })
  it('says pwsh before the session knows its location', () => {
    expect(sessionLabel('', home)).toBe('pwsh')
  })
})

describe('windowTitle', () => {
  const base = { focus: 'panel', panelPath: 'C:\\Users\\me\\src', sessionLocation: 'D:\\work', listTitle: null }
  it('shows the active panel while the panels have focus', () => {
    expect(windowTitle(base)).toBe('C:\\Users\\me\\src - pwshCommander')
    expect(windowTitle({ ...base, focus: 'agent' })).toBe('C:\\Users\\me\\src - pwshCommander')
    expect(titleLocation(base)).toBe('C:\\Users\\me\\src')
  })
  it("shows the active session's location while the terminal has focus", () => {
    expect(windowTitle({ ...base, focus: 'terminal' })).toBe('D:\\work - pwshCommander')
    expect(windowTitle({ ...base, focus: 'terminal', sessionLocation: '' })).toBe('C:\\Users\\me\\src - pwshCommander')
  })
  it("shows an open list popup's title", () => {
    expect(windowTitle({ ...base, focus: 'terminal', listTitle: 'Find *.txt' })).toBe('Find *.txt - pwshCommander')
  })
  it('falls back to the app name before any location is known', () => {
    expect(windowTitle({ ...base, panelPath: '', sessionLocation: '' })).toBe('pwshCommander')
  })
})
import { mediaType, mediaUrl, mediaVersion, mimeFor, viewerMedia, VIEWER_READ_MAX } from '@shared/media'
import { loadViewer, mediaArgs, type ViewerRequest } from '@shared/viewer'
import { MAX_HIGHLIGHT, highlight } from './highlight'
import { findAll, matchFrom, stepMatch } from './textFind'
import { driveCandidates, driveKey } from './drives'

describe('viewer find', () => {
  it('finds every occurrence, case-insensitive, non-overlapping', () => {
    expect(findAll('Foo foo FOO', 'foo')).toEqual([0, 4, 8])
    expect(findAll('aaaa', 'aa')).toEqual([0, 2])
    expect(findAll('abc', '')).toEqual([])
    expect(findAll('abc', 'x')).toEqual([])
    expect(findAll('a a a a', 'a', 2)).toEqual([0, 2])
  })
  it('starts at the first match from an offset, wrapping', () => {
    expect(matchFrom([2, 10, 20], 0)).toBe(0)
    expect(matchFrom([2, 10, 20], 10)).toBe(1)
    expect(matchFrom([2, 10, 20], 11)).toBe(2)
    expect(matchFrom([2, 10, 20], 21)).toBe(0)
    expect(matchFrom([], 0)).toBe(-1)
  })
  it('steps to the next and previous match, wrapping', () => {
    expect(stepMatch(3, 2, 1)).toBe(0)
    expect(stepMatch(3, 0, -1)).toBe(2)
    expect(stepMatch(3, -1, -1)).toBe(2)
    expect(stepMatch(0, 0, 1)).toBe(-1)
  })
})

describe('list popup (Show-PcList)', () => {
  it('splits paths into folder and name, roots included', () => {
    expect(splitPath('C:\\a\\b.txt')).toEqual(['C:\\a', 'b.txt'])
    expect(splitPath('C:\\a')).toEqual(['C:\\', 'a'])
    expect(splitPath('C:\\a\\')).toEqual(['C:\\', 'a'])
    expect(splitPath('HKCU:\\Software')).toEqual(['HKCU:\\', 'Software'])
    expect(splitPath('\\\\srv\\share\\x.log')).toEqual(['\\\\srv\\share', 'x.log'])
    expect(splitPath('C:\\b.zip\\in\\x.txt')).toEqual(['C:\\b.zip\\in', 'x.txt'])
  })

  it('tells zip entries from files, the zip file itself included', () => {
    expect(itemProvider('C:\\b.zip\\x.txt', 'Archive')).toBe('Archive')
    expect(itemProvider('C:\\b.zip', 'Archive')).toBe('FileSystem')
    expect(itemProvider('C:\\b.tar.gz\\x.txt', 'Archive')).toBe('Archive')
    // An archive under another name counts when a panel shows it.
    expect(itemProvider('C:\\app.jar\\x.txt', 'Archive', ['C:\\app.jar'])).toBe('Archive')
    expect(itemProvider('C:\\app.jar', 'Archive', ['C:\\app.jar'])).toBe('FileSystem')
    expect(itemProvider('\\\\srv\\share\\x', '')).toBe('FileSystem')
    expect(itemProvider('Microsoft.PowerShell.Core\\Registry::HKEY_CURRENT_USER\\x', 'Registry')).toBe('Registry')
  })

  it('shows the folder column only for items from several folders', () => {
    expect(listShowsFolder([{ p: 'C:\\a\\1' }, { p: 'c:\\A\\2' }, { p: '' }])).toBe(false)
    expect(listShowsFolder([{ p: 'C:\\a\\1' }, { p: 'C:\\b\\2' }])).toBe(true)
  })

  it('finds files into $found, not the terminal, then shows them in the list popup', () => {
    const o: FindOptions = {
      name: '*.log',
      nameRegex: false,
      paths: "'C:\\x'",
      depth: -1,
      archives: false,
      text: 'err',
      caseSensitive: false,
      wholeWord: false,
      textRegex: false,
      notContaining: false,
    }
    expect(findAndShowCmd(o)).toBe(
      "Find-PcItem 'C:\\x' '*.log' -Text 'err' -OutVariable found | Out-Null; Show-PcList $found -Title 'Find: *.log containing \"err\"'",
    )
    expect(findListTitle(o)).toBe('Find: *.log containing "err"')
    expect(viewerFindText(o)).toBe('err')
    expect(viewerFindText({ ...o, textRegex: true })).toBe('')
    expect(viewerFindText({ ...o, notContaining: true })).toBe('')
  })
})

describe('PowerShell format view', () => {
  const fs = [
    { label: 'Mode', width: 7, align: 'left' as const },
    { label: 'LastWriteTime', width: 26, align: 'right' as const },
    { label: 'Length', width: 14, align: 'right' as const },
    { label: 'Name', width: 0, align: 'left' as const },
  ]

  it('sizes columns in characters and gives the rest to the width-0 column', () => {
    expect(formatColumns(fs, 10, null)).toBe('minmax(0, 48px) minmax(0, 162px) minmax(0, 90px) minmax(48px, 1fr)')
    expect(formatColumns(fs, 10, 12)).toMatch(/^12px minmax\(0, 48px\)/)
    // No width-0 column: the last one takes the rest, as in Format-Table.
    expect(formatColumns([{ width: 41 }, { width: 20 }], 10, null)).toBe('minmax(0, 252px) minmax(48px, 1fr)')
  })

  it('finds the column holding the names, for the ".." row', () => {
    const entries = [UP, { n: 'a.txt', d: false, s: 1, m: 0, a: '', f: ['-a---', '01.01.2026', '1', 'a.txt'] }]
    expect(formatNameColumn(fs, entries)).toBe(3)
    // Values that are not the name (registry, certificates): a column labelled Name, else the first.
    const cert = [{ n: 'ABC', d: false, s: -1, m: 0, a: '', f: ['abc-thumb', 'CN=x'] }]
    expect(formatNameColumn([{ label: 'Thumbprint', width: 41, align: 'left' }, { label: 'Subject', width: 0, align: 'left' }], cert)).toBe(0)
    expect(formatNameColumn([{ label: 'CommandType', width: 15, align: 'left' }, { label: 'Name', width: 50, align: 'left' }], [UP])).toBe(1)
  })
})

describe('run as administrator', () => {
  it('wraps a denied command for the elevated helper, once', () => {
    const cmd = copyCmd("'a.txt'", 'C:\\Program Files\\Tool')
    expect(adminCmd(cmd)).toBe(`Invoke-PcAdmin { ${cmd} }`)
    expect(isAdminCmd(adminCmd(cmd))).toBe(true)
    expect(isAdminCmd(cmd)).toBe(false)
  })
})

describe('media viewer', () => {
  it('knows images, video and audio by extension, and which need decoding', () => {
    expect(mediaType('C:\\p\\IMG_0001.HEIC')).toMatchObject({ kind: 'image', decode: true })
    expect(mediaType('a.webp')).toMatchObject({ kind: 'image', mime: 'image/webp' })
    expect(mediaType('a.webp')?.decode).toBeUndefined()
    expect(mediaType('clip.MOV')).toMatchObject({ kind: 'video' })
    expect(mediaType('song.wav')).toMatchObject({ kind: 'audio', mime: 'audio/wav' })
    expect(mediaType('C:\\Fonts\\Inter.WOFF2')).toMatchObject({ kind: 'font', mime: 'font/woff2' })
    expect(mediaType('scan.PDF')).toMatchObject({ kind: 'document', mime: 'application/pdf' })
    expect(mediaType('scan.PDF')?.decode).toBeUndefined()
    expect(mediaType('photo.jxl')).toMatchObject({ kind: 'image', decode: true })
    expect(viewerMedia('C:\\p\\photo.jxl', 'FileSystem')).toMatchObject({ direct: false })
    expect(viewerMedia('C:\\p\\scan.pdf', 'FileSystem')).toMatchObject({ direct: true })
    // Camera raws (#166): always through the bridge, which hands over the embedded preview.
    expect(mediaType('DSCF0001.RAF')).toMatchObject({ kind: 'image', raw: true })
    expect(viewerMedia('C:\\card\\DSCF0001.RAF', 'FileSystem')).toMatchObject({ direct: false })
    expect(mediaArgs('C:\\card\\a.cr3', mediaType('a.cr3')!)).toEqual({ path: 'C:\\card\\a.cr3', raw: 'preview' })
    expect(mediaArgs('C:\\a.heic', mediaType('a.heic')!)).toEqual({ path: 'C:\\a.heic', decode: true })
    expect(mediaType('notes.txt')).toBeNull()
    expect(mediaType('.png')).toBeNull() // a dot file, not an extension
    expect(mimeFor('.JPG')).toBe('image/jpeg')
    expect(mimeFor('xyz')).toBe('application/octet-stream')
  })

  it('builds pcmedia URLs that keep the path intact', () => {
    const url = mediaUrl("C:\\My Pics\\50% #1's.png")
    expect(url.startsWith('pcmedia://file/')).toBe(true)
    expect(decodeURIComponent(new URL(url).pathname.slice(1))).toBe("C:\\My Pics\\50% #1's.png")
  })

  it('versions pcmedia URLs, so a file viewed again is loaded again', () => {
    const a = mediaUrl('C:\\a.png', mediaVersion())
    const b = mediaUrl('C:\\a.png', mediaVersion())
    expect(a).not.toBe(b)
    // The protocol serves the path only.
    expect(decodeURIComponent(new URL(a).pathname.slice(1))).toBe('C:\\a.png')
    expect(new URL(a).searchParams.get('v')).toBeTruthy()
  })

  it('picks media straight from disk, through the bridge, or text', () => {
    expect(viewerMedia('C:\\a.PNG', 'FileSystem')).toMatchObject({ type: { kind: 'image' }, direct: true })
    expect(viewerMedia('C:\\a.heic', 'FileSystem')).toMatchObject({ direct: false })
    expect(viewerMedia('C:\\z.zip\\a.png', 'Archive')).toMatchObject({ direct: false })
    expect(viewerMedia('HKCU:\\a.png', 'Registry')).toBeNull()
    // A content store's file (Az:…) is downloaded by the bridge first.
    expect(viewerMedia('Az:\\t\\s\\a\\c\\a.png', 'Azure', true)).toMatchObject({ type: { kind: 'image' }, direct: false })
    expect(viewerMedia('Az:\\t\\s\\a\\c\\a.txt', 'Azure', true)).toBeNull()
    expect(viewerMedia('C:\\a.txt', 'FileSystem')).toBeNull()
  })

  it('loads the viewer content as it is now', async () => {
    const calls: string[] = []
    let size = 42
    const request: ViewerRequest = ((op: 'read' | 'media', args: { path: string; max?: number }) => {
      calls.push(`${op} ${args.path}${op === 'read' ? ` ${args.max}` : ''}`)
      if (op === 'media') return Promise.resolve({ path: 'C:\\tmp\\a.png' })
      if (size < 0) return Promise.reject(new Error('gone'))
      return Promise.resolve({ path: args.path, size, truncated: false, binary: false, text: args.max ? 'abc' : '' })
    }) as ViewerRequest
    expect(await loadViewer(request, 'C:\\a.txt', 'FileSystem', 3)).toMatchObject({ head: { text: 'abc' }, media: null })
    // Media: the size as it is now, not the panel's.
    const direct = await loadViewer(request, 'C:\\a.png', 'FileSystem', 10)
    expect(direct.media).toMatchObject({ kind: 'image', size: 42 })
    expect(decodeURIComponent(new URL(direct.media!.url).pathname.slice(1))).toBe('C:\\a.png')
    size = 50
    const again = await loadViewer(request, 'C:\\a.png', 'FileSystem', 10)
    expect(again.media!.url).not.toBe(direct.media!.url)
    expect(again.media!.size).toBe(50)
    const zip = await loadViewer(request, 'C:\\z.zip\\a.png', 'Archive', 10)
    expect(decodeURIComponent(new URL(zip.media!.url).pathname.slice(1))).toBe('C:\\tmp\\a.png')
    size = -1 // the size cannot be read: the given one stays
    expect((await loadViewer(request, 'C:\\a.png', 'FileSystem', 10)).media!.size).toBe(10)
    expect(calls.filter((c) => !c.endsWith(' 0'))).toEqual([`read C:\\a.txt ${VIEWER_READ_MAX}`, 'media C:\\z.zip\\a.png'])
  })
})

describe('find files', () => {
  const base: FindOptions = {
    name: '',
    nameRegex: false,
    paths: "'C:\\src'",
    depth: -1,
    archives: false,
    text: '',
    caseSensitive: false,
    wholeWord: false,
    textRegex: false,
    notContaining: false,
  }

  it('builds a Find-PcItem command that keeps the results in $found', () => {
    expect(findCmd(base)).toBe("Find-PcItem 'C:\\src' -OutVariable found")
    expect(findCmd({ ...base, name: '*.ts; *.tsx | *.d.ts', depth: 2, archives: true })).toBe(
      "Find-PcItem 'C:\\src' '*.ts','*.tsx' -Exclude '*.d.ts' -Depth 2 -SearchArchive -OutVariable found",
    )
    expect(findCmd({ ...base, paths: '$selPaths', name: '^a|b$', nameRegex: true })).toBe(
      "Find-PcItem $selPaths '^a|b$' -Regex -OutVariable found",
    )
    expect(findCmd({ ...base, text: "it's", caseSensitive: true, wholeWord: true, textRegex: true, notContaining: true })).toBe(
      "Find-PcItem 'C:\\src' -Text 'it''s' -CaseSensitive -WholeWord -TextRegex -NotContaining -OutVariable found",
    )
  })
})

describe('delete setting', () => {
  it('deletes to the Recycle Bin by default; only a boolean changes it', () => {
    expect(mergeConfig(null).deleteToRecycleBin).toBe(true)
    expect(mergeConfig({ deleteToRecycleBin: false }).deleteToRecycleBin).toBe(false)
    expect(mergeConfig({ deleteToRecycleBin: 'no' as unknown as boolean }).deleteToRecycleBin).toBe(true)
  })
})

describe('hidden files setting', () => {
  it('hides hidden items unless the config says otherwise', () => {
    expect(mergeConfig(null).showHidden).toBe(false)
    expect(mergeConfig({ showHidden: true }).showHidden).toBe(true)
    const items: Entry[] = [
      { n: 'a', d: false, s: 0, m: 0, a: '' },
      { n: '.git', d: true, s: 0, m: 0, a: 'h' },
    ]
    expect(sortEntries(items, { key: 'name', desc: false }, false).map((e) => e.n)).toEqual(['a'])
    expect(sortEntries(items, { key: 'name', desc: false }, true).map((e) => e.n)).toEqual(['.git', 'a'])
  })
})

describe('viewer syntax highlighting', () => {
  it('picks the language from the extension or the file name', () => {
    expect(languageFor('C:\\x\\Script.PS1')).toBe('powershell')
    expect(languageFor('C:\\a.zip\\src\\app.tsx')).toBe('typescript')
    expect(languageFor('proj.csproj')).toBe('xml')
    expect(languageFor('Dockerfile')).toBe('dockerfile')
    expect(languageFor('Dockerfile.dev')).toBe('dockerfile')
    expect(languageFor('notes.txt')).toBeNull()
    expect(languageFor('LICENSE')).toBeNull()
  })

  it('highlights known types and escapes the text', () => {
    const h = highlight('$x = "<b>" # note', 'a.ps1')
    expect(h?.language).toBe('PowerShell')
    expect(h?.html).toContain('hljs-variable')
    expect(h?.html).toContain('hljs-comment')
    expect(h?.html).toContain('&lt;b&gt;')
    expect(h?.html).not.toContain('<b>')
    expect(highlight('plain', 'a.txt')).toBeNull()
    expect(highlight('x'.repeat(MAX_HIGHLIGHT + 1), 'a.js')).toBeNull()
  })
})

describe('zip archives', () => {
  const e = (n: string, d = false): Entry => ({ n, d, s: 0, m: 0, a: '' })

  it('recognises paths that are or go through a zip file', () => {
    expect(isArchivePath('C:\\x\\a.zip')).toBe(true)
    expect(isArchivePath('C:\\x\\A.ZIP\\sub\\f.txt')).toBe(true)
    expect(isArchivePath('C:\\x\\a.zipper')).toBe(false)
    expect(isArchivePath('C:\\x\\zip')).toBe(false)
  })

  it('proposes an archive name from the selection or the folder', () => {
    expect(packName([e('report.final.txt')], 'C:\\docs')).toBe('report.final.zip')
    expect(packName([e('src', true)], 'C:\\proj')).toBe('src.zip')
    expect(packName([e('a.txt'), e('b.txt')], 'C:\\work\\photos\\')).toBe('photos.zip')
    expect(packName([e('a'), e('b')], 'C:\\')).toBe('C.zip')
  })

  it('generates the archive commands', () => {
    expect(packCmd("'a','b'", "D:\\t\\it's.zip")).toBe("Compress-PcArchive -LiteralPath 'a','b' -DestinationPath 'D:\\t\\it''s.zip'")
    expect(archiveCopyCmd('$selPaths', 'C:\\a.zip\\sub', true)).toBe("Move-PcArchiveItem -LiteralPath $selPaths -Destination 'C:\\a.zip\\sub'")
    // The dialogs' "overwrite without asking" checkbox.
    expect(packCmd("'a'", 'D:\\t.zip', true)).toBe("Compress-PcArchive -LiteralPath 'a' -DestinationPath 'D:\\t.zip' -Force")
    expect(archiveCopyCmd("'a'", 'D:\\out', false, true)).toBe("Copy-PcArchiveItem -LiteralPath 'a' -Destination 'D:\\out' -Force")
    expect(unpackCmd("'a.zip'", 'D:\\out')).toBe("Expand-PcArchive -LiteralPath 'a.zip' -DestinationPath 'D:\\out'")
    expect(unpackCmd("'a.zip'", 'D:\\out', true)).toBe("Expand-PcArchive -LiteralPath 'a.zip' -DestinationPath 'D:\\out' -Force")
    // The unpack dialog's "into a subfolder" checkbox.
    expect(unpackCmd("'a.zip'", 'D:\\out', true, true)).toBe("Expand-PcArchive -LiteralPath 'a.zip' -DestinationPath 'D:\\out' -Subfolder -Force")
    expect(jobCmd('Unpack', "'a.zip'", 'D:\\out', false, true)).toBe("Start-PcJob Unpack 'a.zip' 'D:\\out' -Subfolder")
  })

  it('names the subfolder an archive is unpacked into', () => {
    expect(unpackSubfolder('backup.zip')).toBe('backup')
    expect(unpackSubfolder('my.data.ZIP')).toBe('my.data')
    expect(unpackSubfolder('.zip')).toBe('archive')
    expect(unpackSubfolder('backup.tar.gz')).toBe('backup')
  })

  it('gives files inside archives their extension icon', () => {
    expect(iconKey(e('x.PDF'), 'C:\\a.zip', 'Archive')).toMatchObject({ key: '.pdf', kind: 'ext' })
    expect(iconKey(e('setup.exe'), 'C:\\a.zip', 'Archive')).toMatchObject({ key: '.exe', kind: 'ext' })
    expect(iconKey(e('sub', true), 'C:\\a.zip', 'Archive')).toMatchObject({ key: 'dir' })
  })
})

describe('quick filter and search', () => {
  const names = (re: RegExp | null, list: string[]): string[] => list.filter((n) => re?.test(n))
  const files = ['Report 2026.pdf', 'report.txt', 'notes.md', 'readme.TXT', 'deport.log']

  it('filters by substring, or by whole-name mask with wildcards', () => {
    expect(names(quickPattern('port', 'filter'), files)).toEqual(['Report 2026.pdf', 'report.txt', 'deport.log'])
    expect(names(quickPattern('*.txt', 'filter'), files)).toEqual(['report.txt', 'readme.TXT'])
    expect(names(quickPattern('*.md;*.log', 'filter'), files)).toEqual(['notes.md', 'deport.log'])
    expect(names(quickPattern('re?ort*', 'filter'), files)).toEqual(['Report 2026.pdf', 'report.txt'])
    expect(names(quickPattern('t 2', 'filter'), files)).toEqual(['Report 2026.pdf']) // spaces are literal
    expect(quickPattern('', 'filter')).toBeNull()
  })

  it('searches by prefix, anywhere with a leading *', () => {
    expect(names(quickPattern('re', 'search'), files)).toEqual(['Report 2026.pdf', 'report.txt', 'readme.TXT'])
    expect(names(quickPattern('*port', 'search'), files)).toEqual(['Report 2026.pdf', 'report.txt', 'deport.log'])
    expect(names(quickPattern('(', 'search'), ['(a)', 'b'])).toEqual(['(a)'])
  })

  it('starts a search from Alt+character, not AltGr, the numpad or Alt+F-keys', () => {
    const k = (key: string, code: string, mods: Partial<Record<'altKey' | 'ctrlKey' | 'shiftKey' | 'metaKey', boolean>> = {}) => ({
      key,
      code,
      altKey: true,
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
      ...mods,
    })
    expect(altSearchChar(k('r', 'KeyR'))).toBe('r')
    expect(altSearchChar(k('R', 'KeyR', { shiftKey: true }))).toBe('R')
    expect(altSearchChar(k('.', 'Period'))).toBe('.')
    expect(altSearchChar(k('@', 'Digit2', { ctrlKey: true }))).toBeNull() // AltGr
    expect(altSearchChar(k('1', 'Numpad1'))).toBeNull()
    expect(altSearchChar(k('F7', 'F7'))).toBeNull()
    expect(altSearchChar(k('r', 'KeyR', { altKey: false }))).toBeNull()
  })

  it('finds the next and previous match, wrapping and skipping ..', () => {
    const list = [UP, ...['a1', 'b', 'a2', 'c', 'a3'].map((n) => e(n))]
    const re = quickPattern('a', 'search')!
    expect(findMatch(list, re, 0, 1)).toBe(1)
    expect(findMatch(list, re, 2, 1)).toBe(3)
    expect(findMatch(list, re, 6, 1)).toBe(1) // wraps
    expect(findMatch(list, re, 2, -1)).toBe(1)
    expect(findMatch(list, re, 0, -1)).toBe(5) // wraps backwards past ..
    expect(findMatch(list, quickPattern('zz', 'search')!, 0, 1)).toBe(-1)
  })
})

describe('indexRange (Shift+click)', () => {
  it('spans both ends in either direction', () => {
    expect(indexRange(2, 5)).toEqual([2, 3, 4, 5])
    expect(indexRange(5, 2)).toEqual([2, 3, 4, 5])
    expect(indexRange(3, 3)).toEqual([3])
    expect(indexRange(-1, 1)).toEqual([0, 1])
  })
})

describe('jobs', () => {
  const job = (state: string, extra: object = {}) =>
    ({ id: 1, name: 'x', command: '', state, percent: -1, status: null, errors: 0, error: null, started: 0, ended: 0, ...extra }) as const

  it('classifies job states', () => {
    expect(isJobActive('Running')).toBe(true)
    expect(isJobActive('Stopping')).toBe(true)
    expect(isJobActive('Completed')).toBe(false)
    expect(jobStatus(job('Running', { percent: 42 }))).toEqual({ label: '42%', tone: 'running' })
    expect(jobStatus(job('Completed', { errors: 2 }))).toEqual({ label: '2 errors', tone: 'warn' })
    expect(jobStatus(job('Stopped')).label).toBe('Cancelled')
  })

  it('formats durations and job commands', () => {
    expect(formatDuration(4200)).toBe('4s')
    expect(formatDuration(125000)).toBe('2m 05s')
    expect(formatDuration(3780000)).toBe('1h 03m')
    expect(jobCmd('Copy', '$selPaths', "D:\\it's")).toBe("Start-PcJob Copy $selPaths 'D:\\it''s'")
    expect(jobCmd('Recycle', "'a.txt'")).toBe("Start-PcJob Recycle 'a.txt'")
    expect(jobCmd('Move', "'a.txt'", 'D:\\x', true)).toBe("Start-PcJob Move 'a.txt' 'D:\\x' -Force")
  })
})

describe('icons', () => {
  it('shares icons by extension, keeps own icons per file', () => {
    expect(iconKey(e('Report.PDF'), 'C:\\x', 'FileSystem')).toEqual({ key: '.pdf', path: 'C:\\x\\Report.PDF', kind: 'ext' })
    expect(iconKey(e('README'), 'C:\\x', 'FileSystem')?.key).toBe('noext')
    expect(iconKey(e('Tool.exe'), 'C:\\x', 'FileSystem')).toEqual({ key: 'c:\\x\\tool.exe', path: 'C:\\x\\Tool.exe', kind: 'path' })
    expect(iconKey(e('d', true), 'C:\\x', 'FileSystem')?.kind).toBe('dir')
    expect(iconKey(e('Desktop', true, 0, 0, 'r'), 'C:\\u', 'FileSystem')?.key).toBe('c:\\u\\desktop')
    expect(iconKey(e('Software', true), 'HKCU:\\', 'Registry')?.kind).toBe('dir')
    expect(iconKey(e('value'), 'Env:\\', 'Environment')).toBeNull()
  })
})

describe('layout & config', () => {
  it('derives row height and columns from the font size', () => {
    expect(listMetrics(13, true).row).toBe(21)
    expect(listMetrics(9, false).row).toBe(18)
    expect(listMetrics(13, true).columns.startsWith('16px ')).toBe(true)
    expect(listMetrics(13, false).columns.startsWith('minmax')).toBe(true)
  })

  it('builds font stacks', () => {
    expect(fontStack('', 'monospace')).toBe('monospace')
    expect(fontStack('Fira Code', 'monospace')).toBe('"Fira Code", monospace')
    expect(fontStack("'X'", 'serif')).toBe("'X', serif")
  })

  it('migrates fontSize and clamps font settings', () => {
    const c = mergeConfig({ fontSize: 15, listFontSize: 99, terminalLineHeight: Number.NaN } as never)
    expect(c.terminalFontSize).toBe(15)
    expect(c.listFontSize).toBe(24)
    expect(c.terminalLineHeight).toBe(1)
  })
})

const e = (n: string, d = false, s = 0, m = 0, a = ''): Entry => ({ n, d, s, m, a })

describe('entries', () => {
  it('sorts directories first, natural order', () => {
    const r = sortEntries([e('b10.txt'), e('B2.txt'), e('zdir', true), e('adir', true)], { key: 'name', desc: false }, true)
    expect(r.map((x) => x.n)).toEqual(['adir', 'zdir', 'B2.txt', 'b10.txt'])
  })

  it('sorts by size descending, keeping dirs on top', () => {
    const r = sortEntries([e('a', false, 1), e('b', false, 3), e('d', true)], { key: 'size', desc: true }, true)
    expect(r.map((x) => x.n)).toEqual(['d', 'b', 'a'])
  })

  it('sorts folders by the size their listing gave (a plugin drive), still above files', () => {
    const items = [e('a', true, 5), e('b', true, 9), e('c', true, -1), e('f', false, 100)]
    expect(sortEntries(items, { key: 'size', desc: true }, true).map((x) => x.n)).toEqual(['b', 'a', 'c', 'f'])
    expect(sortEntries(items, { key: 'size', desc: false }, true).map((x) => x.n)).toEqual(['c', 'a', 'b', 'f'])
  })

  it('sorts a new column ascending and reverses the same column', () => {
    const name = { key: 'name', desc: false } as const
    expect(nextSort(name, 'size')).toEqual({ key: 'size', desc: false })
    expect(nextSort(name, 'time')).toEqual({ key: 'time', desc: false })
    expect(nextSort(name, 'name')).toEqual({ key: 'name', desc: true })
    expect(nextSort({ key: 'name', desc: true }, 'name')).toEqual({ key: 'name', desc: false })
  })

  it('keeps folders above files in every order', () => {
    const items = [e('b.txt', false, 5, 2), e('a.log', false, 9, 1), e('zdir', true, 0, 3), e('adir', true, 0, 0)]
    for (const key of ['name', 'ext', 'size', 'time'] as const)
      for (const desc of [false, true]) {
        const r = sortEntries(items, { key, desc }, true)
        expect(r.slice(0, 2).every((x) => x.d)).toBe(true)
      }
    expect(sortEntries(items, { key: 'name', desc: true }, true).map((x) => x.n)).toEqual(['zdir', 'adir', 'b.txt', 'a.log'])
    expect(sortEntries(items, { key: 'size', desc: false }, true).map((x) => x.n)).toEqual(['adir', 'zdir', 'b.txt', 'a.log'])
  })

  it('reads saved folders and sort orders from session.json, ignoring bad values', () => {
    expect(parseLastPaths({ left: 'C:\\', right: 'D:\\x', leftSort: { key: 'size', desc: true }, rightSort: { key: 'bogus' } })).toEqual({
      left: 'C:\\',
      right: 'D:\\x',
      leftSort: { key: 'size', desc: true },
      rightSort: undefined,
    })
    expect(parseLastPaths({ left: 'C:\\', right: 'D:\\' })).toMatchObject({ leftSort: undefined, rightSort: undefined }) // older file
    expect(parseLastPaths(null)).toEqual({ left: '', right: '', leftSort: undefined, rightSort: undefined })
    expect(parseSort({ key: 'time', desc: 'yes' })).toEqual({ key: 'time', desc: false })
    // Each panel's view: the PowerShell format view or the normal columns.
    expect(parseLastPaths({ left: 'C:\\', right: 'Env:\\', rightView: 'format', leftView: 'table' })).toMatchObject({
      leftView: undefined,
      rightView: 'format',
    })
  })

  it('hides hidden entries when asked', () => {
    expect(sortEntries([e('x', false, 0, 0, 'h'), e('y')], { key: 'name', desc: false }, false)).toHaveLength(1)
  })

  it('splits extensions like TC', () => {
    expect(splitExt(e('a.tar.gz'))).toEqual(['a.tar', 'gz'])
    expect(splitExt(e('.gitignore'))).toEqual(['.gitignore', ''])
    expect(splitExt(e('dir.x', true))).toEqual(['dir.x', ''])
  })

  it('joins provider paths', () => {
    expect(joinPath('C:\\', 'x')).toBe('C:\\x')
    expect(joinPath('HKCU:\\Software', 'X')).toBe('HKCU:\\Software\\X')
    expect(samePath('C:\\Users\\', 'c:\\users')).toBe(true)
  })

  it('matches select masks', () => {
    const re = maskToRegExp('*.txt;*.MD a?c')
    expect(['x.txt', 'README.md', 'abc'].every((n) => re.test(n))).toBe(true)
    expect(re.test('x.txt.bak')).toBe(false)
  })

  it('formats sizes', () => {
    expect(formatSize(-1)).toBe('')
    expect(formatSize(512)).toBe('512')
    expect(formatSize(1536)).toBe('1.5 k')
  })
})

describe('ps', () => {
  it('quotes single and typographic quotes', () => {
    expect(q("it's")).toBe("'it''s'")
    expect(q('a\u2019b')).toBe("'a\u2019\u2019b'")
  })

  it('spells out small selections, uses $selPaths for large ones', () => {
    expect(pathsArg(['a', 'b'], ['C:\\a', 'C:\\b'], true)).toBe("'a','b'")
    expect(pathsArg(['a'], ['C:\\a'], false)).toBe("'C:\\a'")
    expect(pathsArg(['1', '2', '3', '4'], ['1', '2', '3', '4'], true)).toBe('$selPaths')
  })

  it('builds commands', () => {
    // Files and folders: the bridge's cmdlets, which ask before overwriting unless -Force.
    expect(copyCmd("'a'", 'D:\\x')).toBe("Copy-PcItem -LiteralPath 'a' -Destination 'D:\\x'")
    expect(copyCmd("'a'", 'D:\\x', true)).toBe("Copy-PcItem -LiteralPath 'a' -Destination 'D:\\x' -Force")
    expect(moveCmd('$selPaths', 'D:\\x')).toBe("Move-PcItem -LiteralPath $selPaths -Destination 'D:\\x'")
    expect(moveCmd("'a'", 'D:\\x', true)).toBe("Move-PcItem -LiteralPath 'a' -Destination 'D:\\x' -Force")
    // Other providers (registry…): PowerShell's own cmdlets.
    expect(copyCmd("'a'", 'HKCU:\\x', false, false)).toBe("Copy-Item -LiteralPath 'a' -Destination 'HKCU:\\x' -Recurse")
    expect(copyCmd("'a'", 'HKCU:\\x', true, false)).toBe("Copy-Item -LiteralPath 'a' -Destination 'HKCU:\\x' -Recurse -Force")
    expect(moveCmd("'a'", 'HKCU:\\x', false, false)).toBe("Move-Item -LiteralPath 'a' -Destination 'HKCU:\\x'")
    expect(deleteCmd("'a'", false, true)).toBe("Remove-ItemToRecycleBin -LiteralPath 'a'")
    expect(deleteCmd("'a'", false, false)).toBe("Remove-Item -LiteralPath 'a' -Recurse -Force")
    expect(openCmd('tool.EXE')).toEqual({ script: "& '.\\tool.EXE'", terminal: true })
    expect(openCmd('doc.pdf').terminal).toBe(false)
    expect(openCmd('run.ps1', 'C:\\x').script).toBe("& 'C:\\x\\run.ps1'")
    expect(openCmd('doc.pdf', 'C:\\').script).toBe("Invoke-Item -LiteralPath 'C:\\doc.pdf'")
    expect(editCmd('code {path}', 'C:\\a b')).toBe("code 'C:\\a b'")
    expect(editCmd('vim', 'x')).toBe("vim 'x'")
    expect(cmdLineToken('plain.txt')).toBe('plain.txt')
    expect(cmdLineToken('a b.txt')).toBe("'a b.txt'")
  })
})

describe('keys', () => {
  const k = (key: string, code: string, mods: Partial<{ ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({
    key,
    code,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  })

  it('normalises chords', () => {
    expect(chord(k('F6', 'F6', { shiftKey: true }))).toBe('Shift+F6')
    expect(chord(k('ArrowLeft', 'ArrowLeft', { ctrlKey: true }))).toBe('Ctrl+Left')
    expect(chord(k('+', 'NumpadAdd'))).toBe('Num+')
    expect(chord(k('a', 'KeyA', { ctrlKey: true }))).toBe('Ctrl+A')
    expect(chord(k('A', 'KeyA', { shiftKey: true }))).toBe('A')
    expect(chord(k('Control', 'ControlLeft', { ctrlKey: true }))).toBe('')
  })

  it('detects printable keys for the command line', () => {
    expect(printable(k('a', 'KeyA'))).toBe('a')
    expect(printable(k(' ', 'Space'))).toBeNull()
    expect(printable(k('+', 'NumpadAdd'))).toBeNull()
    expect(printable(k('+', 'Equal', { shiftKey: true }))).toBe('+')
    // + - * on the main keyboard are chords of their own, apart from Num+ Num- Num*.
    expect(chord(k('+', 'Equal', { shiftKey: true }))).toBe('+')
    expect(chord(k('*', 'Digit8', { shiftKey: true }))).toBe('*')
    expect(chord(k('+', 'NumpadAdd'))).toBe('Num+')
    expect(normalizeChord('-')).toBe('-')
    expect(defaultKeymap().get('+')).toBe('selectMask')
    expect(defaultKeymap().get('-')).toBe('deselectMask')
    expect(defaultKeymap().get('*')).toBe('invertSelection')
    expect(printable(k('c', 'KeyC', { ctrlKey: true }))).toBeNull()
  })

  it('normalizes chords from keys.ps1 to the form chord() produces', () => {
    expect(normalizeChord('ctrl+q')).toBe('Ctrl+Q')
    expect(normalizeChord('shift+ctrl+f5')).toBe('Ctrl+Shift+F5')
    expect(normalizeChord('Alt+Shift+Del')).toBe('Alt+Shift+Del')
    expect(normalizeChord('ctrl+num+')).toBe('Ctrl+Num+')
    expect(normalizeChord('Ctrl+\\')).toBe('Ctrl+\\')
    expect(normalizeChord('esc')).toBe('Esc')
    expect(normalizeChord('Shift+F12')).toBe(chord({ key: 'F12', code: 'F12', ctrlKey: false, altKey: false, shiftKey: true }))
    expect(normalizeChord('Ctrl+Banana')).toBeNull()
    expect(normalizeChord('F25')).toBeNull()
  })

  it('builds the keymap from keys.ps1: actions, PowerShell, titles, last one wins', () => {
    const km = keymapFromDef([
      { chord: 'F3', action: 'view' },
      { chord: 'shift+f12', script: 'Get-FileHash $selPaths', title: 'Hash' },
      { chord: 'F3', action: 'edit' },
      { chord: 'Hyper+X', action: 'copy' },
    ])
    expect(km.map.get('F3')).toBe('edit')
    expect(km.map.get('Shift+F12')).toBe('ps:0')
    expect(km.scripts[0].script).toBe('Get-FileHash $selPaths')
    expect(km.titles.get('Shift+F12')).toBe('Hash')
    expect(km.errors).toEqual(["'Hyper+X' is not a key chord"])
    expect(keyHints(new Map([['F8', 'delete'], ['Del', 'delete']])).get('delete')).toBe('F8')
    expect(defaultKeymap().get('F5')).toBe('copy')
  })

  it('Remove-PcKey unbinds a chord in any spelling; a later Set-PcKey binds it again', () => {
    const km = keymapFromDef([
      { chord: 'Shift+F12', script: 'x', title: 'X' },
      { chord: 'F7', action: 'mkdir' },
      { chord: 'shift+f12', remove: true },
      { chord: 'f7', remove: true },
      { chord: 'F7', action: 'find' },
    ])
    expect(km.map.has('Shift+F12')).toBe(false)
    expect(km.titles.has('Shift+F12')).toBe(false)
    expect(km.map.get('F7')).toBe('find')
  })

  it('keeps -InTerminal per chord: a later binding without it, or Remove-PcKey, drops it', () => {
    const km = keymapFromDef([
      { chord: 'ctrl+d', action: 'hotlist', inTerminal: true },
      { chord: 'Ctrl+U', action: 'swapPanels', inTerminal: true },
      { chord: 'Alt+F1', action: 'drivesLeft', inTerminal: true },
      { chord: 'Ctrl+Shift+G', script: 'git status', inTerminal: true },
      { chord: 'Ctrl+U', action: 'swapPanels' },
      { chord: 'Alt+F1', remove: true },
      { chord: 'F5', action: 'copy' },
    ])
    expect([...km.inTerminal].sort()).toEqual(['Ctrl+D', 'Ctrl+Shift+G'])
    expect(km.map.get('Ctrl+U')).toBe('swapPanels')
  })

  it('resolves -InTerminal of scoped keys in their context only', () => {
    const km = keymapFromDef([
      { chord: 'Ctrl+D', action: 'hotlist', inTerminal: true },
      { chord: 'Ctrl+D', action: 'find', scope: { provider: ['Registry'], path: [] } },
      { chord: 'Ctrl+K', action: 'reread', inTerminal: true, scope: { provider: ['Registry'], path: [] } },
    ])
    const fs = keymapFor(km, { provider: 'FileSystem', path: 'C:\\' })
    expect([...fs.inTerminal].sort()).toEqual(['Ctrl+D'])
    const reg = keymapFor(km, { provider: 'Registry', path: 'HKCU:\\' })
    expect(reg.map.get('Ctrl+D')).toBe('find')
    expect([...reg.inTerminal].sort()).toEqual(['Ctrl+K'])
  })

  it('decides what a key does in the terminal: fixed keys, session/agent actions, -InTerminal keys', () => {
    const map = new Map([
      ['Ctrl+O', 'toggleTerminal'],
      ['Ctrl+N', 'newSession'],
      ['Ctrl+D', 'hotlist'],
      ['Ctrl+Up', 'cursorUp'],
      ['Ctrl+R', 'reread'],
      ['F5', 'copy'],
    ])
    const inTerminal = new Set(['Ctrl+D', 'Ctrl+Up', 'Ctrl+Q'])
    expect(terminalKeyAction('Ctrl+O', map, inTerminal)).toBe('toggleTerminal')
    expect(terminalKeyAction('Ctrl+Shift+P', map, inTerminal)).toBe('commandPalette')
    expect(terminalKeyAction('Ctrl+N', map, inTerminal)).toBe('newSession')
    expect(terminalKeyAction('Ctrl+D', map, inTerminal)).toBe('hotlist')
    expect(terminalKeyAction('Ctrl+Up', map, inTerminal)).toBe('cursorUp')
    expect(terminalKeyAction('Ctrl+R', map, inTerminal)).toBeUndefined() // PSReadLine's history search
    expect(terminalKeyAction('F5', map, inTerminal)).toBeUndefined()
    expect(terminalKeyAction('Ctrl+Q', map, inTerminal)).toBeUndefined() // marked but unbound
    expect(terminalKeyAction('A', map, inTerminal)).toBeUndefined()
  })

  it('the built-in -InTerminal keys are bound and leave PSReadLine its keys', () => {
    const km = defaultBaseKeymap()
    for (const c of DEFAULT_IN_TERMINAL) expect(km.map.has(c), c).toBe(true)
    for (const c of ['Ctrl+R', 'Ctrl+S', 'Ctrl+A', 'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Left', 'Ctrl+Right', 'Ctrl+Enter', 'Ctrl+H', 'F1', 'F2', 'F3', 'F7', 'F8', 'Alt+F7', 'Tab', 'Esc', 'Enter']) {
      expect(km.inTerminal.has(c), c).toBe(false)
    }
    expect(km.map.get('Ctrl+Tab')).toBe('focusNext')
    expect(km.map.get('Ctrl+Shift+Tab')).toBe('focusPrev')
  })

  it('binds agent prompts (Set-PcKey -Prompt) like scriptblocks, keeping -Edit', () => {
    const km = keymapFromDef([
      { chord: 'Ctrl+Alt+Q', prompt: 'Summarize the selection', edit: false, title: 'Summarize' },
      { chord: 'Ctrl+Alt+E', prompt: 'Rename these: ', edit: true },
    ])
    expect(km.map.get('Ctrl+Alt+Q')).toBe('ps:0')
    expect(km.scripts[0]).toEqual({ prompt: 'Summarize the selection', edit: false, title: 'Summarize' })
    expect(km.scripts[1]).toMatchObject({ prompt: 'Rename these: ', edit: true })
    expect(km.titles.get('Ctrl+Alt+Q')).toBe('Summarize')
  })

  it('labels keys without a title in the palette', () => {
    expect(bindingLabel({ script: 'x', title: 'Hash' }, 'F9')).toBe('Hash')
    expect(bindingLabel({ script: 'x' }, 'F9')).toBe('PowerShell on F9')
    expect(bindingLabel({ prompt: 'Summarize\nthe selection' }, 'F9')).toBe('Agent: Summarize the selection')
    expect(bindingLabel({ prompt: 'a'.repeat(80) }, 'F9')).toBe(`Agent: ${'a'.repeat(59)}…`)
    expect(bindingLabel(undefined, 'F9')).toBe('PowerShell on F9')
  })
})

describe('item context menu', () => {
  const f = (n: string): Entry => ({ n, d: false, s: 1, m: 0, a: '' })
  const d = (n: string): Entry => ({ n, d: true, s: -1, m: 0, a: '' })
  const defs: PcMenuItem[] = [
    { separator: true },
    { title: 'Open', action: 'open', target: 'all', ext: [] },
    { separator: true },
    { title: 'Extract', script: 'x', target: 'file', ext: ['zip', '7z'] },
    { separator: true },
    { title: 'Size', action: 'toggleSelectSize', target: 'dir', ext: [] },
    { title: 'View', action: 'view', target: 'file', ext: [] },
    { separator: true },
  ]
  const titles = (targets: Entry[]): (string | null | undefined)[] => menuFor(defs, targets).map((m) => (m.separator ? '-' : m.title))

  it('keeps entries matching every target and tidies separators', () => {
    expect(titles([f('a.ZIP')])).toEqual(['Open', '-', 'Extract', '-', 'View'])
    expect(titles([d('src')])).toEqual(['Open', '-', 'Size'])
    expect(titles([f('a.zip'), f('b.7z')])).toEqual(['Open', '-', 'Extract', '-', 'View'])
    expect(titles([f('a.zip'), f('b.txt')])).toEqual(['Open', '-', 'View'])
    expect(titles([f('a.zip'), d('src')])).toEqual(['Open'])
    expect(titles([])).toEqual([])
  })

  it('groups -Menu entries into a submenu where its first applying entry is', () => {
    const img = ['jpg', 'png']
    const nested: PcMenuItem[] = [
      { title: 'Open', action: 'open', target: 'all', ext: [] },
      { separator: true },
      { separator: true, menu: 'Resize' },
      { title: 'Only zip', script: 'z', target: 'file', ext: ['zip'], menu: 'Resize' },
      { title: '50 %', script: 'r50', target: 'file', ext: img, menu: 'Resize' },
      { title: 'View', action: 'view', target: 'file', ext: [] },
      { separator: true, menu: 'Resize' },
      { title: 'Max 1920', script: 'r1920', target: 'file', ext: img, menu: 'resize' },
      { separator: true, menu: 'Resize' },
      { title: 'Light', script: 'q85', target: 'file', ext: ['jpg'], menu: 'Reduce size' },
      { separator: true },
      { title: 'Properties', action: 'properties', target: 'all', ext: [] },
    ]
    const tree = (targets: Entry[]): unknown[] =>
      menuFor(nested, targets).map((m) => (m.separator ? '-' : m.children ? { [m.title ?? '']: m.children.map((c) => (c.separator ? '-' : c.title)) } : m.title))
    expect(tree([f('a.jpg')])).toEqual(['Open', '-', { Resize: ['50 %', '-', 'Max 1920'] }, 'View', { 'Reduce size': ['Light'] }, '-', 'Properties'])
    // The submenu's title is the first entry's; it moves to where its first applying entry is.
    expect(tree([f('a.zip')])).toEqual(['Open', '-', { Resize: ['Only zip'] }, 'View', '-', 'Properties'])
    expect(tree([f('a.png'), f('b.jpg')])).toEqual(['Open', '-', { Resize: ['50 %', '-', 'Max 1920'] }, 'View', '-', 'Properties'])
    expect(tree([d('src')])).toEqual(['Open', '-', 'Properties'])
  })

  it('lets a scoped entry hide the unscoped one of its title in the same submenu only', () => {
    const scope = { provider: ['FileSystem'], path: [] }
    const nested: PcMenuItem[] = [
      { title: 'Go', script: 'top', target: 'all', ext: [] },
      { title: 'Go', script: 'sub', target: 'all', ext: [], menu: 'More' },
      { title: 'Go', script: 'mine', target: 'all', ext: [], menu: 'More', scope },
    ]
    const ctx = { provider: 'FileSystem', path: 'C:\\x', tags: [] }
    const out = menuFor(nested, [f('a.txt')], ctx)
    expect(out.map((m) => m.script ?? m.title)).toEqual(['top', 'More'])
    expect(out[1].children?.map((c) => c.script)).toEqual(['mine'])
  })
})

describe('keys.ps1 creation', () => {
  it('writes the overlay template without legacy settings', () => {
    expect(buildUserKeys({})).toBe(USER_KEYS_TEMPLATE)
    expect(USER_KEYS_TEMPLATE.split('\n').every((l) => l === '' || l.startsWith('#'))).toBe(true)
  })

  it('carries over config.json keys and commands as overlay lines', () => {
    const out = buildUserKeys({
      keys: { F3: '', 'Ctrl+\\': 'cmd:hash', 'Ctrl+Q': 'cmd:zip' },
      commands: [
        { name: 'zip', script: 'old' },
        { name: 'hash', title: "It's a hash", script: 'Get-FileHash $selPaths', kind: 'silent' },
      ],
    })
    expect(out.startsWith(USER_KEYS_TEMPLATE)).toBe(true)
    expect(out).toContain("Remove-PcKey 'F3'")
    expect(out).toContain("Add-PcCommand 'hash' -Title 'It''s a hash' -Silent {\n    Get-FileHash $selPaths\n}")
    expect(out).toContain("Set-PcKey 'Ctrl+\\' 'hash'")
    expect(out).toContain("Set-PcKey 'Ctrl+Q' 'zip'")
    expect(out.match(/Add-PcCommand 'zip'/g)).toBeNull() // the default zip stays, not replaced by the old one
  })

  it('recognizes full copies of the old default, not the overlay', () => {
    const old = "# This file is yours: %APPDATA%\\pwshCommander\\keys.ps1 was copied from the app's default on first start.\nSet-PcKey F3 view\n"
    expect(isOldFullCopy(old)).toBe(true)
    expect(isOldFullCopy(USER_KEYS_TEMPLATE)).toBe(false)
    expect(isOldFullCopy(buildUserKeys({ keys: { F3: 'edit' } }))).toBe(false)
  })
})

describe('cursor model (panels and the list popup)', () => {
  // A panel: ".." first (not selectable), selection by name.
  const names = ['..', 'a', 'b', 'c', 'd']
  const panel = (cursor: number, selected: string[] = []): CursorModel<string> => ({
    count: names.length,
    cursor,
    selected: new Set(selected),
    key: (i) => (i > 0 && i < names.length ? names[i] : undefined),
  })
  // The list popup: selection by index.
  const list = (count: number, cursor: number, selected: number[] = []): CursorModel<number> => ({
    count,
    cursor,
    selected: new Set(selected),
    key: (i) => (i >= 0 && i < count ? i : undefined),
  })

  it('moves and clamps the cursor', () => {
    expect(moveTarget('cursorUp', 3, 10, 4)).toBe(2)
    expect(moveTarget('cursorDown', 3, 10, 4)).toBe(4)
    expect(moveTarget('pageUp', 3, 10, 4)).toBe(-1)
    expect(moveTarget('pageDown', 3, 10, 4)).toBe(7)
    expect(moveTarget('home', 3, 10, 4)).toBe(0)
    expect(moveTarget('end', 3, 10, 4)).toBe(9)
    expect(clampCursor(-1, 10)).toBe(0)
    expect(clampCursor(12, 10)).toBe(9)
    expect(clampCursor(5, 0)).toBe(0)
  })

  it('toggles an item, never ".." or a missing one', () => {
    expect([...toggleAt(panel(1), 2)!]).toEqual(['b'])
    expect([...toggleAt(panel(1, ['b']), 2)!]).toEqual([])
    expect(toggleAt(panel(0), 0)).toBeNull()
    expect(toggleAt(panel(0), 9)).toBeNull()
    expect([...toggleAt(list(3, 0, [1]), 2)!]).toEqual([1, 2])
    expect(toggleAt(list(3, 0), 3)).toBeNull()
  })

  it('adds ranges in either direction, skipping ".." and stopping at the end', () => {
    expect([...selectRange(panel(0), 0, 2)].sort()).toEqual(['a', 'b'])
    expect([...selectRange(panel(4, ['a']), 4, 3)].sort()).toEqual(['a', 'c', 'd'])
    expect([...selectRange(list(4, 1), 1, 99)]).toEqual([1, 2, 3])
    expect([...selectRange(list(0, 0), 0, 3)]).toEqual([])
  })

  it('selects to an index (Shift+Home/End/PgUp/PgDn) and moves the cursor there', () => {
    expect(selectTo(panel(2), 99)).toEqual({ cursor: 4, selected: new Set(['b', 'c', 'd']) })
    expect(selectTo(panel(2), -5)).toEqual({ cursor: 0, selected: new Set(['a', 'b']) })
    expect(selectTo(list(5, 3, [0]), 1)).toEqual({ cursor: 1, selected: new Set([0, 1, 2, 3]) })
    expect(selectTo(list(0, 0), 3)).toBeNull()
  })

  it('selects all and inverts, ".." never', () => {
    expect([...allKeys(panel(0))]).toEqual(['a', 'b', 'c', 'd'])
    expect([...invertSelection(panel(0, ['a', 'c']))]).toEqual(['b', 'd'])
    expect([...allKeys(list(3, 0))]).toEqual([0, 1, 2])
    expect([...invertSelection(list(3, 0, [1]))]).toEqual([0, 2])
  })
})

describe('drive menu', () => {
  const c = { name: 'C', path: 'C:\\' }
  it('keys paths by drive name', () => {
    expect(driveKey('C:\\Windows')).toBe('c')
    expect(driveKey('HKCU:\\Software')).toBe('hkcu')
    expect(driveKey('Network:\\srv')).toBe('network')
    expect(driveKey('\\\\srv\\share')).toBe('')
  })
  it('goes where the other panel is when it is on the same drive', () => {
    const last = new Map([['c', 'C:\\Temp']])
    expect(driveCandidates(c, 'c:\\Users\\me', last)).toEqual(['c:\\Users\\me', 'C:\\'])
  })
  it('else goes to the last folder visited on the drive, then the root', () => {
    expect(driveCandidates(c, 'D:\\x', new Map([['c', 'C:\\Temp']]))).toEqual(['C:\\Temp', 'C:\\'])
    expect(driveCandidates(c, 'D:\\x', new Map())).toEqual(['C:\\'])
    expect(driveCandidates(c, 'C:\\', new Map())).toEqual(['C:\\'])
  })
})

describe('dialog accelerators', () => {
  const k = (key: string, mods: Partial<{ altKey: boolean; ctrlKey: boolean; code: string }> = {}) => ({
    key,
    code: mods.code ?? `Key${key.toUpperCase()}`,
    altKey: mods.altKey ?? true,
    ctrlKey: mods.ctrlKey ?? false,
    shiftKey: false,
  })
  it('splits a label at & or at the given key', () => {
    expect(mnemonic('Find &text')).toEqual({ before: 'Find ', ch: 't', after: 'ext', key: 't' })
    expect(mnemonic('Find files &NOT containing')).toMatchObject({ before: 'Find files ', ch: 'N', key: 'n' })
    expect(mnemonic('A && &B')).toEqual({ before: 'A & ', ch: 'B', after: '', key: 'b' })
    expect(mnemonic('Overwrite existing', 'o')).toEqual({ before: '', ch: 'O', after: 'verwrite existing', key: 'o' })
    expect(mnemonic('Replace existing entries without asking', 'o')).toMatchObject({ before: 'Replace existing entries with', ch: 'o' })
    expect(mnemonic('Plain')).toEqual({ before: 'Plain', ch: '', after: '', key: '' })
  })
  it('reads Alt+<letter>, not Ctrl+Alt (AltGr) or plain keys', () => {
    expect(accelKey(k('t'))).toBe('t')
    expect(accelKey(k('T'))).toBe('t')
    expect(accelKey(k('t', { altKey: false }))).toBeNull()
    expect(accelKey(k('t', { ctrlKey: true }))).toBeNull()
    expect(accelKey(k('†', { code: 'KeyT' }))).toBe('t')
    expect(accelKey(k('Enter', { code: 'Enter' }))).toBeNull()
  })
})

import { emptyHistory, focusAfter, HISTORY_LIMIT, historyEntries, moveTo, stepIndex, visit, without } from './history'
import { parseHistory } from '@shared/ipc'

describe('folder history (Alt+Left / Alt+Right)', () => {
  const h3 = visit(visit(visit(emptyHistory(), 'C:\\'), 'C:\\a'), 'C:\\a\\b')

  it('records visits, ignoring the current folder again', () => {
    expect(h3).toEqual({ paths: ['C:\\', 'C:\\a', 'C:\\a\\b'], index: 2 })
    expect(visit(h3, 'c:\\A\\B\\')).toEqual({ paths: ['C:\\', 'C:\\a', 'c:\\A\\B\\'], index: 2 })
    expect(visit(h3, '')).toBe(h3)
  })

  it('steps back and forward, and a new visit drops the forward part', () => {
    expect(stepIndex(h3, -1)).toBe(1)
    expect(stepIndex(h3, 1)).toBeNull()
    expect(stepIndex(emptyHistory(), -1)).toBeNull()
    const back = moveTo(h3, 0, 'C:\\')
    expect(back.index).toBe(0)
    expect(stepIndex(back, -1)).toBeNull()
    expect(stepIndex(back, 1)).toBe(1)
    expect(visit(back, 'D:\\')).toEqual({ paths: ['C:\\', 'D:\\'], index: 1 })
  })

  it('keeps at most HISTORY_LIMIT entries', () => {
    let h = emptyHistory()
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) h = visit(h, `C:\\${i}`)
    expect(h.paths.length).toBe(HISTORY_LIMIT)
    expect(h.paths[0]).toBe('C:\\5')
    expect(h.index).toBe(HISTORY_LIMIT - 1)
  })

  it('drops entries that no longer list, never the current one', () => {
    expect(without(h3, 0)).toEqual({ paths: ['C:\\a', 'C:\\a\\b'], index: 1 })
    expect(without(h3, 2)).toBe(h3)
    expect(without(moveTo(h3, 0, 'C:\\'), 2)).toEqual({ paths: ['C:\\', 'C:\\a'], index: 0 })
  })

  it('focuses the child folder when going up', () => {
    expect(focusAfter('C:\\a\\b\\c', 'C:\\a')).toBe('b')
    expect(focusAfter('C:\\a\\b', 'c:\\')).toBe('a')
    expect(focusAfter('C:\\ab', 'C:\\a')).toBeUndefined()
    expect(focusAfter('C:\\a', 'C:\\a\\b')).toBeUndefined()
    expect(focusAfter('HKCU:\\Software\\x', 'HKCU:\\')).toBe('Software')
  })

  it('lists newest first, marking the current entry', () => {
    expect(historyEntries(moveTo(h3, 1, 'C:\\a'))).toEqual([
      { path: 'C:\\a\\b', index: 2, current: false },
      { path: 'C:\\a', index: 1, current: true },
      { path: 'C:\\', index: 0, current: false },
    ])
  })

  it('reads the saved history from session.json', () => {
    expect(parseHistory({ paths: ['C:\\', 7, '', 'D:\\'], index: 0 })).toEqual({ paths: ['C:\\', 'D:\\'], index: 0 })
    expect(parseHistory({ paths: ['C:\\', 'D:\\'] })).toEqual({ paths: ['C:\\', 'D:\\'], index: 1 })
    expect(parseHistory({ paths: ['C:\\'], index: 9 })).toEqual({ paths: ['C:\\'], index: 0 })
    expect(parseHistory({ paths: [] })).toBeUndefined()
    expect(parseHistory('x')).toBeUndefined()
    const many = Array.from({ length: 60 }, (_, i) => `C:\\${i}`)
    expect(parseHistory({ paths: many, index: 59 })).toEqual({ paths: many.slice(10), index: 49 })
    expect(parseLastPaths({ left: 'C:\\', right: 'D:\\', leftHistory: { paths: ['C:\\'], index: 0 } }).leftHistory).toEqual({
      paths: ['C:\\'],
      index: 0,
    })
  })
})

import { problemsFlash } from './keys'

describe('problemsFlash', () => {
  it('keeps the source an error names, else says keys.ps1', () => {
    expect(problemsFlash(['plugin Broken (entry.ps1): boom (line 2)'])).toBe('plugin Broken (entry.ps1): boom (line 2)')
    expect(problemsFlash(['keys.ps1: oops (line 1)', 'x'])).toBe('keys.ps1: oops (line 1) (+1 more, see the terminal)')
    expect(problemsFlash(["unknown action 'nope' (F5)"])).toBe("keys.ps1: unknown action 'nope' (F5)")
    expect(problemsFlash(['keys.ps1 (default): bad (line 3)'])).toBe('keys.ps1 (default): bad (line 3)')
  })
})

describe('mergeConfig disabledPlugins', () => {
  it('keeps disabledPlugins strings only', () => {
    expect(mergeConfig(null).disabledPlugins).toEqual([])
    expect(mergeConfig({ disabledPlugins: ['a', 3, null, 'b'] as unknown as string[] }).disabledPlugins).toEqual(['a', 'b'])
    expect(mergeConfig({ disabledPlugins: 'a' as unknown as string[] }).disabledPlugins).toEqual([])
  })
})

import { loadKeysCmd } from './ps'

describe('scoped keys, commands and menu entries', () => {
  const fs = (path: string): KeyContext => ({ provider: 'FileSystem', path })
  const reg: KeyContext = { provider: 'Registry', path: 'HKCU:\\Software' }
  const sc = (provider: string[], path: string[] = []): PcScope => ({ provider, path })

  it('matches providers by name and paths as wildcards over the folder or a folder above it', () => {
    expect(scopeMatches(undefined, reg)).toBe(true)
    expect(scopeMatches(sc(['registry']), reg)).toBe(true)
    expect(scopeMatches(sc(['FileSystem']), reg)).toBe(false)
    const od = sc([], ['C:\\Users\\me\\OneDrive'])
    expect(scopeMatches(od, fs('C:\\Users\\me\\OneDrive'))).toBe(true)
    expect(scopeMatches(od, fs('c:\\users\\ME\\onedrive\\Docs\\x'))).toBe(true)
    expect(scopeMatches(od, fs('C:\\Users\\me\\OneDrive2'))).toBe(false)
    expect(scopeMatches(od, fs('C:\\Users\\me'))).toBe(false)
    expect(scopeMatches(sc([], ['Bookmarks:\\']), { provider: 'PcScript', path: 'Bookmarks:\\Work' })).toBe(true)
    expect(scopeMatches(sc([], ['Bookmarks:\\']), { provider: 'PcScript', path: 'Bookmarks:\\' })).toBe(true)
    expect(scopeMatches(sc([], ['C:\\x\\*']), fs('C:\\x\\y\\z'))).toBe(true)
    expect(scopeMatches(sc([], ['C:\\x\\*']), fs('C:\\x'))).toBe(false)
    // A drive's root matches "Name:\*", as 'C:\' -like 'C:\*' does in PowerShell.
    expect(scopeMatches(sc([], ['C:\\*']), fs('C:\\'))).toBe(true)
    expect(scopeMatches(sc([], ['Proc:\\*']), { provider: 'PcScript', path: 'Proc:\\' })).toBe(true)
    expect(scopeMatches(sc([], ['\\\\srv\\share\\*']), fs('\\\\srv\\share'))).toBe(true)
    expect(scopeMatches(sc([], ['C:/a[1]/?']), fs('C:\\a[1]\\b\\c'))).toBe(true)
    expect(scopeMatches(sc([], ['C:\\']), fs('C:\\a'))).toBe(true)
    expect(scopeMatches(sc([], ['\\\\srv\\share']), fs('\\\\srv\\share\\d'))).toBe(true)
    expect(scopeMatches(sc([], ['*\\OneDrive*']), fs('D:\\OneDrive - Work\\a'))).toBe(true)
    // Both given: both must match.
    expect(scopeMatches(sc(['Registry'], ['C:\\']), fs('C:\\a'))).toBe(false)
    expect(scopeMatches(sc(['FileSystem'], ['C:\\']), fs('C:\\a'))).toBe(true)
  })

  it('needs every -Tag of a scope among the folder tags (API 1.7)', () => {
    const git = { provider: [], path: [], tag: ['git'] }
    expect(scopeMatches(git, { provider: 'FileSystem', path: 'C:\\repo', tags: ['git', 'git-status'] })).toBe(true)
    expect(scopeMatches(git, { provider: 'FileSystem', path: 'C:\\repo', tags: ['GIT'] })).toBe(true)
    expect(scopeMatches(git, { provider: 'FileSystem', path: 'C:\\other' })).toBe(false)
    expect(scopeMatches({ ...git, tag: ['git', 'git-status'] }, { provider: 'FileSystem', path: 'C:\\repo', tags: ['git'] })).toBe(false)
    expect(sameScope(git, { provider: [], path: [], tag: ['GIT'] })).toBe(true)
    expect(sameScope(git, undefined)).toBe(false)
    const ctx = keyContextOf({
      active: 'left',
      left: { provider: 'FileSystem', path: 'C:\\repo', tags: ['git'] },
      right: { provider: 'FileSystem', path: 'C:\\' },
      list: null,
    })
    expect(ctx.tags).toEqual(['git'])
  })

  it('treats a -Tag alone as a scope: keys and menu entries (with their separator) only in tagged folders', () => {
    const git: PcScope = { provider: [], path: [], tag: ['git'] }
    const km = keymapFromDef([{ chord: 'Ctrl+Shift+G', action: 'git-changes', scope: git }])
    expect(km.map.has('Ctrl+Shift+G')).toBe(false)
    const inRepo: KeyContext = { provider: 'FileSystem', path: 'C:\\repo', tags: ['git'] }
    expect(keymapFor(km, inRepo).map.get('Ctrl+Shift+G')).toBe('git-changes')
    expect(keymapFor(km, { provider: 'FileSystem', path: 'C:\\' }).map.has('Ctrl+Shift+G')).toBe(false)
    const defs: PcMenuItem[] = [
      { title: 'Open', action: 'open', target: 'all' },
      { separator: true, scope: git },
      { title: 'Stage', action: 'git-stage', target: 'all', scope: git },
      { separator: true },
      { title: 'Delete', action: 'delete', target: 'all' },
    ]
    const file = { n: 'a.txt', d: false, s: 1, m: 0 } as Entry
    expect(menuFor(defs, [file], inRepo).map((d) => d.title ?? '-')).toEqual(['Open', '-', 'Stage', '-', 'Delete'])
    expect(menuFor(defs, [file], { provider: 'FileSystem', path: 'C:\\' }).map((d) => d.title ?? '-')).toEqual(['Open', '-', 'Delete'])
  })

  it("takes the context from the active panel, or from the list popup's cursor item", () => {
    const left = { provider: 'FileSystem', path: 'C:\\a' }
    const right = { provider: 'Registry', path: 'HKCU:\\Software' }
    expect(keyContextOf({ active: 'right', left, right, list: null })).toEqual({ provider: 'Registry', path: 'HKCU:\\Software' })
    const list = { provider: 'PcScript', cursor: 1, items: [{ p: 'Demo:\\a' }, { p: 'Demo:\\sub\\b' }] }
    expect(keyContextOf({ active: 'left', left, right, list })).toEqual({ provider: 'PcScript', path: 'Demo:\\sub' })
    expect(keyContextOf({ active: 'left', left, right, list: { ...list, cursor: 0 } })).toEqual({ provider: 'PcScript', path: 'Demo:\\' })
    expect(keyContextOf({ active: 'left', left, right, list: { provider: '', cursor: 0, items: [] } })).toEqual({ provider: '', path: '' })
    expect(keyContextOf({ active: 'left', left, right, list: { provider: 'FileSystem', cursor: 0, items: [{ p: 'C:\\x.txt' }] } }).path).toBe('C:\\')
    // Items of other providers carry their PSPath: the context is the drive-qualified folder, as in a panel.
    const regItem = (p: string): KeyContext => keyContextOf({ active: 'left', left, right, list: { provider: 'Registry', cursor: 0, items: [{ p }] } })
    expect(regItem('Microsoft.PowerShell.Core\\Registry::HKEY_CURRENT_USER\\Software\\X')).toEqual({ provider: 'Registry', path: 'HKCU:\\Software' })
    expect(regItem('Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\X').path).toBe('HKLM:\\SOFTWARE')
    expect(regItem('Microsoft.PowerShell.Core\\Registry::HKEY_CLASSES_ROOT\\.txt').path).toBe('Registry::HKEY_CLASSES_ROOT')
    const one = (provider: string, p: string): string => keyContextOf({ active: 'left', left, right, list: { provider, cursor: 0, items: [{ p }] } }).path
    expect(one('Certificate', 'Microsoft.PowerShell.Security\\Certificate::CurrentUser\\My\\ABC')).toBe('Cert:\\CurrentUser\\My')
    expect(one('Environment', 'Microsoft.PowerShell.Core\\Environment::Path')).toBe('Env:\\')
    expect(scopeMatches(sc([], ['HKCU:\\Software']), regItem('Microsoft.PowerShell.Core\\Registry::HKEY_CURRENT_USER\\Software\\X\\Y'))).toBe(true)
  })

  it('compares scopes case-insensitively and in any order', () => {
    expect(sameScope(undefined, undefined)).toBe(true)
    expect(sameScope(sc(['A', 'b']), sc(['B', 'a']))).toBe(true)
    expect(sameScope(sc([], ['C:\\x\\']), sc([], ['c:/X']))).toBe(true)
    expect(sameScope(sc(['A']), undefined)).toBe(false)
  })

  it('lets matching scoped keys win over unscoped ones, and keeps them out of other panels', () => {
    const km = keymapFromDef([
      { chord: 'F4', action: 'edit' },
      { chord: 'F4', action: 'view', scope: sc(['Registry']), title: 'Look' },
      { chord: 'Ctrl+K', script: 'kill', scope: sc(['PcScript'], ['Proc:\\']), title: 'Kill' },
      { chord: 'F4', action: 'copy', scope: sc(['registry']) },
    ])
    const inReg = keymapFor(km, reg)
    expect(inReg.map.get('F4')).toBe('copy')
    expect(inReg.titles.get('F4')).toBeUndefined()
    expect(inReg.map.get('Ctrl+K')).toBeUndefined()
    const inProc = keymapFor(km, { provider: 'PcScript', path: 'Proc:\\1234' })
    expect(inProc.map.get('F4')).toBe('edit')
    expect(inProc.map.get('Ctrl+K')).toMatch(/^ps:/)
    expect(inProc.titles.get('Ctrl+K')).toBe('Kill')
    expect(keymapFor(km, fs('C:\\')).map.get('Ctrl+K')).toBeUndefined()
  })

  it('removes a key only within its own scope', () => {
    const km = keymapFromDef([
      { chord: 'F8', action: 'delete' },
      { chord: 'F8', script: 'kill', scope: sc(['PcScript']) },
      { chord: 'F8', remove: true },
    ])
    expect(keymapFor(km, fs('C:\\')).map.get('F8')).toBeUndefined()
    expect(keymapFor(km, { provider: 'PcScript', path: 'Proc:\\' }).map.get('F8')).toMatch(/^ps:/)
    const km2 = keymapFromDef([
      { chord: 'F8', action: 'delete' },
      { chord: 'F8', script: 'kill', scope: sc(['PcScript']) },
      { chord: 'F8', remove: true, scope: sc(['pcscript']) },
    ])
    expect(keymapFor(km2, { provider: 'PcScript', path: 'Proc:\\' }).map.get('F8')).toBe('delete')
  })

  it('picks the scoped command of a name where it applies, else the unscoped one', () => {
    const cmds: PcCommand[] = [
      { name: 'open', script: 'a' },
      { name: 'Open', script: 'b', scope: sc(['Registry']) },
      { name: 'only-reg', script: 'c', scope: sc(['Registry']) },
    ]
    expect(commandFor(cmds, 'open', reg)?.script).toBe('b')
    expect(commandFor(cmds, 'open', fs('C:\\'))?.script).toBe('a')
    expect(commandFor(cmds, 'only-reg', fs('C:\\'))).toBeUndefined()
    expect(commandsFor(cmds, reg).map((c) => c.script)).toEqual(['b', 'c'])
    expect(commandsFor(cmds, fs('C:\\')).map((c) => c.script)).toEqual(['a'])
  })

  it('shows scoped menu entries only where they apply, in place of an unscoped entry of that title', () => {
    const file: Entry = { n: 'a.txt', d: false, s: 1, m: 0, a: '' }
    const defs: PcMenuItem[] = [
      { title: 'Open', action: 'open' },
      { separator: true },
      { title: 'Kill', script: 'k', scope: sc(['PcScript']) },
      { title: 'open', script: 'o', scope: sc(['PcScript']) },
    ]
    expect(menuFor(defs, [file], fs('C:\\')).map((m) => m.title)).toEqual(['Open'])
    expect(menuFor(defs, [file]).map((m) => m.title)).toEqual(['Open'])
    expect(menuFor(defs, [file], { provider: 'PcScript', path: 'Proc:\\' }).map((m) => m.title ?? '-')).toEqual(['Kill', 'open'])
  })
})

describe('form dialog', () => {
  const f = (type: PcDialogFieldType, extra: Partial<PcDialogField> = {}): PcDialogField => ({ name: type, label: type, type, default: null, ...extra })

  it('starts with each field default, or an empty value of its type', () => {
    expect(
      initialValues([
        f('text'),
        f('bool'),
        f('number', { min: 2, max: 5 }),
        f('choice', { options: ['a', 'b'] }),
        f('path', { default: 'C:\\x' }),
        f('multiline', { default: 'l1\nl2' }),
      ]),
    ).toEqual({ text: '', bool: false, number: 2, choice: 'a', path: 'C:\\x', multiline: 'l1\nl2' })
    expect(initialValues([f('bool', { default: true }), f('number', { default: 9, max: 5 }), f('choice', { options: ['a', 'b'], default: 'b' })])).toEqual({
      bool: true,
      number: 5,
      choice: 'b',
    })
    // A default of the wrong type is ignored.
    expect(initialValues([f('bool', { default: 'yes' }), f('number', { default: 'x' })])).toEqual({ bool: false, number: 0 })
  })

  it('keeps the values a form had when it shows again, where they fit their field', () => {
    const fields = [f('text'), f('bool', { default: true }), f('number', { max: 5 }), f('choice', { options: ['a', 'b'] })]
    expect(initialValues(fields, { text: 'typed', bool: false, number: 4, choice: 'b' })).toEqual({ text: 'typed', bool: false, number: 4, choice: 'b' })
    expect(initialValues(fields, { text: 1, bool: 'no', number: 9, choice: 'z' })).toEqual({ text: '', bool: true, number: 0, choice: 'a' })
  })

  it('reads numbers within the field bounds, with a decimal comma too', () => {
    const n = f('number', { min: 0, max: 10 })
    expect(numberValue('3.5', n)).toBe(3.5)
    expect(numberValue(' 1,5 ', n)).toBe(1.5)
    expect(numberValue('1,000.5', f('number'))).toBeNull()
    expect(numberValue('12', n)).toBeNull()
    expect(numberValue('-1', n)).toBeNull()
    expect(numberValue('', n)).toBeNull()
    expect(numberValue('abc', n)).toBeNull()
    expect(numberValue('1e3', f('number'))).toBe(1000)
  })

  it('finds the first number field whose text is not a valid number', () => {
    const fields = [f('text'), { ...f('number', { min: 1, max: 3 }), name: 'a' }, { ...f('number'), name: 'b' }]
    expect(invalidNumber(fields, { a: '2', b: '7' })).toBeNull()
    expect(invalidNumber(fields, { a: '4', b: 'x' })?.name).toBe('a')
    expect(invalidNumber(fields, { a: '2', b: '' })?.name).toBe('b')
  })

  it('runs one preview at a time, then only the newest waiting one', async () => {
    const ran: number[] = []
    const ends: (() => void)[] = []
    const gate = new PreviewGate<number>((v) => {
      ran.push(v)
      return new Promise<void>((r) => ends.push(r))
    })
    gate.request(1)
    gate.request(2)
    gate.request(3)
    expect(ran).toEqual([1])
    ends[0]()
    await new Promise((r) => setTimeout(r, 0))
    expect(ran).toEqual([1, 3])
    gate.request(4)
    gate.stop()
    ends[1]()
    await new Promise((r) => setTimeout(r, 0))
    gate.request(5)
    expect(ran).toEqual([1, 3])
  })

  it('maps Enter, Ctrl+Enter, Shift+Enter and Esc', () => {
    const k = (key: string, mods: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}) => ({ key, shiftKey: false, ctrlKey: false, altKey: false, ...mods })
    expect(formKey(k('Enter'), 'text', false)).toBe('ok')
    expect(formKey(k('Enter'), null, false)).toBe('ok')
    expect(formKey(k('Enter'), 'multiline', false)).toBeNull()
    expect(formKey(k('Enter', { ctrlKey: true }), 'multiline', false)).toBe('ok')
    expect(formKey(k('Enter', { shiftKey: true }), 'text', true)).toBe('job')
    expect(formKey(k('Enter', { shiftKey: true }), 'text', false)).toBeNull()
    expect(formKey(k('Enter', { shiftKey: true }), 'multiline', true)).toBeNull()
    expect(formKey(k('Enter', { altKey: true }), 'text', false)).toBeNull()
    expect(formKey(k('Escape'), 'multiline', false)).toBe('cancel')
    expect(formKey(k('a'), 'text', false)).toBeNull()
  })
})

describe('plugin drives in the renderer', () => {
  const drive = (name: string, provider: string, extra: Partial<DriveInfo> = {}): DriveInfo => ({
    name,
    root: name,
    provider,
    path: `${name}:\\`,
    free: null,
    used: null,
    description: null,
    ...extra,
  })

  it('orders the drive menu: disks, then plugin drives, then the other providers', () => {
    const list = [drive('Alias', 'Alias'), drive('Proc', 'PcScript'), drive('C', 'FileSystem'), drive('HKCU', 'Registry'), drive('Demo', 'PcScript'), drive('D', 'FileSystem')]
    expect(driveMenuOrder(list).map((d) => d.name)).toEqual(['C', 'D', 'Proc', 'Demo', 'Alias', 'HKCU'])
  })

  it('labels plugin drives with their description and marks them as plugin drives', () => {
    expect(driveMenuLabel(drive('Proc', 'PcScript', { description: 'Processes' }))).toBe('Proc:  Processes')
    expect(driveMenuHint(drive('Proc', 'PcScript'))).toBe('plugin')
    expect(driveMenuLabel(drive('HKCU', 'Registry', { description: 'The registry' }))).toBe('HKCU:')
    expect(driveMenuHint(drive('C', 'FileSystem', { free: 5 * 2 ** 30 }))).toBe('5 GB free')
  })

  it('gives a plugin drive its -Icon in the menu: a name, a glyph, or none', () => {
    expect(driveIcon(drive('Proc', 'PcScript', { icon: 'star' }))).toEqual({ path: TOOLBAR_ICONS.star })
    expect(driveIcon(drive('Proc', 'PcScript', { icon: '⚙' }))).toEqual({ glyph: '⚙' })
    expect(driveIcon(drive('Proc', 'PcScript', { icon: 'no-such-icon' }))).toEqual({ path: TOOLBAR_ICONS.drive })
    expect(driveIcon(drive('C', 'FileSystem'))).toEqual({ path: TOOLBAR_ICONS.drive })
  })

  it('finds the folder a viewed file is in', () => {
    expect(folderOf('C:\\Users\\x\\OneDrive\\a.txt')).toBe('C:\\Users\\x\\OneDrive')
    expect(folderOf('C:\\a.txt')).toBe('C:\\')
    expect(folderOf('\\\\srv\\share\\a.txt')).toBe('\\\\srv\\share')
    expect(folderOf('a.txt')).toBeNull()
  })

  it('gives a cloud folder drive its cloud icon; other providers keep the drive icon', () => {
    expect(driveIcon(drive('OneDrive', 'FileSystem', { icon: 'cloud' }))).toEqual({ path: TOOLBAR_ICONS.cloud })
    expect(driveIcon(drive('Azure', 'Azure', { icon: 'cloud' }))).toEqual({ path: TOOLBAR_ICONS.drive })
  })

  it('says which operation a plugin drive does not offer', () => {
    const d = { name: 'Proc', ops: ['remove' as const], refresh: 0 }
    expect(driveOpBlocked(d, 'remove')).toBeNull()
    expect(driveOpBlocked(d, 'rename')).toBe('Proc: cannot rename here (the plugin gives no -Rename)')
    expect(driveOpBlocked(d, 'newItem')).toBe('Proc: cannot create items here (the plugin gives no -NewItem)')
    expect(driveOpBlocked(d, 'copy')).toBe('Proc: cannot copy from here (the plugin gives no -Copy)')
    expect(driveOpBlocked(d, 'read')).toBe('Proc: cannot view items here (the plugin gives no -Read)')
    expect(driveOpBlocked({ ...d, ops: ['read'] }, 'read')).toBeNull()
    expect(driveOpBlocked(null, 'copy')).toBeNull()
  })

  it('tells a folder that is gone from a passing listing failure', () => {
    expect(folderGone(new Error("Cannot find path 'Proc:\\cmd (42)' because it does not exist."))).toBe(true)
    expect(folderGone(new Error('The remote server returned an error: (503) Server Unavailable.'))).toBe(false)
  })

  it('copies from a plugin drive with Copy-PcDriveItem', () => {
    expect(driveCopyCmd("'a b'", "C:\\it's")).toBe("Copy-PcDriveItem -LiteralPath 'a b' -Destination 'C:\\it''s'")
  })
})

describe('sessions and plugin reloads', () => {
  const plugin = { name: 'P', version: '1', description: '', author: '', dir: 'C:\\p', source: 'user', status: 'ok', message: null } as const

  it('the active session mirrors its own plugins', () => {
    expect(mirrored({ ...newSessionInfo(1, 1), plugins: [plugin] }).plugins).toEqual([plugin])
    expect(newSessionInfo(2, 2).plugins).toEqual([])
  })

  it('a reload in the active session leaves the others to reload when they become active', () => {
    const sessions = [newSessionInfo(1, 1), newSessionInfo(2, 2), { ...newSessionInfo(3, 3), keysStale: true }]
    expect(keysReloaded(sessions, 2).map((s) => [s.id, s.keysStale])).toEqual([
      [1, true],
      [2, false],
      [3, true],
    ])
    expect(newSessionInfo(4, 4).keysStale).toBe(false)
  })
})

describe('loadKeysCmd', () => {
  it('loadKeysCmd quotes disabled names', () => {
    expect(loadKeysCmd(['a', "b'c"])).toBe("$global:__pcDisabledPlugins = @('a', 'b''c'); . $__pcLoadKeys")
    expect(loadKeysCmd([])).toBe('$global:__pcDisabledPlugins = @(); . $__pcLoadKeys')
  })
})

describe('session tabs', () => {
  it('shows the title a tab was given, else its location', () => {
    expect(tabTitle({ title: 'Clock', location: 'C:\\x' }, '')).toBe('Clock')
    expect(tabTitle({ title: '', location: 'C:\\Users\\me' }, 'C:\\Users\\me')).toBe('~')
    expect(tabTitle({ location: 'C:\\x' }, '')).toBe('C:\\x')
  })
})

describe('list actions', () => {
  const a = (chord: string, title = chord): ListAction => ({ chord, title, script: '1', drop: false })

  it('lays list actions over the keymap by normalized chord', () => {
    const m = listActionMap([a('ctrl+k'), a('Nope+X'), a('Ctrl+K', 'later'), a('Del')])
    expect([...m.keys()]).toEqual(['Ctrl+K', 'Del'])
    expect(m.get('Ctrl+K')?.title).toBe('later')
    expect(listActionMap(undefined).size).toBe(0)
  })
})

describe('panel columns', () => {
  it('adds a track per plugin column after Ext', () => {
    // The name keeps a minimum; plugin columns shrink before it is cut.
    expect(listMetrics(10, false, [{ width: 4 }]).columns).toBe('minmax(min(120px, 40%), 1fr) 43px minmax(0, 30px) 52px 93px 26px')
    expect(listMetrics(10, false, []).columns).toBe(listMetrics(10, false).columns)
    expect(listMetrics(10, false).columns.startsWith('minmax(0, 1fr) ')).toBe(true)
  })

  it('makes a plugin column at least as wide as its name, so the header shows whole', () => {
    const track = (c: { width: number; name: string }): string => listMetrics(10, false, [c]).columns.split(' 43px ')[1].split(') ')[0] + ')'
    // "Display name" is 12 characters: wider than the default width 10.
    expect(track({ width: 10, name: 'Display name' })).toBe('minmax(0, 78px)')
    expect(track({ width: 2, name: 'Git' })).toBe('minmax(0, 24px)')
    // A wider width stays; an emoji is one character.
    expect(track({ width: 4, name: 'CPU' })).toBe('minmax(0, 30px)')
    expect(track({ width: 2, name: '☁' })).toBe('minmax(0, 18px)')
  })

  it('leaves out the built-in columns nothing fills, outside the file system', () => {
    const svc = (n: string): Entry => ({ n, d: false, s: -1, m: 0, a: '' })
    // Services: no extension, size, date or attributes.
    expect(emptyColumns([UP, svc('Spooler'), svc('RpcSs')], 'PcScript')).toBe('esta')
    // One value is enough to keep a column; a folder fills Size (<DIR>).
    expect(emptyColumns([svc('a.b'), { n: 'x', d: true, s: -1, m: 5, a: 'h' }], 'PcScript')).toBe('')
    expect(emptyColumns([svc('a'), { ...svc('b'), s: 0 }], 'Registry')).toBe('eta')
    // On disk nothing moves, and an empty folder hides nothing.
    expect(emptyColumns([svc('Spooler')], 'FileSystem')).toBe('')
    expect(emptyColumns([UP], 'PcScript')).toBe('')
    // The tracks: name, plugin columns, and only the columns kept.
    expect(listMetrics(10, false, [{ width: 4 }], 16, undefined, 'esta').columns).toBe('minmax(min(120px, 40%), 1fr) minmax(0, 30px)')
    expect(listMetrics(10, false, [], 16, undefined, 'ea').columns).toBe('minmax(0, 1fr) 52px 93px')
    expect(listMetrics(10, false, [{ width: 4 }], 16, undefined, '').columns).toBe(listMetrics(10, false, [{ width: 4 }]).columns)
  })

  it('shrinks plugin columns by one share in a narrow list, before the name', () => {
    const cols = [{ width: 36 }, { width: 18 }]
    const plugin = (w?: number): number[] =>
      [...listMetrics(10, false, cols, 16, w).columns.matchAll(/minmax\(0, (\d+)px\)/g)].map((m) => Number(m[1]))
    // Wide enough (or unknown): their full widths.
    expect(plugin()).toEqual([222, 114])
    expect(plugin(2000)).toEqual([222, 114])
    // Narrow: smaller, in the same proportion (36 : 18 + 1 each).
    const [a, b] = plugin(500)
    expect(a).toBeLessThan(222)
    expect(Math.abs(a / b - 222 / 114)).toBeLessThan(0.05)
    // No room at all: zero, never negative.
    expect(plugin(100)).toEqual([0, 0])
  })
})
