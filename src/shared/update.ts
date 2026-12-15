// Automatic updates: pure helpers shared by main (src/main/updater.ts) and the renderer, free of Electron.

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
  /** Downloaded and verified (SHA-512): a restart, or quitting the app, installs it. */
  | { status: 'ready'; version: string }
  | { status: 'error'; message: string }

function parseUrl(raw: string): URL | undefined {
  try {
    return new URL(raw)
  } catch {
    return undefined
  }
}

export const isLoopback = (url: URL): boolean => url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'

/**
 * The update feed: `PWSHCMD_UPDATE_URL` (tests, a mirror) or the `url` electron-builder wrote into
 * `resources/app-update.yml` from electron-builder.yml's `publish`. Only https, or http on loopback for tests.
 * In a packaged app the variable counts only when it points at loopback (local feed tests): anything that can
 * set the user's environment must not be able to redirect updates to another server.
 */
export function resolveFeedUrl(
  env: Record<string, string | undefined>,
  appUpdateYml: string | undefined,
  isPackaged: boolean,
): string | undefined {
  let override = env.PWSHCMD_UPDATE_URL?.trim()
  if (override && isPackaged) {
    const u = parseUrl(override)
    if (!u || !isLoopback(u)) override = undefined
  }
  const raw = override || appUpdateYml?.match(/^url:\s*['"]?([^'"\s]+)['"]?\s*$/m)?.[1]
  if (!raw) return undefined
  const url = parseUrl(raw)
  if (!url) return undefined
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) return undefined
  return url.href.replace(/\/+$/, '')
}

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
