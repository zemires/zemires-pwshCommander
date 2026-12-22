// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

/** Plugin drives (Register-PcDrive, provider "PcScript") in the renderer: the drive menu and their operations. Pure. */
import type { DriveInfo, PcDriveInfo, PcDriveOp } from '@shared/protocol'
import { TOOLBAR_ICONS, toolbarIcon, type ToolbarIcon } from './toolbar'

const RANK: Record<string, number> = { FileSystem: 0, PcScript: 1 }

/** The drive menu's order: disks, then plugin drives, then the other providers' drives; each group as listed. */
export function driveMenuOrder(drives: readonly DriveInfo[]): DriveInfo[] {
  return drives
    .map((d, i) => ({ d, i, r: RANK[d.provider] ?? 2 }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.d)
}

const described = (d: DriveInfo): boolean => d.provider === 'FileSystem' || d.provider === 'PcScript'

export function driveMenuLabel(d: DriveInfo): string {
  return described(d) ? `${d.name}:  ${d.description ?? ''}`.trim() : `${d.name}:`
}

export function driveMenuHint(d: DriveInfo): string {
  if (d.provider === 'FileSystem') return d.free != null ? `${Math.round(d.free / 2 ** 30)} GB free` : ''
  return d.provider === 'PcScript' ? 'plugin' : d.provider
}

/**
 * A drive's icon in the menu: a plugin drive's -Icon (a toolbar icon name or a glyph), a cloud folder's drive
 * (FileSystem, `cloud` from the bridge), else the drive icon.
 */
export function driveIcon(d: DriveInfo): ToolbarIcon {
  const icon = d.provider === 'PcScript' || d.provider === 'FileSystem' ? d.icon?.trim() : ''
  if (icon) {
    const shown = toolbarIcon({ title: d.name, icon })
    // toolbarIcon falls back to its generic icon for an unknown name: a drive shows the drive icon instead.
    if ('glyph' in shown || shown.path !== TOOLBAR_ICONS.code || icon.toLowerCase() === 'code') return shown
  }
  return { path: TOOLBAR_ICONS.drive }
}

const OPS: Record<PcDriveOp, { what: string; param: string }> = {
  remove: { what: 'delete here', param: '-Remove' },
  rename: { what: 'rename here', param: '-Rename' },
  newItem: { what: 'create items here', param: '-NewItem' },
  copy: { what: 'copy from here', param: '-Copy' },
  read: { what: 'view items here', param: '-Read' },
}

/** Why an operation cannot run on a plugin drive (the message to flash), or null when it can or it is no plugin drive. */
export function driveOpBlocked(d: PcDriveInfo | null | undefined, op: PcDriveOp): string | null {
  if (!d || d.ops.includes(op)) return null
  return `${d.name}: cannot ${OPS[op].what} (the plugin gives no ${OPS[op].param})`
}

/**
 * A listing failed because its folder no longer exists (PowerShell's ItemNotFound: a process that exited, in
 * Proc:), as opposed to a passing failure such as a network blip.
 */
export function folderGone(err: Error): boolean {
  return /Cannot find path .* because it does not exist/i.test(err.message)
}
