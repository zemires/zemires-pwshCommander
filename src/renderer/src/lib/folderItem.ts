// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The item menu on a panel's path (right click): the panel's own folder as an item, as its parent folder lists it.
import type { Entry, PcMenuItem } from '@shared/protocol'
import type { Panel } from '../store/types'
import { samePath } from './entries'

export interface FolderItem {
  /** The folder's path; in an archive's root, the archive file's. */
  path: string
  entry: Entry
  /** The parent folder's panel with this item alone, at the cursor. For a root (no parent): the root, without items. */
  panel: Panel
}

export function folderItem(p: Panel): FolderItem {
  // An archive's root is a file on disk to its parent folder.
  const file = p.provider === 'Archive' && samePath(p.path, p.archive)
  const path = file ? p.archive : p.path
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  const entry: Entry = { n: p.parent ? name : path, d: !file, s: -1, m: 0, a: '' }
  const own = file ? { provider: 'FileSystem', archive: '', archiveWrite: true } : {}
  const panel: Panel = { ...p, ...own, path: p.parent ?? path, entries: p.parent ? [entry] : [], cursor: 0, selected: new Set() }
  return { path, entry, panel }
}

/** These act on rows of the panel, or open the folder that is open. */
const NEVER = new Set(['open', 'toggleSelect', 'toggleSelectSize'])
/** A root (a drive) is no item that can be copied, renamed or packed. */
const NOT_ON_ROOT = new Set(['copy', 'copyHere', 'move', 'rename', 'delete', 'deletePermanent', 'pack', 'unpack', 'clipboardCopy', 'clipboardCut', 'copyPaths', 'nameToCmd'])

/** The menu entries that make sense on the panel's own folder. */
export function folderMenuDefs(defs: readonly PcMenuItem[], root: boolean): PcMenuItem[] {
  return defs.filter((d) => !d.action || !(NEVER.has(d.action) || (root && NOT_ON_ROOT.has(d.action))))
}

/** These run in the parent folder with the cursor on the folder: pwsh cannot rename, move or delete the folder it is in. */
export const FROM_PARENT: ReadonlySet<string> = new Set(['rename', 'move', 'delete', 'deletePermanent'])
