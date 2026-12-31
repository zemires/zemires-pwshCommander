// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { removeConnectionQuestion } from '../lib/azureRoot'
import { goesIntoArchive, isArchiveName, PACK_FORMATS, packExtension, withPackExtension } from '@shared/archives'
import type { DriveInfo, OverwriteAnswer } from '@shared/protocol'
import { joinPath, maskToRegExp, samePath, UP } from '../lib/entries'
import { storeOps, type TransferSide } from '../lib/transfer'
import * as ps from '../lib/ps'
import { parentOf, planDrop, virtualDropTitle, virtualPaths } from '../lib/drop'
import type { VirtualDrop } from '@shared/drop'
import { driveCandidates } from '../lib/drives'
import { jumpKeys, jumpTarget } from '../lib/driveJump'
import { driveIcon, driveMenuHint, driveMenuLabel, driveMenuOrder, driveOpBlocked } from '../lib/scriptDrive'
import { type MenuItem, other, type OverwriteAsk, type RunStart, type Side } from './types'
import type { Store } from './index'

/** File operations and their dialogs: copy/move, delete, pack/unpack, mask selection, find, drives. */

/**
 * Run a file operation on the selection; like TC, clear the selection when it succeeds. start: taken when the
 * script's paths were, before the dialog: a running script may change the panel's folder or selection under it.
 */
export function runOnSelection(this: Store, side: Side, script: string, start: RunStart): void {
  void this.run(script, { start }).then((ok) => {
    if (ok && this.state[side].selected.size > 0) this.setPanel(side, { selected: new Set() })
  })
}

export function maskDialog(this: Store, select: boolean): void {
  this.openDialog({
    kind: 'input',
    title: select ? 'Expand Selection' : 'Shrink Selection',
    label: 'Mask (e.g. *.txt *.md)',
    value: '*.*',
    onSubmit: (mask) => {
      const re = maskToRegExp(mask === '*.*' ? '*' : mask)
      this.selectWhere((e) => re.test(e.n), select)
    },
  })
}

/** The archives the panels show; opened with Open as archive they may have any name (app.jar). */
export function shownArchives(this: Store): string[] {
  return [this.state.left.archive, this.state.right.archive].filter(Boolean)
}

/** Whether a typed destination is an archive or a folder in one. sources: what goes there. */
export function isArchiveTarget(this: Store, to: string, sources: readonly string[] = []): boolean {
  return goesIntoArchive(sources, to, this.shownArchives())
}

/** Why the archive a panel shows cannot be changed, or null when it can (or the panel shows none). */
export function archiveReadOnly(this: Store, side: Side): string | null {
  const p = this.state[side]
  return p.provider !== 'Archive' || p.archiveWrite ? null : `${p.archive.split(/[\\/]/).pop()} is read-only`
}

export function transfer(this: Store, kind: 'copy' | 'move'): void {
  const names = this.targets()
  if (names.length === 0) return
  const side = this.state.active
  const src = this.panel()
  const destPanel = this.panel(other(side))
  // A plugin drive copies with its -Copy scriptblock (Copy-PcDriveItem); moving is not a drive operation.
  if (src.pcDrive) {
    if (kind === 'move') return this.flash(`${src.pcDrive.name}: items of a plugin drive cannot be moved (F5 copies, if the plugin allows)`)
    const blocked = driveOpBlocked(src.pcDrive, 'copy')
    if (blocked) return this.flash(blocked)
    const arg = this.pathsArg(names)
    const start = this.startNow()
    const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
    return this.openDialog({
      kind: 'input',
      title: `Copy ${what}`,
      label: 'To',
      value: destPanel.path,
      onSubmit: (to) => {
        to = to.trim()
        if (to) this.runOnSelection(side, ps.driveCopyCmd(arg, to), start)
      },
    })
  }
  if (destPanel.pcDrive) return this.flash(`${destPanel.pcDrive.name}: files cannot be copied or moved into a plugin drive`)
  const from = kind === 'move' && this.archiveReadOnly(side)
  if (from) return this.flash(`${from}: copy with F5 instead of moving`)
  const into = this.archiveReadOnly(other(side))
  if (into) return this.flash(into)
  const moved = kind === 'move' ? names.map((n) => joinPath(src.path, n)) : []
  const start = this.startNow()
  this.transferDialog(kind, names, this.pathsArg(names), src, destPanel.path, destPanel, (script) =>
    this.releaseIndex(moved, () => this.runOnSelection(side, script, start)),
  )
}
/**
 * Shift+F5, as in TC: copy within the active panel's folder. The dialog asks only for the new name (one item)
 * or a folder name (several items, copied into it); a full path typed there is used as it is.
 */
