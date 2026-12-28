// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useSyncExternalStore } from 'react'
import type { Entry } from '@shared/protocol'
import type { IconRequest } from '@shared/ipc'
import { joinPath } from './entries'

/** File types whose icon is embedded in or specific to the file itself. */
const OWN_ICON = new Set(['exe', 'ico', 'lnk', 'url', 'cur', 'ani', 'msc', 'cpl', 'scr', 'appref-ms', 'website'])

/**
 * Cache key for an entry's shell icon. Most files share their extension's icon; folders share
 * one icon unless they are customised (desktop.ini folders carry the read-only or system attribute).
 * Returns null for entries without a file-system icon (other providers).
 */
export function iconKey(e: Entry, dir: string, provider: string): IconRequest | null {
  if (e.d && provider !== 'FileSystem') return DIR
  // Files inside zip archives get their extension's icon (nothing on disk to ask for its own).
  if (provider === 'Archive') return extIcon(e.n, joinPath(dir, e.n))
  if (provider !== 'FileSystem') return null
  const path = joinPath(dir, e.n)
  if (e.d) return e.a.includes('r') || e.a.includes('s') ? { key: path.toLowerCase(), path, kind: 'path' } : DIR
  const dot = e.n.lastIndexOf('.')
  const ext = dot > 0 ? e.n.slice(dot + 1).toLowerCase() : ''
  if (OWN_ICON.has(ext)) return { key: path.toLowerCase(), path, kind: 'path' }
  return extIcon(e.n, path)
}

function extIcon(name: string, path: string): IconRequest {
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return { key: ext ? `.${ext}` : 'noext', path, kind: 'ext' }
}

/** Generic folder icon; also used for containers of other providers (registry keys...). */
const DIR: IconRequest = { key: 'dir', path: 'folder', kind: 'dir' }

const cache = new Map<string, string>()
const inflight = new Set<string>()
let queue: IconRequest[] = []
let scheduled = false
let version = 0
const listeners = new Set<() => void>()

function flush(): void {
  scheduled = false
  const batch = queue
  queue = []
  if (batch.length === 0) return
  void window.pc
    .icons(batch)
    .then((res) => {
      // Missing keys count as "no icon": never re-request in a loop.
      for (const r of batch) cache.set(r.key, res[r.key] ?? '')
    })
    .catch(() => {
      for (const r of batch) cache.set(r.key, '')
    })
    .finally(() => {
      for (const r of batch) inflight.delete(r.key)
      version++
      for (const l of listeners) l()
    })
}

/** Icon data URL for a key: a string when known ("" = none), undefined while it is being fetched. */
export function getIcon(req: IconRequest): string | undefined {
  const hit = cache.get(req.key)
  if (hit !== undefined) return hit
  if (!inflight.has(req.key)) {
    inflight.add(req.key)
    queue.push(req)
    if (!scheduled) {
      scheduled = true
      setTimeout(flush, 0)
    }
  }
  return undefined
}

/** The icon a name's type has in the cache already ('' = none known); never fetched, so viewer windows may ask too. */
export function peekIcon(name: string, dir: boolean): string {
  return cache.get(dir ? DIR.key : extIcon(name, name).key) ?? ''
}

/** Re-render when newly fetched icons arrive. */
export function useIconVersion(): number {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => version,
    () => version,
  )
}
