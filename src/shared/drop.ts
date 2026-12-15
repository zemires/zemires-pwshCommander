// Virtual files dropped on a panel (Outlook attachments, a whole mail): they arrive with a name and content
// but no path, so main saves them in a temp folder first. Pure, unit-tested in drop.test.ts.

/** Largest chunk the renderer sends per IPC call; a file is streamed in chunks of this size. */
export const DROP_CHUNK = 4 * 1024 * 1024

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i

/**
 * A file name Windows accepts, from whatever the source app gave: no path separators, no `<>:"|?*` or
 * control characters (each becomes `_`), no trailing dots or spaces, not a reserved device name, at most
 * 200 characters (the extension kept). Empty → "attachment".
 */
export function safeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  let n = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '').trim()
  if (n === '' || /^\.+$/.test(n)) n = 'attachment'
  if (RESERVED.test(n)) n = `_${n}`
  if (n.length > 200) {
    const dot = n.lastIndexOf('.')
    const ext = dot > 0 && n.length - dot <= 20 ? n.slice(dot) : ''
    n = n.slice(0, 200 - ext.length).replace(/[. ]+$/, '') + ext
  }
  return n
}

/** `name`, or `name (2).ext`, `name (3).ext`… whichever is not in `taken` (compared case-insensitively). */
export function uniqueName(name: string, taken: Set<string>): string {
  const has = (n: string): boolean => taken.has(n.toLowerCase())
  if (!has(name)) return name
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  for (let i = 2; ; i++) {
    const n = `${stem} (${i})${ext}`
    if (!has(n)) return n
  }
}