export function copyHere(this: Store): void {
  const names = this.targets()
  if (names.length === 0) return
  const side = this.state.active
  const src = this.panel()
  if (src.pcDrive) return this.flash(`${src.pcDrive.name}: items of a plugin drive cannot be copied within it`)
  if (src.provider === 'Archive') return this.flash('Inside an archive, copy with F5 to another folder')
  const one = names.length === 1
  const what = one ? `"${names[0]}"` : `${names.length} items`
  const fs = src.provider === 'FileSystem' || storeOps(src, src) === 'store'
  const arg = this.pathsArg(names)
  const start = this.startNow()
  const dot = names[0].lastIndexOf('.')
  // A name, or a path below this folder; a rooted path (C:\…, \\server\…, Drive:\…) is taken as it is.
  const dest = (to: string): string => (/^(\\\\|[^\\/]+:)/.test(to) ? to : joinPath(src.path, to))
  this.openDialog({
    kind: 'input',
    title: `Copy ${what} within this folder`,
    label: one ? 'New name' : 'Into folder',
    value: one ? names[0] : '',
    select: one ? [0, dot > 0 ? dot : names[0].length] : undefined,
    option: { label: ps.OVERWRITE_OPTION, checked: false },
    onSubmit: (to, force) => {
      to = to.trim()
      if (to && !(one && to === names[0])) this.runOnSelection(side, ps.copyCmd(arg, dest(to), force, fs), start)
    },
    onJob: fs
      ? (to, force) => {
          to = to.trim()
          if (to && !(one && to === names[0])) this.runOnSelection(side, ps.jobCmd('Copy', arg, dest(to), force), start)
        }
      : undefined,
  })
}

/** Ctrl+C / Ctrl+X: the selection (or the cursor item) onto the Windows clipboard, as Explorer does. */
export function toClipboard(this: Store, cut: boolean): void {
  const names = this.targets()
  if (names.length === 0) return
  if (this.panel().provider !== 'FileSystem') return this.flash('Only files and folders on disk can go to the clipboard')
  const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
  void this.run(ps.clipboardCmd(this.pathsArg(names), cut)).then((ok) => {
    if (ok) this.flash(`${what} ${cut ? 'cut: Ctrl+V moves them' : 'copied to the clipboard'}`)
  })
}

/** Ctrl+Shift+C: the full paths of the selection (or the cursor item) as text, one per line. */
export function copyPaths(this: Store): void {
  const names = this.targets()
  if (names.length === 0) return
  const dir = this.panel().path
  const paths = names.map((n) => joinPath(dir, n))
  navigator.clipboard.writeText(paths.join('\r\n')).then(
    () => this.flash(names.length === 1 ? `Copied ${paths[0]}` : `Copied ${names.length} paths`),
    (e: Error) => this.flash(e.message),
  )
}

/** Double click on a panel's path header: that path as text on the clipboard, as displayed. */
export function copyPanelPath(this: Store, side: Side): void {
  const path = this.state[side].path
  if (!path) return
  navigator.clipboard.writeText(path).then(
    () => this.flash(`Copied ${path}`),
    (e: Error) => this.flash(e.message),
  )
}

