// Drops in the Tauri build. `dragDropEnabled: false` leaves drops to WebView2 itself, as Chromium does in
// Electron: Panel.tsx and Terminal.tsx get real HTML drag events with the source's allowed effects, Shift and
// hover feedback, and virtual files (Outlook attachments) arrive as temp files. Only a File's path is
// hidden from the page: Rust reads it from the Files posted along with a message (src-tauri/src/drop_paths.rs).

/** The part of `window.chrome.webview` this needs. */
export interface WebviewMessaging {
  postMessageWithAdditionalObjects(message: unknown, objects: unknown[]): void
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void
}

/** The paths of dropped Files ("" for one without), as window.pc.pathsForFiles. */
export function createPathLookup(webview: WebviewMessaging | undefined, timeoutMs = 5000): (files: File[]) => Promise<string[]> {
  const waiting = new Map<number, (paths: string[]) => void>()
  let next = 1
  webview?.addEventListener('message', (ev) => {
    const d = ev.data as { pcPaths?: unknown; paths?: unknown } | null
    if (typeof d?.pcPaths !== 'number' || !Array.isArray(d.paths)) return
    const done = waiting.get(d.pcPaths)
    waiting.delete(d.pcPaths)
    done?.(d.paths.map((p) => (typeof p === 'string' ? p : '')))
  })
  return (files) => {
    const none = files.map(() => '')
    if (!webview || files.length === 0) return Promise.resolve(none)
    const id = next++
    return new Promise<string[]>((resolve) => {
      // An answer that never comes (no handler in Rust) leaves the files without paths, not the drop hanging.
      const timer = setTimeout(() => {
        waiting.delete(id)
        resolve(none)
      }, timeoutMs)
      waiting.set(id, (paths) => {
        clearTimeout(timer)
        resolve(files.map((_, i) => paths[i] ?? ''))
      })
      // A string: see src-tauri/src/drop_paths.rs.
      webview.postMessageWithAdditionalObjects(`pcPaths:${id}`, files)
    })
  }
}

/**
 * A file dropped where nothing takes it would make WebView2 open it in place of the app (Electron refuses
 * that navigation in main). Drags carrying files are refused there instead: no drop cursor, no drop.
 */
export function refuseStrayDrops(target: Pick<Window, 'addEventListener'>): void {
  const files = (ev: DragEvent): boolean => ev.dataTransfer?.types.includes('Files') === true
  target.addEventListener('dragover', (ev) => {
    if (ev.defaultPrevented || !files(ev)) return
    ev.preventDefault()
    ev.dataTransfer!.dropEffect = 'none'
  })
  target.addEventListener('drop', (ev) => {
    if (!ev.defaultPrevented && files(ev)) ev.preventDefault()
  })
}
