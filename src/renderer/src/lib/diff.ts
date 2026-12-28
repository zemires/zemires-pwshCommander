// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The lines of a diff or patch (#191): what each one is, and its line numbers from the hunk headers. Pure.

/** `note`: "\ No newline at end of file". */
export type DiffKind = 'add' | 'del' | 'hunk' | 'file' | 'note' | 'context'

export interface DiffLine {
  kind: DiffKind
  /** The whole line as it is in the text, its marker included, without the line end. */
  text: string
  /** Line numbers in the old and the new file, where the hunk header gave them. */
  old?: number
  new?: number
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const FILE = /^(?:diff |index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename |copy |Binary files |GIT binary patch)/

/** Whether a fence's language is a diff. */
export const isDiffFence = (lang: string): boolean => /^(?:diff|patch)$/i.test(lang)

/**
 * The lines of `text`. Inside a hunk its header's counts decide what `--- x` is (a removed `-- x`, or the next file);
 * a snippet without hunk headers, or with wrong counts, is still coloured by its markers.
 */
export function diffLines(text: string): DiffLine[] {
  // What the current hunk still has to come, and the next numbers; null: no numbers known.
  let oldLeft = 0
  let newLeft = 0
  let at: { old: number; new: number } | null = null
  return text.split(/\r\n?|\n/).map((line): DiffLine => {
    if (line.startsWith('@@')) {
      const m = HUNK.exec(line)
      at = m ? { old: Number(m[1]), new: Number(m[3]) } : null
      oldLeft = m ? Number(m[2] ?? 1) : 0
      newLeft = m ? Number(m[4] ?? 1) : 0
      return { kind: 'hunk', text: line }
    }
    const inHunk = oldLeft > 0 || newLeft > 0
    if (line.startsWith('\\')) return { kind: 'note', text: line }
    if ((!inHunk && FILE.test(line)) || line.startsWith('diff --git ')) {
      at = null
      oldLeft = newLeft = 0
      return { kind: 'file', text: line }
    }
    if (line.startsWith('+')) {
      newLeft--
      return { kind: 'add', text: line, ...(at ? { new: at.new++ } : {}) }
    }
    if (line.startsWith('-')) {
      oldLeft--
      return { kind: 'del', text: line, ...(at ? { old: at.old++ } : {}) }
    }
    // Outside a hunk an unmarked line (a commit message, the text's empty last line) has no number.
    if (!inHunk) return { kind: 'context', text: line }
    oldLeft--
    newLeft--
    return { kind: 'context', text: line, ...(at ? { old: at.old++, new: at.new++ } : {}) }
  })
}
