// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Gallery thumbnails (#163): which thumbnail an item gets, the size buckets, and a loader that asks the bridge's
// `thumbs` op for the tiles on screen only. Pure apart from the loader, which only calls the fetch it is given,
// so the viewer window (no store, no session) uses it as the panels do.
import { useSyncExternalStore } from 'react'
import type { ThumbRequest } from '@shared/protocol'
import { mediaType, mediaUrl } from '@shared/media'
import { THUMB_MAX, THUMB_MIN } from '@shared/ipc'
import { joinPath } from './entries'

/** The sizes the bridge renders (Thumbs.Buckets in Thumbs.cs): a tile asks for the bucket at or above its size. */
export const THUMB_BUCKETS: readonly number[] = [64, 96, 128, 192, 256, 384, 512]

/** The sizes thumbBigger / thumbSmaller and Ctrl+wheel step through. */
export const THUMB_STEPS: readonly number[] = [48, 64, 80, 96, 128, 160, 192, 256, 320, 384, 448, 512]

/** The bucket for a tile of `size` CSS px on a screen of `dpr` device pixels per CSS px. */
export function thumbBucket(size: number, dpr = 1): number {
  const px = size * Math.max(1, dpr)
  return THUMB_BUCKETS.find((b) => b >= px) ?? THUMB_BUCKETS[THUMB_BUCKETS.length - 1]
}

/** A size kept within the slider's range, in whole px. */
export function clampThumb(size: number): number {
  return Math.round(Math.min(THUMB_MAX, Math.max(THUMB_MIN, size)))
}

/** The next step larger (dir 1) or smaller (-1) than size. */
export function stepThumb(size: number, dir: 1 | -1): number {
  if (dir > 0) return THUMB_STEPS.find((s) => s > size) ?? THUMB_MAX
  return [...THUMB_STEPS].reverse().find((s) => s < size) ?? THUMB_MIN
}

/** Video files get a play mark on their tile. */
export function isVideo(name: string): boolean {
  return mediaType(name)?.kind === 'video'
}

/** An item of a folder: name, folder or not, size and time (Entry and GalleryItem both fit). */
export interface ThumbItem {
  n: string
  d?: boolean
  s: number
  m: number
}

/**
 * What to ask for an item of a folder of `provider`: on disk its own thumbnail (images, video frames…, else its
 * icon); in a zip, images are extracted for one and other entries get their type's icon; other providers (Az:,
 * S3:, the registry…) never download: their type's icon. Folders get the folder icon.
 */
export function thumbRequest(e: ThumbItem, dir: string, provider: string): ThumbRequest {
  if (e.d) return { path: 'folder', kind: 'dir' }
  const path = joinPath(dir, e.n)
  if (provider === 'FileSystem') return { path, kind: 'file' }
  if (provider === 'Archive' && mediaType(e.n)?.kind === 'image') return { path, kind: 'file' }
  return { path: e.n, kind: 'ext' }
}

/** The cache key of a request at a bucket: shared per type for icons, per file (and its size and time) otherwise. */
export function thumbKey(r: ThumbRequest, e: ThumbItem, bucket: number): string {
  if (r.kind === 'dir') return `dir|${bucket}`
  if (r.kind === 'ext') {
    const dot = r.path.lastIndexOf('.')
    return `ext:${dot > 0 ? r.path.slice(dot).toLowerCase() : ''}|${bucket}`
  }
  return `${r.path.toLowerCase()}|${e.s}|${e.m}|${bucket}`
}

/** The bridge's thumbs op, as the caller reaches it (the active session, or a viewer window's own requests). */
export type ThumbFetch = (items: ThumbRequest[], size: number) => Promise<{ thumbs: (string | null)[]; pending?: number[] }>

interface Wanted {
  key: string
  req: ThumbRequest
}

