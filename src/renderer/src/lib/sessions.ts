import { samePath } from './entries'

/**
 * A terminal tab's title: the session's location, with the home folder as "~" and no trailing
 * separator (except on a root). "pwsh" until the session has said where it is.
 */
export function sessionLabel(location: string, home: string): string {
  if (!location) return 'pwsh'
  let loc = location
  if (loc.length > 3 && /[\\/]$/.test(loc) && !/^[^\\/]*:[\\/]$/.test(loc)) loc = loc.slice(0, -1)
  if (home) {
    if (samePath(loc, home)) return '~'
    const h = home.replace(/[\\/]$/, '')
    if (loc.length > h.length && /[\\/]/.test(loc[h.length]) && samePath(loc.slice(0, h.length), h)) return '~' + loc.slice(h.length)
  }
  return loc
}