/**
 * Ctrl+V: files and folders on the clipboard are copied (moved after Ctrl+X/Cut) into the active panel's
 * folder. Anything else on the clipboard is pasted as text on the command line, as before.
 */
export async function pasteFiles(this: Store): Promise<void> {
  let clip: { paths?: string[]; cut?: boolean }
  try {
    clip = await window.pc.request('clipboard', {})
  } catch (e) {
    return this.flash((e as Error).message)
  }
  const paths = clip.paths ?? []
  if (paths.length === 0) return this.pasteToCommandLine()
  const side = this.state.active
  const p = this.state[side]
  if (p.provider !== 'FileSystem' && p.provider !== 'Archive') return this.flash('Files can only be pasted into a folder or an archive')
  const readOnly = this.archiveReadOnly(side)
  if (readOnly) return this.flash(readOnly)
  const cut = clip.cut === true
  const plan = planDrop(paths, p.path)
  if (plan.paths.length === 0) return this.flash(`Already here: nothing to ${cut ? 'move' : 'copy'}`)
  if (plan.skipped.length > 0) this.flash(`Left out ${plan.skipped.length} item(s) already in or above this folder`)
  // Every path inline: $selPaths is the panel's selection, not the clipboard. No dialog, so no -Force:
  // existing files are asked about one by one (with "Overwrite all").
  const arg = ps.pathsArg(plan.names, plan.paths, false, Infinity)
  const script =
    p.provider === 'Archive'
      ? ps.archiveCopyCmd(arg, p.path, cut)
      : cut
        ? ps.moveCmd(arg, p.path)
        : ps.copyCmd(arg, p.path)
  this.releaseIndex(cut ? plan.paths : [], () => {
    void this.run(script).then((ok) => {
      // A cut is pasted once: Explorer empties the clipboard after the move.
      if (ok && cut) window.pc.request('clipboard', { clear: true }).catch(() => undefined)
    })
  })
}

/**
 * Files dropped on a panel (from Explorer, another app or the other panel): the copy dialog, or the move
 * dialog with Shift held, is the confirmation. The destination is the folder row they were dropped on
 * (intoName), else the panel's folder. Items already there, or folders dropped into themselves, are left out.
 */
export function dropFiles(this: Store, side: Side, paths: string[], intoName: string | undefined, move: boolean, virtual?: VirtualDrop): void {
  const p = this.state[side]
  if (paths.length === 0 && !virtual) return
  if (p.provider !== 'FileSystem' && p.provider !== 'Archive') {
    if (virtual) window.pc.dropFinish(virtual.id, 'none')
    this.activate(side)
    return this.flash('Files can only be dropped on a folder or an archive')
  }
  const readOnly = this.archiveReadOnly(side)
  if (readOnly) {
    if (virtual) window.pc.dropFinish(virtual.id, 'none')
    this.activate(side)
    return this.flash(readOnly)
  }
  const dest = intoName ? joinPath(p.path, intoName) : p.path
  this.activate(side)
  if (virtual) return this.dropVirtual(virtual, dest)
  const plan = planDrop(paths, dest)
  if (plan.paths.length === 0) {
    // Dropped back where they came from: nothing to do, quietly.
    if (plan.skipped.every((x) => samePath(parentOf(x), dest))) return
    return this.flash(`Nothing to ${move ? 'move' : 'copy'} there`)
  }
  if (plan.skipped.length > 0) this.flash(`Left out ${plan.skipped.length} item(s) already in or above the destination`)
  // A drag between the panels clears the source panel's selection on success, as F5/F6 do.
  const src = this.dragSource
  const fromPanel =
    src !== null && src.paths.length === paths.length && src.paths.every((x, i) => samePath(x, paths[i])) ? src.side : null
  // All paths inline: $selPaths is the panel's selection, not what was dropped.
  const arg = ps.pathsArg(plan.names, plan.paths, false, Infinity)
  this.transferDialog(move ? 'move' : 'copy', plan.names, arg, { provider: 'FileSystem' }, dest, p, (script) => {
    this.releaseIndex(move ? plan.paths : [], () => {
      if (fromPanel) this.runOnSelection(fromPanel, script, this.startNow())
      else void this.run(script)
    })
  })
}

