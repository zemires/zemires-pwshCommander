// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The item menu in the F3 viewer dialog: the viewed file's own right-click menu, run on that file alone.
import type { Entry, PcBinding } from '@shared/protocol'
import { joinPath, samePath, UP } from './entries'
import type { MenuNode } from './menu'

/** The entry of the panel's folder (`dir`) that a viewer shows (`path`): a file, not a folder or "..". */
export function viewedEntryIn(entries: readonly Entry[], dir: string, path: string): Entry | null {
  return entries.find((e) => e !== UP && !e.d && samePath(joinPath(dir, e.n), path)) ?? null
}

/**
 * The menu as the viewer shows it: without View (the file is open) and New folder (not about the file), nor the
 * separators that leaves at the ends or doubled.
 */
export function viewerMenuNodes(nodes: readonly MenuNode[]): MenuNode[] {
  const out: MenuNode[] = []
  for (const n of nodes) {
    if (!n.children && (n.action === 'view' || n.action === 'mkdir')) continue
    if (n.separator && (out.length === 0 || out[out.length - 1].separator)) continue
    out.push(n)
  }
  while (out.length > 0 && out[out.length - 1].separator) out.pop()
  return out
}

/**
 * How a menu entry runs from the viewer, once a command name is resolved to its binding (`binding`; none for a UI
 * action such as copy or delete):
 * - `action`: a UI action, as from the panel (one that opens a dialog takes the viewer's place).
 * - `prompt`: an agent prompt; the viewer closes, so the agent pane is in front.
 * - `leave`: PowerShell run quietly (by convention a plugin's dialog, which waits until no other dialog is open) or
 *   with the terminal focused; the viewer closes first.
 * - `stay`: PowerShell typed in the terminal; the viewer stays and shows the file again once it ran.
 */
export type ViewerRun = 'action' | 'prompt' | 'leave' | 'stay'

export function viewerRunKind(binding: PcBinding | undefined): ViewerRun {
  if (!binding) return 'action'
  if (binding.prompt) return 'prompt'
  if (!binding.script) return 'action'
  return binding.silent || binding.terminal ? 'leave' : 'stay'
}
