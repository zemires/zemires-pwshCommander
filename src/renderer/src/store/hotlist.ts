// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The directory hotlist (Ctrl+D) and adding or removing the current folder (hotlistAdd).
import type { HotlistItemsResult } from '@shared/protocol'
import { hotlistRows, inHotlist, toggleHotlist as toggledList } from '../lib/hotlist'
import { keyHints } from '../lib/keys'
import { TOOLBAR_ICONS } from '../lib/toolbar'
import type { Store } from './index'
import type { Dialog, MenuItem } from './types'

/**
 * Opens the hotlist at once with what is known (the user's folders, keys.ps1 and plugin entries, the common
 * folders from last time) and fills in the rest as the bridge answers: the common folders, and the entries
 * of Add-PcHotlistItem -Items scriptblocks.
 */
export function openHotlist(this: Store): void {
  const side = this.state.active
  const panelPath = this.panel().path
  const config = this.state.config
  const plugins = this.state.keysDef?.hotlist ?? []
  const scripts = plugins.filter((h) => h.script).map((h) => h.script!)
  let dynamic: (HotlistItemsResult | null)[] = scripts.map(() => null)
  const hint = keyHints(this.keymap).get('hotlistAdd')

  const items = (): MenuItem[] => {
    const rows = hotlistRows({ user: config.hotlist, plugins, dynamic, folders: this.hotlistFoldersCache, common: config.hotlistFolders })
    const list: MenuItem[] = rows.map((r) =>
      r.kind === 'path'
        ? { label: r.label, detail: r.detail, icon: r.icon, run: () => void this.load(side, r.path) }
        : { label: r.label, heading: r.kind === 'heading', note: r.kind === 'note', run: () => undefined },
    )
    // After the user's folders: add or remove the panel's folder, and edit the list.
    const at = config.hotlist.length
    const here: MenuItem[] = panelPath
      ? [
          inHotlist(config.hotlist, panelPath)
            ? { label: 'Remove current folder', detail: panelPath, hint, icon: { path: TOOLBAR_ICONS.minus }, run: () => void this.toggleHotlist(panelPath) }
            : { label: 'Add current folder', detail: panelPath, hint, icon: { path: TOOLBAR_ICONS.plus }, run: () => void this.toggleHotlist(panelPath) },
        ]
      : []
    here.push({ label: 'Edit hotlist in config.json…', icon: { path: TOOLBAR_ICONS.edit }, run: () => void window.pc.openConfig() })
    list.splice(at, 0, ...here)
    return list
  }

  let shown: Dialog = { kind: 'menu', title: 'Directory hotlist', items: items(), filter: true }
  this.openDialog(shown)
  // Only while this hotlist is still the open dialog.
  const refresh = (): void => {
    if (this.state.dialog !== shown) return
    shown = { ...shown, items: items() } as Dialog
    this.set({ dialog: shown })
  }

  if (config.hotlistFolders)
    window.pc
      .request('hotlistFolders', { scriptsPath: config.agent.scriptsPath })
      .then((folders) => {
        this.hotlistFoldersCache = folders
        refresh()
      })
      .catch((err: unknown) => console.warn('[hotlist] common folders:', err))
  if (scripts.length > 0)
    window.pc
      .request('hotlistItems', { scripts })
      .then((results) => {
        dynamic = scripts.map((_, i) => results[i] ?? { items: [], error: 'no answer' })
        refresh()
      })
      .catch((err: unknown) => {
        const error = err instanceof Error ? err.message : String(err)
        dynamic = scripts.map(() => ({ items: [], error }))
        refresh()
      })
}

/** Adds the folder to the hotlist (config.hotlist), or removes it when it is there; the active panel's by default. */
export async function toggleHotlist(this: Store, path?: string): Promise<void> {
  const target = path ?? this.panel().path
  if (!target) return
  const { list, added } = toggledList(this.state.config.hotlist, target)
  await this.saveConfig({ hotlist: list })
  this.flash(added ? `Added to the hotlist: ${target}` : `Removed from the hotlist: ${target}`)
}
