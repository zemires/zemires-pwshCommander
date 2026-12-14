// Virtual files dropped on a panel (Outlook attachments): the renderer streams their bytes here in chunks,
// they are written to a temp folder of their own, and the renderer then types Copy-PcItem from there.

import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeFileName, uniqueName } from '../shared/drop'

/** Marks a file as downloaded from the Internet, as Explorer does for an Outlook attachment it saves. */
const MOTW = '[ZoneTransfer]\r\nZoneId=3\r\n'

/** Temp folders older than this are removed when the app starts. */
const MAX_AGE = 24 * 3600 * 1000

interface Drop {
  dir: string
  /** Index of the dropped file → its full path, once its first chunk arrived. */
  files: Map<number, string>
  taken: Set<string>
}

export class DropFiles {
  private drops = new Map<number, Drop>()
  private next = 1

  constructor(private readonly root: string) {}

  /** Removes the temp folders of earlier runs that are older than a day (in the background, best effort). */
  sweep(): void {
    let names: string[]
    try {
      names = readdirSync(this.root)
    } catch {
      return
    }
    for (const n of names) {
      const p = join(this.root, n)
      try {
        if (Date.now() - statSync(p).mtimeMs > MAX_AGE) rmSync(p, { recursive: true, force: true })
      } catch {
        /* in use or gone */
      }
    }
  }

  /** A new temp folder for one drop; returns its id. */
  start(): number {
    const id = this.next++
    const dir = join(this.root, `${process.pid}-${Date.now()}-${id}`)
    mkdirSync(dir, { recursive: true })
    this.drops.set(id, { dir, files: new Map(), taken: new Set() })
    return id
  }

  /**
   * Writes a chunk of file `index` of drop `id`: the first chunk creates the file (its name made safe and
   * unique in the folder, with a Mark of the Web), later ones append. Returns the file's full path.
   */
  write(id: number, index: number, name: string, data: Uint8Array): string {
    const drop = this.drops.get(id)
    if (!drop) throw new Error('Unknown drop')
    let path = drop.files.get(index)
    if (path === undefined) {
      const n = uniqueName(safeFileName(name), drop.taken)
      drop.taken.add(n.toLowerCase())
      path = join(drop.dir, n)
      drop.files.set(index, path)
      writeFileSync(path, data, { flag: 'wx' })
      try {
        writeFileSync(`${path}:Zone.Identifier`, MOTW)
      } catch {
        /* not NTFS: no alternate data streams */
      }
    } else appendFileSync(path, data)
    return path
  }

  /** Forgets a drop (its files stay until the next start's sweep: the typed copy may still be reading them). */
  end(id: number): void {
    this.drops.delete(id)
  }
}
