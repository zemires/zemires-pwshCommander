// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The page's build (the renderer), which `tauri dev` serves and `tauri build` bundles (src-tauri/tauri.conf.json).
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Tauri sends its own CSP (tauri.conf.json `app.security.csp`, with the IPC origins added). The
// <meta> policy in index.html would block Tauri's IPC, so it is left out of this build.
const dropMetaCsp: Plugin = {
  name: 'drop-meta-csp',
  transformIndexHtml: (html) => html.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>\s*/i, ''),
}

// The viewer's media URLs: every import of src/shared/media.ts gets platform/media.ts instead (its
// mediaUrl points at http://pcmedia.localhost/), except platform/media.ts's own import of it.
const sharedMedia = resolve(import.meta.dirname, 'src/shared/media.ts')
const tauriMedia = resolve(import.meta.dirname, 'src/renderer/src/platform/media.ts')
const same = (a: string, b: string): boolean => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
const tauriMediaUrl: Plugin = {
  name: 'tauri-media-url',
  enforce: 'pre',
  async resolveId(source, importer, options) {
    if (!importer || same(importer, tauriMedia)) return null
    const r = await this.resolve(source, importer, { ...options, skipSelf: true })
    return r && same(r.id, sharedMedia) ? tauriMedia : null
  },
}

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/renderer'),
  plugins: [react(), dropMetaCsp, tauriMediaUrl],
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  clearScreen: false,
  server: { port: 5174, strictPort: true },
  build: {
    outDir: resolve(import.meta.dirname, 'out/tauri'),
    emptyOutDir: true,
    target: 'es2023',
  },
})
