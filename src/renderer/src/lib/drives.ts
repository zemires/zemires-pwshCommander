// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

/** Drive menu (Ctrl+D / Alt+F1/F2): which folder a chosen drive opens. Pure, for tests. */

/** The drive name a path is on ("c" for `C:\x`, "hkcu" for `HKCU:\Software`), lower case; '' for UNC and other paths. */
export function driveKey(path: string): string {
  const m = /^([^\\/:]+):/.exec(path)
  return m ? m[1].toLowerCase() : ''
}

/**
 * Folders to try, in order, when a drive is chosen for a panel: the other panel's folder when it is on
 * that drive, else the last folder visited on that drive, then the drive's root.
 */
export function driveCandidates(drive: { name: string; path: string }, otherPath: string, lastDirs: ReadonlyMap<string, string>): string[] {
  const key = drive.name.toLowerCase()
  const out: string[] = []
  if (driveKey(otherPath) === key) out.push(otherPath)
  else {
    const last = lastDirs.get(key)
    if (last) out.push(last)
  }
  out.push(drive.path)
  return out.filter((p, i) => out.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i)
}
