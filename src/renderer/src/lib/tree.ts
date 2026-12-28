// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Directory trees in Markdown (#191, ```tree fences): the text of `tree`, `tree /F` or a plain indented list as nodes,
// and the rows a foldable view shows of them. Pure.

export interface TreeNode {
  name: string
  dir: boolean
  /** The text after `#`; a line that is only a comment has an empty name. */
  comment?: string
  children: TreeNode[]
}

/** More lines than this stay a plain code block. */
export const MAX_TREE_LINES = 5000

/** Folders above this level start open. */
export const OPEN_LEVELS = 2

/** The bars before a name, and the branch that ends them (`├── `, `└───`, `+---`, `\---`, `|-- `, `` `-- ``). */
const BARS = /^(?:[│┃|](?!-{2})|\s)*/
const BRANCH = /^(?:[├└╰┣┗][─━-]+|[+\\`|]-{2,})[ \u00a0]*/

/** Splits a line's text at its comment: `#` after two spaces, else ` # `; `C #1.txt` has none. */
function splitComment(s: string): [name: string, comment: string | undefined] {
  const m = /^#\s*/.exec(s) ?? /\s{2,}#\s*/.exec(s) ?? /\s#\s+/.exec(s)
  return m ? [s.slice(0, m.index).trimEnd(), s.slice(m.index + m[0].length).trim()] : [s.trimEnd(), undefined]
}

/**
 * The nodes of a tree's text, nested by the column each name starts in; null when it is not one: nothing in it, too
 * long, or a line that goes back to a column no line above it had.
 */
export function parseTree(text: string): TreeNode[] | null {
  let lines = text.split(/\r\n?|\n/).map((l) => l.replace(/\t/g, '    '))
  if (lines.length > MAX_TREE_LINES) return null
  // Windows' `tree` starts with the volume's name and serial number (in its language), then the root (`C:.`).
  const drive = lines.findIndex((l) => /^[A-Za-z]:\S*\s*$/.test(l))
  if (drive > 0 && drive <= 3 && lines.slice(drive + 1).some((l) => /^[├└│+\\| ]/.test(l))) lines = lines.slice(drive)
  const roots: TreeNode[] = []
  const stack: { column: number; node: TreeNode }[] = []
  for (const line of lines) {
    const bars = BARS.exec(line)![0]
    const branch = BRANCH.exec(line.slice(bars.length))?.[0] ?? ''
    const rest = line.slice(bars.length + branch.length)
    // Empty lines, lines of bars only, and the count under Unix `tree`.
    if (!rest.trim() || (!bars && !branch && /^\d+ director(?:y|ies)(?:, \d+ files?)?$/.test(rest.trim()))) continue
    const column = bars.length + branch.length
    let back = false
    while (stack.length > 0 && stack[stack.length - 1].column > column) {
      stack.pop()
      back = true
    }
    const sibling = stack[stack.length - 1]?.column === column
    if (back && !sibling) return null
    if (sibling) stack.pop()
    const parent = stack[stack.length - 1]?.node
    const [raw, comment] = splitComment(rest)
    if (!raw && !comment) continue
    const name = raw.length > 1 ? raw.replace(/[\\/]$/, '') : raw
    // Windows' `tree` gives only folders a branch, three dashes with no space after.
    const node: TreeNode = { name, dir: name !== raw || /^.[─-]{3}$/.test(branch), children: [] }
    if (comment) node.comment = comment
    if (parent) {
      if (!parent.name) return null // a comment has no children
      parent.dir = true
    }
    ;(parent?.children ?? roots).push(node)
    stack.push({ column, node })
  }
  return roots.length > 0 ? roots : null
}

/** A line shown: its node, its key (the indexes down to it, `0.2.1`), level, and whether it is open (null: nothing to fold). */
export interface TreeRow {
  key: string
  node: TreeNode
  level: number
  open: boolean | null
}

/** The rows in view, in order: `folds` holds what the user opened (true) or folded (false), by key. */
export function treeRows(nodes: readonly TreeNode[], folds: ReadonlyMap<string, boolean>): TreeRow[] {
  const rows: TreeRow[] = []
  const visit = (list: readonly TreeNode[], prefix: string, level: number): void => {
    list.forEach((node, i) => {
      const key = `${prefix}${i}`
      const open = node.children.length > 0 ? (folds.get(key) ?? level < OPEN_LEVELS) : null
      rows.push({ key, node, level, open })
      if (open) visit(node.children, `${key}.`, level + 1)
    })
  }
  visit(nodes, '', 0)
  return rows
}

/** What a key does in the tree at `cursor`: the new cursor, and a row to open or fold; null: not the tree's key. */
export function treeKey(key: string, rows: readonly TreeRow[], cursor: string | null): { cursor: string; fold?: boolean } | null {
  if (rows.length === 0) return null
  const at = Math.max(0, rows.findIndex((r) => r.key === cursor))
  const row = rows[at]
  switch (key) {
    case 'ArrowDown':
      return at + 1 < rows.length ? { cursor: rows[at + 1].key } : null
    case 'ArrowUp':
      return at > 0 ? { cursor: rows[at - 1].key } : null
    case 'ArrowRight':
      return row.open === false ? { cursor: row.key, fold: true } : { cursor: row.open ? rows[at + 1].key : row.key }
    case 'ArrowLeft':
      if (row.open) return { cursor: row.key, fold: false }
      return { cursor: row.key.includes('.') ? row.key.slice(0, row.key.lastIndexOf('.')) : row.key }
    default:
      return null
  }
}

/** Markdown without the ```tree fences whose text `sent` already holds: the model gets a folder's tree once. */
export function withoutSentTrees(markdown: string, sent: string | undefined): string {
  if (!sent) return markdown
  return markdown.replace(/(?:^|\n)(?:\*\*[^\n]*\*\*\n\n)?(`{3,})tree\n([\s\S]*?)\n\1(?=\n|$)/g, (all, _fence, tree: string) => (sent.includes(tree) ? '' : all)).trim()
}