/** Requests per bridge call, and calls at once (the bridge renders on two threads). */
const BATCH = 12
const PARALLEL = 2
/** The most thumbnails remembered; past it the cache starts again (the bridge's disk cache stays). */
const CACHE_MAX = 20_000
/**
 * A thumbnail Windows is still making (a OneDrive file fetched from the cloud, usually under a second) is asked
 * for again after RETRY_MS, while it is still on screen, at most RETRY_MAX times; its icon shows meanwhile.
 */
export const RETRY_MS = 700
export const RETRY_MAX = 10

/**
 * Thumbnails by key: a pcmedia: URL, '' when there is none (the tile shows its small icon), undefined while asked
 * for. `want` names what is on screen now, replacing what was waiting, so scrolling away drops stale work.
 */
export class ThumbLoader {
  private cache = new Map<string, string>()
  private queue: Wanted[] = []
  private inflight = new Set<string>()
  private running = 0
  private bucket = 0
  private version = 0
  private listeners = new Set<() => void>()
  /** Thumbnails still being made, by key: their request and how often they were asked for. */
  private pending = new Map<string, { req: ThumbRequest; tries: number }>()
  /** What the last `want` named: only those are asked for again. */
  private wanted = new Set<string>()
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private fetch: ThumbFetch) {}

  get(key: string): string | undefined {
    return this.cache.get(key)
  }

  /** The items on screen (first the visible ones), all at one bucket; replaces what was waiting. */
  want(items: Wanted[], bucket: number): void {
    const seen = new Set<string>()
    this.queue = items.filter((w) => {
      if (seen.has(w.key) || this.cache.has(w.key) || this.inflight.has(w.key)) return false
      seen.add(w.key)
      return true
    })
    this.wanted = new Set(items.map((w) => w.key))
    this.bucket = bucket
    this.pump()
  }

  /** Asks again for the pending thumbnails still on screen; the others wait until they are wanted again. */
  private retry(): void {
    this.retryTimer = null
    for (const [key, p] of this.pending) {
      if (!this.wanted.has(key) || this.inflight.has(key) || this.queue.some((w) => w.key === key)) continue
      this.queue.push({ key, req: p.req })
    }
    this.pump()
  }

  private pump(): void {
    while (this.running < PARALLEL && this.queue.length > 0) {
      const batch = this.queue.splice(0, BATCH)
      const bucket = this.bucket
      for (const w of batch) this.inflight.add(w.key)
      this.running++
      this.fetch(
        batch.map((w) => w.req),
        bucket,
      )
        .then(
          (r) => {
            const pending = new Set(r.pending ?? [])
            batch.forEach((w, i) => {
              this.put(w.key, r.thumbs[i] ? mediaUrl(r.thumbs[i]) : '')
              this.settle(w, pending.has(i))
            })
          },
          () =>
            batch.forEach((w) => {
              this.put(w.key, '')
              this.pending.delete(w.key)
            }),
        )
        .finally(() => {
          for (const w of batch) this.inflight.delete(w.key)
          this.running--
          this.version++
          for (const l of this.listeners) l()
          this.pump()
        })
    }
  }

  /** A pending thumbnail is asked for again (up to RETRY_MAX times); a finished one is done. */
  private settle(w: Wanted, pending: boolean): void {
    const tries = (this.pending.get(w.key)?.tries ?? 0) + 1
    if (!pending || tries > RETRY_MAX) {
      this.pending.delete(w.key)
      return
    }
    this.pending.set(w.key, { req: w.req, tries })
    if (this.retryTimer === null) this.retryTimer = setTimeout(() => this.retry(), RETRY_MS)
  }

  private put(key: string, url: string): void {
    if (this.cache.size >= CACHE_MAX) this.cache.clear()
    this.cache.set(key, url)
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  getVersion = (): number => this.version
}

/** Re-render when thumbnails arrive. */
export function useThumbVersion(loader: ThumbLoader): number {
  return useSyncExternalStore(loader.subscribe, loader.getVersion)
}
