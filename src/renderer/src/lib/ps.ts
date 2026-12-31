// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Generates the PowerShell that UI actions run. Everything the UI does is a visible, re-runnable
// command in the user's session, so keep these short and idiomatic.

import { archiveBaseName } from '@shared/archives'

const QUOTES = new Set(["'", '‘', '’', '‚', '‛'])

/** Single-quoted PowerShell literal (also escapes typographic quotes, which PowerShell honours). */
export function q(s: string): string {
  let out = "'"
  for (const c of s) {
    out += c
    if (QUOTES.has(c)) out += c
  }
  return out + "'"
}

/**
 * The -LiteralPath argument for a set of items. Up to `inline` items are spelled out (relative names
 * when the shell is in the panel's directory); larger selections use the live $selPaths variable.
 */
export function pathsArg(names: string[], fullPaths: string[], shellInDir: boolean, inline = 3): string {
  if (fullPaths.length > inline) return '$selPaths'
  return (shellInDir ? names : fullPaths).map(q).join(',')
}

/** A command to run in a folder: preceded by a Set-Location unless the shell is there. */
export function inFolderCmd(command: string, dir: string, shellInDir: boolean): string {
  return shellInDir ? command : `Set-Location -LiteralPath ${q(dir)}; ${command}`
}

/** Run a command again in the elevated helper (one UAC prompt per session). */
export function adminCmd(script: string): string {
  return `Invoke-PcAdmin { ${script} }`
}

/** Already runs as administrator: no second offer when it is denied again. */
export function isAdminCmd(script: string): boolean {
  return /^\s*Invoke-PcAdmin\b/i.test(script)
}

const forceFlag = (force: boolean): string => (force ? ' -Force' : '')

/**
 * F5. Files and folders: Copy-PcItem, which asks in the app before overwriting an existing file (-Force:
 * never asks). Other providers (registry…): Copy-Item.
 */
export function copyCmd(paths: string, dest: string, force = false, fileSystem = true): string {
  return fileSystem
    ? `Copy-PcItem -LiteralPath ${paths} -Destination ${q(dest)}${forceFlag(force)}`
    : `Copy-Item -LiteralPath ${paths} -Destination ${q(dest)} -Recurse${forceFlag(force)}`
}

/** Go to file's index (FileIndexCmdlets.cs): opened by Ctrl+G, read again by Ctrl+R, closed before its folder is renamed. */
export const startIndexCmd = (root: string): string => `Start-PcFileIndex ${q(root)}`
export const UPDATE_INDEX = 'Update-PcFileIndex'
export const STOP_INDEX = 'Stop-PcFileIndex'
export const CLEAR_FILE_HISTORY = 'Clear-PcFileHistory'

/** F5 on a plugin drive: its -Copy scriptblock (Copy-Item refuses a destination in another provider). */
export function driveCopyCmd(paths: string, dest: string): string {
  return `Copy-PcDriveItem -LiteralPath ${paths} -Destination ${q(dest)}`
}

/** Ctrl+C / Ctrl+X in a panel: the items onto the Windows clipboard (Set-PcClipboard, Clipboard.cs). */
export function clipboardCmd(paths: string, cut: boolean): string {
  return `Set-PcClipboard -LiteralPath ${paths}${cut ? ' -Cut' : ''}`
}

/** F6. Files and folders: Move-PcItem (asks before overwriting; merges folders). Other providers: Move-Item. */
export function moveCmd(paths: string, dest: string, force = false, fileSystem = true): string {
  return `${fileSystem ? 'Move-PcItem' : 'Move-Item'} -LiteralPath ${paths} -Destination ${q(dest)}${forceFlag(force)}`
}

export function deleteCmd(paths: string, permanent: boolean, fileSystem: boolean): string {
  if (!permanent && fileSystem) return `Remove-ItemToRecycleBin -LiteralPath ${paths}`
  return `Remove-Item -LiteralPath ${paths} -Recurse -Force`
}

/** Pack/Unpack/Extract: archives (Compress-PcArchive, Expand-PcArchive, Copy-PcArchiveItem out of one). */
export type JobOp = 'Copy' | 'Move' | 'Recycle' | 'Delete' | 'Pack' | 'Unpack' | 'Extract'

/**
 * The same operation as a background thread job with progress (Start-PcJob, defined in init.ps1). The job
 * asks before overwriting, unless force.
 */