/**
 * A drop of virtual files (no path: classic Outlook's attachments, a mail as .msg). The dialog confirms the
 * destination; then the app hands the source's data object to the session, where the drop is the folder
 * `Drop:\<id>` (bridge Drops.cs), and one typed Copy-PcItem copies its items out: overwrite questions, progress,
 * Ctrl+C and a Mark of the Web as for any copy. Move-PcItem when the source agreed to a move (it waits for the
 * outcome, or allows nothing else). An archive is no destination: the archive cmdlets take paths on disk only.
 */
export function dropVirtual(this: Store, drop: VirtualDrop, dest: string): void {
  let submitted = false
  this.openDialog({
    kind: 'input',
    title: virtualDropTitle(drop.names, drop.move),
    label: 'To',
    value: dest,
    option: { label: ps.OVERWRITE_OPTION, checked: false },
    onSubmit: (to, force) => {
      to = to.trim()
      if (!to) return
      submitted = true
      void this.copyVirtual(drop, to, force)
    },
  })
  // Esc, Cancel or another dialog in its place: the drop ends unused.
  const dialog = this.state.dialog
  const unsubscribe = this.subscribe(() => {
    if (this.state.dialog === dialog) return
    unsubscribe()
    if (!submitted) window.pc.dropFinish(drop.id, 'none')
  })
}

export async function copyVirtual(this: Store, drop: VirtualDrop, to: string, force: boolean): Promise<void> {
  if (this.isArchiveTarget(to)) {
    window.pc.dropFinish(drop.id, 'none')
    return this.flash('Attachments can be saved into a folder, not into an archive')
  }
  let names: string[]
  try {
    names = (await window.pc.dropShare(drop.id)).names
  } catch (e) {
    window.pc.dropFinish(drop.id, 'none')
    return this.flash(`Could not take the dropped files: ${(e as Error).message}`)
  }
  // Every path inline: $selPaths is the panel's selection, not what was dropped.
  const arg = ps.pathsArg([], virtualPaths(drop.id, names), false, Infinity)
  const ok = await this.run(drop.move ? ps.moveCmd(arg, to, force) : ps.copyCmd(arg, to, force))
  window.pc.dropFinish(drop.id, ok ? (drop.move ? 'move' : 'copy') : 'none')
}

/**
 * F5/F6: asks for the destination, then hands the command to `run`. names label the dialog; arg is the
 * -LiteralPath argument (quoted paths or $selPaths). With the checkbox ticked the command gets -Force;
 * otherwise each existing file is asked about while it runs.
 */
export function transferDialog(
  this: Store,
  kind: 'copy' | 'move',
  names: string[],
  arg: string,
  srcSide: TransferSide,
  dest: string,
  destSide: TransferSide,
  run: (script: string) => void,
): void {
  const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
  const ops = storeOps(srcSide, destSide)
  // Copy-PcItem/Move-PcItem: files, and content-store drives on either side.
  const fs = srcSide.provider === 'FileSystem' || ops === 'store'
  const srcProvider = srcSide.provider
  // Into or out of an archive: the bridge's archive cmdlets, whose destination is always a folder.
  const archive = (to: string): boolean => srcProvider === 'Archive' || this.isArchiveTarget(to, names)
  const viaArchive = ops === 'archive'
  this.openDialog({
    kind: 'input',
    title: kind === 'copy' ? `Copy ${what}` : `Move / rename ${what}`,
    label: 'To',
    value: names.length === 1 && kind === 'move' && !viaArchive ? joinPath(dest, names[0]) : dest,
    option: { label: ps.OVERWRITE_OPTION, checked: false },
    onSubmit: (to, force) => {
      to = to.trim()
      if (!to) return
      if (archive(to)) return run(ps.archiveCopyCmd(arg, to, kind === 'move', force))
      run(kind === 'copy' ? ps.copyCmd(arg, to, force, fs) : ps.moveCmd(arg, to, force, fs))
    },
    onJob:
      fs && !viaArchive
        ? (to, force) => {
            to = to.trim()
            if (!to) return
            // Jobs know no archives: a typed archive destination runs in the foreground instead.
            if (archive(to)) return run(ps.archiveCopyCmd(arg, to, kind === 'move', force))
            run(ps.jobCmd(kind === 'copy' ? 'Copy' : 'Move', arg, to, force))
          }
        : undefined,
  })
}

