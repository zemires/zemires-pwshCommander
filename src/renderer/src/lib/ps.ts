// Generates the PowerShell that UI actions run. Everything the UI does is a visible, re-runnable
// command in the user's session, so keep these short and idiomatic.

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

export function copyCmd(paths: string, dest: string): string {
  return `Copy-Item -LiteralPath ${paths} -Destination ${q(dest)} -Recurse`
}

export function moveCmd(paths: string, dest: string): string {
  return `Move-Item -LiteralPath ${paths} -Destination ${q(dest)}`
}

export function deleteCmd(paths: string, permanent: boolean, fileSystem: boolean): string {
  if (!permanent && fileSystem) return `Remove-ItemToRecycleBin -LiteralPath ${paths}`
  return `Remove-Item -LiteralPath ${paths} -Recurse -Force`
}

/** Pack/Unpack/Extract: zip archives (Compress-PcArchive, Expand-PcArchive, Copy-PcArchiveItem out of one). */
export type JobOp = 'Copy' | 'Move' | 'Recycle' | 'Delete' | 'Pack' | 'Unpack' | 'Extract'

/** The same operation as a background thread job with progress (Start-PcJob, defined in init.ps1). */
export function jobCmd(op: JobOp, paths: string, dest?: string): string {
  return `Start-PcJob ${op} ${paths}${dest === undefined ? '' : ` ${q(dest)}`}`
}

/** Removes finished jobs, then refreshes the dropdown (a silent run shows no new prompt). */
export const CLEAR_JOBS =
  "Get-Job | Where-Object State -in 'Completed','Failed','Stopped' | Remove-Job; [PwshCommander.Bridge.Jobs]::Sync(@(Get-Job))"

// ---------------------------------------------------------------- zip archives
// Paths into archives continue after the archive's name (C:\dir\backup.zip\sub\file.txt). Operations
// that touch one use the bridge's *-PcArchiveItem cmdlets, which also handle plain file-system paths.

/** A path that is, or goes through, a .zip file. */
export function isArchivePath(path: string): boolean {
  return /\.zip(\\|\/|$)/i.test(path)
}

export function archiveCopyCmd(paths: string, dest: string, move: boolean): string {
  return `${move ? 'Move' : 'Copy'}-PcArchiveItem -LiteralPath ${paths} -Destination ${q(dest)}`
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

export function packCmd(paths: string, zip: string): string {
  return `Compress-PcArchive -LiteralPath ${paths} -DestinationPath ${q(zip)}`
}

export function unpackCmd(paths: string, dest: string): string {
  return `Expand-PcArchive -LiteralPath ${paths} -DestinationPath ${q(dest)}`
}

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

export function editCmd(template: string, path: string): string {
  return template.includes('{path}') ? template.split('{path}').join(q(path)) : `${template} ${q(path)}`
}

export function findCmd(pattern: string): string {
  const filter = /[*?]/.test(pattern) ? pattern : `*${pattern}*`
  return `Get-ChildItem -LiteralPath $source -Recurse -Filter ${q(filter)} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName`
}

/** Text typed into the command line by Ctrl+Enter & co: quote only when needed. */
export function cmdLineToken(s: string): string {
  return /[\s'"`$&(){}[\];,|<>@#]/.test(s) ? q(s) : s
}