export function jobCmd(op: JobOp, paths: string, dest?: string, force = false, subfolder = false): string {
  return `Start-PcJob ${op} ${paths}${dest === undefined ? '' : ` ${q(dest)}`}${subfolder ? ' -Subfolder' : ''}${forceFlag(force)}`
}

/** Removes finished jobs, then refreshes the dropdown (a silent run shows no new prompt). */
export const CLEAR_JOBS =
  "Get-Job | Where-Object State -in 'Completed','Failed','Stopped' | Remove-Job; [PwshCommander.Bridge.Jobs]::Sync(@(Get-Job))"

// ---------------------------------------------------------------- archives
// Paths into archives continue after the archive's name (C:\dir\backup.zip\sub\file.txt). Operations
// that touch one use the bridge's *-PcArchiveItem cmdlets, which also handle plain file-system paths.

export function archiveCopyCmd(paths: string, dest: string, move: boolean, force = false): string {
  return `${move ? 'Move' : 'Copy'}-PcArchiveItem -LiteralPath ${paths} -Destination ${q(dest)}${forceFlag(force)}`
}

export function archiveRemoveCmd(paths: string): string {
  return `Remove-PcArchiveItem -LiteralPath ${paths}`
}

export function archiveMkdirCmd(path: string): string {
  return `New-PcArchiveFolder -Path ${q(path)}`
}

export function archiveRenameCmd(path: string, newName: string): string {
  return `Rename-PcArchiveItem -LiteralPath ${q(path)} -NewName ${q(newName)}`
}

export function archiveOpenCmd(path: string): string {
  return `Invoke-PcArchiveItem -LiteralPath ${q(path)}`
}

export function packCmd(paths: string, zip: string, force = false): string {
  return `Compress-PcArchive -LiteralPath ${paths} -DestinationPath ${q(zip)}${forceFlag(force)}`
}

/** subfolder: each archive goes into a folder of its own name (backup.zip → backup\). */
export function unpackCmd(paths: string, dest: string, force = false, subfolder = false): string {
  return `Expand-PcArchive -LiteralPath ${paths} -DestinationPath ${q(dest)}${subfolder ? ' -Subfolder' : ''}${forceFlag(force)}`
}

/** The folder Expand-PcArchive -Subfolder unpacks an archive into (ExpandPcArchiveCommand.SubfolderName). */
export function unpackSubfolder(archive: string): string {
  const name = archiveBaseName(archive).trim().replace(/\.+$/, '')
  return name || 'archive'
}

/** The checkbox of the copy, move, pack and unpack dialogs: the command gets -Force. */
export const OVERWRITE_OPTION = 'Overwrite existing files without asking'

/**
 * The archive name Alt+F5 proposes: one item gives its own name (a file without its extension),
 * several give the name of the folder they are in.
 */
