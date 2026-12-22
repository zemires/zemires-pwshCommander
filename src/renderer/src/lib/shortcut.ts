// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { ShortcutInfo } from '@shared/protocol'
import { isArchiveName } from '@shared/archives'

/** Enter on a Windows shortcut (#134): what to do once the bridge's `shortcut` op says where it points. */
export type ShortcutStep =
  /** A folder (or an archive, which opens like one): list it in the active panel. */
  | { kind: 'load'; path: string }
  /** A file, program, URL or virtual folder: open the shortcut itself with its association, as before. */
  | { kind: 'open' }
  /** The target is gone: say so instead of Explorer's "missing shortcut" dialog. */
  | { kind: 'flash'; message: string }

export function isShortcut(name: string): boolean {
  return /\.lnk$/i.test(name)
}

export function shortcutStep(info: ShortcutInfo): ShortcutStep {
  if (info.target && info.kind === 'folder') return { kind: 'load', path: info.target }
  if (info.target && info.kind === 'file' && isArchiveName(info.target)) return { kind: 'load', path: info.target }
  if (info.kind === 'missing') return { kind: 'flash', message: `The shortcut's target no longer exists: ${info.target ?? ''}` }
  return { kind: 'open' }
}
