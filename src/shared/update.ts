// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Automatic updates: pure helpers used by the renderer (the updater itself is src-tauri/src/updater.rs).

/** What the app shows about updates (top-bar chip, About dialog). */
export type UpdateState =
  /** Not packaged, or no update URL. */
  | { status: 'disabled' }
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'none' }
  /** A newer version is on the server; nothing is downloaded until the user agrees. */
  | { status: 'available'; version: string }
  | { status: 'downloading'; version: string; percent: number }
  /** Downloaded and verified (minisign signature): a restart, or quitting the app, installs it. */
  | { status: 'ready'; version: string }
  | { status: 'error'; message: string }

/**
 * Whether a version found by an automatic check is put to the user: not when they skipped that version
 * (config `skippedUpdate`, kept across runs) or answered "Later" for it in this run (asked again at the next
 * start). A check the user started asks whatever the version.
 */
export function shouldAskUpdate(version: string, o: { manual: boolean; skipped: string; deferred: string }): boolean {
  if (o.manual) return true
  return version !== o.skipped && version !== o.deferred
}

/** One line for the About dialog and the palette's "Check for updates". */
export function updateText(s: UpdateState): string {
  switch (s.status) {
    case 'disabled':
      return 'Automatic updates are off in this build.'
    case 'idle':
      return 'Updates are checked at start-up and every few hours.'
    case 'checking':
      return 'Checking for updates…'
    case 'none':
      return 'pwshCommander is up to date.'
    case 'available':
      return `Version ${s.version} is available.`
    case 'downloading':
      return `Downloading version ${s.version}… ${s.percent}%`
    case 'ready':
      return `Version ${s.version} is ready: restart to install it.`
    case 'error':
      return `Could not check for updates: ${s.message}`
  }
}