export function packName(items: { n: string; d: boolean }[], folder: string): string {
  const leaf = folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  let base = items.length === 1 ? items[0].n : leaf
  if (items.length === 1 && !items[0].d) {
    const dot = base.lastIndexOf('.')
    if (dot > 0) base = base.slice(0, dot)
  }
  base = base.replace(/[:*?"<>|]/g, '').trim()
  return `${base || 'archive'}.zip`
}

export function mkdirCmd(name: string): string {
  return `New-Item -ItemType Directory -Path ${q(name)} | Out-Null`
}

export function renameCmd(path: string, newName: string): string {
  return `Rename-Item -LiteralPath ${q(path)} -NewName ${q(newName)}`
}

const RUNNABLE = /\.(exe|com|bat|cmd|ps1)$/i

/** Enter on a file: run programs and scripts in the terminal, open everything else with its association. */
export function openCmd(name: string, dir: string | null = null): { script: string; terminal: boolean } {
  const path = dir ? (dir.endsWith('\\') ? dir + name : `${dir}\\${name}`) : `.\\${name}`
  if (RUNNABLE.test(name)) return { script: `& ${q(path)}`, terminal: true }
  return { script: `Invoke-Item -LiteralPath ${q(dir ? path : name)}`, terminal: false }
}

/**
 * F4: the editor's command for a file. `{line}` is the line to open at: joined to `{path}` (`{path}:{line}`) it goes
 * into the same quotes, since PowerShell would split `'a b':3` in two. Without a line, what holds `{line}` is left out.
 */
export function editCmd(template: string, path: string, line?: number): string {
  const at = line === undefined ? '' : String(line)
  const cmd = template
    .replace(/\{path\}([^\s'"{}]*\{line\})?/g, (_, more?: string) => q(path + (more && at ? more.replace('{line}', at) : '')))
    .replace(/\s*[^\s'"{}]*\{line\}/g, (m) => (at ? m.replace('{line}', at) : ''))
  return template.includes('{path}') ? cmd : `${cmd} ${q(path)}`
}

/** F4 on a drive whose files are not on disk (SFTP:, S3:…): the bridge downloads the file and sends each save back. */
export function editRemoteCmd(path: string): string {
  return `Edit-PcItem ${q(path)}`
}

/** The Find Files dialog (Alt+F7), like Total Commander's General tab. */
export interface FindOptions {
  /** Name masks separated by ';'; masks after '|' exclude ("*.log | old*"). Empty = everything. */
  name: string
  /** -Name holds regular expressions (separated by ';' too). */
  nameRegex: boolean
  /** Folders to search, a PowerShell expression: quoted paths or $selPaths. */
  paths: string
  /** Levels below the folders: -1 = all, 0 = the folders themselves only. */
  depth: number
  archives: boolean
  /** Content search; off when text is ''. */
  text: string
  caseSensitive: boolean
  wholeWord: boolean
  textRegex: boolean
  notContaining: boolean
}

/** The variable that receives the results (Find-PcItem -OutVariable). */
export const FIND_VARIABLE = 'found'

const list = (items: string[]): string => items.map(q).join(',')

export function findCmd(o: FindOptions): string {
  const [include = '', exclude = ''] = o.nameRegex ? [o.name] : o.name.split('|', 2)
  const split = (s: string): string[] => s.split(';').map((x) => x.trim()).filter(Boolean)
  const names = split(include)
  const parts = ['Find-PcItem', o.paths]
  if (names.length && !(names.length === 1 && names[0] === '*')) parts.push(list(names))
  const excluded = split(exclude)
  if (excluded.length) parts.push('-Exclude', list(excluded))
  if (o.nameRegex && names.length) parts.push('-Regex')
  if (o.depth >= 0) parts.push('-Depth', String(o.depth))
  if (o.archives) parts.push('-SearchArchive')
  if (o.text) {
    parts.push('-Text', q(o.text))
    if (o.caseSensitive) parts.push('-CaseSensitive')
    if (o.wholeWord) parts.push('-WholeWord')
    if (o.textRegex) parts.push('-TextRegex')
    if (o.notContaining) parts.push('-NotContaining')
  }
  parts.push('-OutVariable', FIND_VARIABLE)
  return parts.join(' ')
}

/** Show-PcList: a collection as an item list in the app's popup. */
export function showListCmd(expression: string, title: string): string {
  return `Show-PcList ${expression} -Title ${q(title)}`
}

/**
 * Alt+F7: the search fills $found (-OutVariable keeps what was found even when Ctrl+C stops it) without
 * listing it in the terminal, then $found opens in the list popup.
 */
export function findAndShowCmd(o: FindOptions): string {
  return `${findCmd(o)} | Out-Null; ${showListCmd('$' + FIND_VARIABLE, findListTitle(o))}`
}

/** The title of the list popup a search opens. */
export function findListTitle(o: FindOptions): string {
  const what = [o.name.trim() || '*', o.text ? `containing "${o.text}"` : ''].filter(Boolean).join(' ')
  return `Find: ${what}`
}

/**
 * What the viewer's find box starts with for files from a search's list: its text, when that is a plain text
 * the files contain (not a regular expression, not "NOT containing").
 */
export function viewerFindText(o: FindOptions): string {
  return o.textRegex || o.notContaining ? '' : o.text
}

/** Text typed into the command line by Ctrl+Enter & co: quote only when needed. */
export function cmdLineToken(s: string): string {
  return /[\s'"`$&(){}[\];,|<>@#]/.test(s) ? q(s) : s
}

/** Reloads keys.ps1 and the plugins ("Reload key mappings", "Reload plugins") with these plugins turned off. */
export function loadKeysCmd(disabled: string[]): string {
  return `$global:__pcDisabledPlugins = @(${disabled.map(q).join(', ')}); . $__pcLoadKeys`
}