// ---------------------------------------------------------------- overwrite questions
// Copy-PcItem, Move-PcItem, the archive cmdlets and jobs ask before an existing file is overwritten (unless
// -Force). Questions queue up (several sessions or jobs may ask); the first shows once no dialog is open.

export function askOverwrite(this: Store, a: OverwriteAsk): void {
  this.overwriteAsks.push(a)
  if (this.state.dialog === null) this.openDialog(null)
}

/** Withdrawn questions (the command was stopped, the session closed): their dialog closes. */
export function dropOverwriteAsks(this: Store, which: (a: OverwriteAsk) => boolean): void {
  this.overwriteAsks = this.overwriteAsks.filter((a) => !which(a))
  const d = this.state.dialog
  if (d?.kind === 'overwrite' && which(d.ask)) this.openDialog(null)
}

/** The dialog's answer: the operation goes on, and the next question (if any) shows. */
export function answerOverwrite(this: Store, a: OverwriteAsk, answer: OverwriteAnswer): void {
  this.overwriteAsks = this.overwriteAsks.filter((x) => x !== a)
  this.openDialog(null)
  window.pc.overwriteAnswer(a.session, a.e.ask, answer).catch((e: Error) => this.flash(e.message))
}

/**
 * F8/Del follow the setting (Recycle Bin by default); Shift+F8/Shift+Del (`deletePermanent`) always do
 * the opposite.
 */
export function permanentDelete(this: Store, shift: boolean): boolean {
  return this.state.config.deleteToRecycleBin === shift
}

export function remove(this: Store, permanent: boolean): void {
  const names = this.targets()
  if (names.length === 0) return
  const blocked = driveOpBlocked(this.panel().pcDrive, 'remove') ?? this.archiveReadOnly(this.state.active)
  if (blocked) return this.flash(blocked)
  const side = this.state.active
  const connections = removeConnectionQuestion(this.panel(), names)
  if (connections) {
    const arg = this.pathsArg(names)
    const start = this.startNow()
    return this.openDialog({
      kind: 'confirm',
      title: 'Remove connection',
      message: connections,
      confirmLabel: 'Remove',
      danger: false,
      onConfirm: () => void this.runOnSelection(side, ps.deleteCmd(arg, true, false), start),
    })
  }
  const paths = names.map((n) => joinPath(this.panel().path, n))
  const start = this.startNow()
  this.removeDialog(permanent, names, this.pathsArg(names), this.panel().provider, (script) =>
    this.releaseIndex(paths, () => this.runOnSelection(side, script, start)),
  )
}

