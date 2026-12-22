// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// src/shared/media.ts for the Tauri build: vite.tauri.config.ts resolves every import of that module to
// this one (except this file's own), so only mediaUrl changes. WebView2 serves a custom scheme `x` at
// http://x.localhost/ (src-tauri/src/media.rs registers pcmedia).
export * from '../../../shared/media'
import { MEDIA_SCHEME } from '../../../shared/media'

export function mediaUrl(path: string, version?: string): string {
  const url = `http://${MEDIA_SCHEME}.localhost/${encodeURIComponent(path)}`
  return version ? `${url}?v=${encodeURIComponent(version)}` : url
}