/** F8/Shift+F8: confirms, then hands the command to `run`. */
export function removeDialog(this: Store, permanent: boolean, names: string[], arg: string, provider: string, run: (script: string) => void): void {
  const fs = provider === 'FileSystem'
  const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
  this.openDialog({
    kind: 'confirm',
    title: permanent || !fs ? 'Delete permanently' : 'Delete',
    message: permanent || !fs ? `Delete ${what} permanently? This cannot be undone.` : `Move ${what} to the Recycle Bin?`,
    confirmLabel: 'Delete',
    danger: permanent || !fs,
    onConfirm: () => run(provider === 'Archive' ? ps.archiveRemoveCmd(arg) : ps.deleteCmd(arg, permanent, fs)),
    onJob: fs ? () => run(ps.jobCmd(permanent ? 'Delete' : 'Recycle', arg)) : undefined,
  })
}

/** Alt+F5: pack the selection into an archive (.zip proposed, the format dropdown changes the extension) in the other panel's folder. */
export function pack(this: Store): void {
  const side = this.state.active
  const p = this.panel()
  const names = this.targets()
  if (names.length === 0) return
  if (p.provider !== 'FileSystem' && p.provider !== 'Archive') return this.flash('Only files and folders can be packed')
  const o = this.panel(other(side))
  // Never propose an archive inside an archive: then the archive goes next to the source.
  const dir = o.provider === 'FileSystem' ? o.path : p.archive ? p.archive.replace(/[\\/][^\\/]*$/, '') : p.path
  const items = p.entries.filter((e) => e !== UP && names.includes(e.n))
  const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
  const arg = this.pathsArg(names)
  const start = this.startNow()
  // A compressed file without a container holds one file.
  const file = items.length === 1 && !items[0].d ? items[0].n : undefined
  const formats = PACK_FORMATS.filter((f) => file !== undefined || !f.single)
  this.openDialog({
    kind: 'input',
    title: `Pack ${what}`,
    label: 'Into archive',
    value: joinPath(/^[a-z]:$/i.test(dir) ? dir + '\\' : dir, ps.packName(items, p.path)),
    choice: {
      label: 'Format',
      key: 'f',
      none: 'Cannot be created',
      options: formats.map((f) => ({ value: f.ext, label: f.label })),
      of: (to) => {
        const ext = packExtension(to.trim())
        return formats.some((f) => f.ext === ext) ? ext : ''
      },
      apply: (to, ext) => withPackExtension(to.trim(), ext, file),
    },
    option: { label: 'Replace existing entries without asking', checked: false },
    onSubmit: (to, force) => {
      to = to.trim()
      if (!to) return
      // The cursor goes to the new archive in the panel that shows its folder.
      for (const s of [other(side), side]) {
        if (samePath(this.state[s].path, to.replace(/[\\/][^\\/]*$/, ''))) {
          this.pendingFocus[s] = to.split(/[\\/]/).pop() ?? null
          break
        }
      }
      this.runOnSelection(side, ps.packCmd(arg, to, force), start)
    },
    onJob: (to, force) => {
      to = to.trim()
      if (to) this.runOnSelection(side, ps.jobCmd('Pack', arg, to, force), start)
    },
  })
}

/**
 * Alt+F6: unpack. Selected archives are unpacked into the other panel's folder; inside an archive
 * the selected entries are copied out there.
 */
export function unpack(this: Store): void {
  const side = this.state.active
  const p = this.panel()
  const names = this.targets()
  if (names.length === 0) return
  const dest = this.panel(other(side)).path
  const arg = this.pathsArg(names)
  const start = this.startNow()
  if (p.provider === 'Archive') {
    const what = names.length === 1 ? `"${names[0]}"` : `${names.length} items`
    return this.openDialog({
      kind: 'input',
      title: `Unpack ${what}`,
      label: 'To folder',
      value: dest,
      option: { label: ps.OVERWRITE_OPTION, checked: false },
      onSubmit: (to, force) => to.trim() && this.runOnSelection(side, ps.archiveCopyCmd(arg, to.trim(), false, force), start),
      onJob: (to, force) => to.trim() && this.runOnSelection(side, ps.jobCmd('Extract', arg, to.trim(), force), start),
    })
  }
  const archives = names.filter(isArchiveName)
  if (p.provider !== 'FileSystem' || archives.length === 0) return this.flash('Select archives to unpack')
  if (archives.length < names.length) return this.flash('Only archives can be unpacked: deselect the other items')
  const what = archives.length === 1 ? `"${archives[0]}"` : `${archives.length} archives`
  this.openDialog({
    kind: 'input',
    title: `Unpack ${what}`,
    label: 'To folder',
    value: dest,
    option: { label: ps.OVERWRITE_OPTION, checked: false },
    option2: {
      label: archives.length === 1 ? `Into subfolder "${ps.unpackSubfolder(archives[0])}"` : 'Each into a subfolder named after its archive',
      checked: false,
      key: 's',
    },
    onSubmit: (to, force, sub) => {
      to = to.trim()
      if (!to) return
      // One archive into its own folder: the cursor goes to that folder in the panel that shows it.
      if (sub && archives.length === 1) {
        for (const s of [other(side), side]) {
          if (samePath(this.state[s].path, to)) {
            this.pendingFocus[s] = ps.unpackSubfolder(archives[0])
            break
          }
        }
      }
      this.runOnSelection(side, ps.unpackCmd(arg, to, force, sub), start)
    },
    onJob: (to, force, sub) => to.trim() && this.runOnSelection(side, ps.jobCmd('Unpack', arg, to.trim(), force, sub), start),
  })
}

/**
 * Alt+F7: results are written to the terminal and kept in $found (Find-PcItem -OutVariable found), then
 * shown in the list popup (Show-PcList $found).
 */
export function find(this: Store): void {
  const side = this.state.active
  const p = this.state[side]
  if (p.provider !== 'FileSystem' && p.provider !== 'Archive') return this.flash('Find searches file-system folders and archives')
  const start = this.startNow()
  this.openDialog({
    kind: 'find',
    title: 'Find files',
    folder: p.path,
    selected: p.selected.size,
    options: { ...this.lastFind, paths: p.path },
    onSubmit: (o, onlySelected) => {
      this.lastFind = o
      this.findList = { title: ps.findListTitle(o), text: ps.viewerFindText(o) }
      // "Search in" takes several folders separated by ';'.
      const typed = o.paths.split(';').map((s) => s.trim()).filter(Boolean)
      const paths = onlySelected && p.selected.size > 0 ? '$selPaths' : typed.map(ps.q).join(',') || ps.q(p.path)
      void this.run(ps.findAndShowCmd({ ...o, paths }), { start })
    },
  })
}

export function drives(this: Store, side: Side): void {
  window.pc
    .request('drives', {})
    .then((drives: DriveInfo[]) => {
      const plugins = drives.some((d) => d.provider === 'PcScript')
      const ordered = driveMenuOrder(drives)
      const targets = ordered.map(jumpTarget)
      const keys = jumpKeys(targets)
      const items: MenuItem[] = ordered.map((d, i) => ({
        label: driveMenuLabel(d),
        hint: driveMenuHint(d),
        jump: targets[i],
        keys: keys[i],
        // Icons only when plugin drives are listed, so the usual menu stays as it was.
        icon: plugins ? driveIcon(d) : undefined,
        run: () => {
          this.activate(side)
          void this.openDrive(side, d)
        },
      }))
      this.openDialog({ kind: 'menu', title: `Drive: ${side} panel`, items, filter: false })
    })
    .catch((e: Error) => this.flash(e.message))
}

/** Opens a drive chosen in the drive menu: the other panel's folder if it is on that drive, else the
 *  last folder visited there, else its root. Folders that no longer list are skipped quietly. */
export async function openDrive(this: Store, side: Side, drive: DriveInfo): Promise<void> {
  const candidates = driveCandidates(drive, this.state[other(side)].path, this.lastDirs)
  for (const [i, path] of candidates.entries()) {
    if (await this.load(side, path, { quiet: i < candidates.length - 1 })) return
  }
}
