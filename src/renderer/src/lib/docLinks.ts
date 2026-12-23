// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Links and images of a Markdown file in the F3 viewer: where a relative target points, and the heading ids that
// `#anchor` links jump to (GitHub's rules). Pure.
import { docKind } from './docView'
import { samePath } from './entries'

/** What a link of a document does: a place in it, or another Markdown file (at a place). */
export type DocTarget = { kind: 'anchor'; anchor: string } | { kind: 'file'; path: string; anchor: string }

function decoded(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** Splits a target at its fragment; a query (`?raw=true`) is dropped. Both parts are decoded. */
function splitTarget(target: string): { path: string; anchor: string } {
  const hash = target.indexOf('#')
  const path = (hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/s, '')
  return { path: decoded(path), anchor: hash < 0 ? '' : decoded(target.slice(hash + 1)) }
}

/**
 * The path `relative` means in the document `doc` (`C:\a\b.md` + `../img/x.png` → `C:\img\x.png`), or null.
 * Relative paths only, and never out of the document's drive or share: a document must not make Windows connect to
 * another server (`\\server\share\x.png` would send it the user's sign-in).
 */
export function resolveDocPath(doc: string, relative: string): string | null {
  // oxlint-disable-next-line no-control-regex
  if (!relative || /^[\\/]|[:\u0000-\u001f]/.test(relative)) return null
  const unc = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.exec(doc)
  const root = unc ? unc[0] : (/^[^\\/]+:(?=[\\/])/.exec(doc)?.[0] ?? null)
  if (root === null) return null
  const parts = doc.slice(root.length).split(/[\\/]/).filter(Boolean).slice(0, -1)
  for (const s of relative.split(/[\\/]/)) {
    if (s === '' || s === '.') continue
    if (s !== '..') parts.push(s)
    else if (parts.pop() === undefined) return null
  }
  return `${root}\\${parts.join('\\')}`
}

/** What a link of the document `doc` ('' = text with no file) does; null: nothing (it shows as text). */
export function docTarget(doc: string, href: string | undefined): DocTarget | null {
  if (!href) return null
  const { path, anchor } = splitTarget(href)
  if (!path) return href.startsWith('#') ? { kind: 'anchor', anchor } : null
  const full = resolveDocPath(doc, path)
  if (full === null || docKind(full) !== 'markdown') return null
  return samePath(full, doc) ? { kind: 'anchor', anchor } : { kind: 'file', path: full, anchor }
}

/** The file an image of the document `doc` is, or null. */
export function docImagePath(doc: string, src: string | undefined): string | null {
  return src ? resolveDocPath(doc, splitTarget(src).path) : null
}

/** Ids in a document carry this, as GitHub's and the footnotes of remark-gfm do. */
const ID_PREFIX = 'user-content-'

/** The ids an anchor may mean, best first. */
export function anchorIds(anchor: string): string[] {
  const lower = anchor.toLowerCase()
  return [...new Set([ID_PREFIX + anchor, anchor, ID_PREFIX + lower, lower])]
}

/** A heading's anchor as GitHub makes it: lower case, punctuation dropped, spaces as `-`. */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-')
}

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

const headingText = (n: HastNode): string => (n.type === 'raw' ? '' : (n.value ?? (n.children ?? []).map(headingText).join('')))

/**
 * A rehype plugin: ids on the headings (a repeated one gets -1, -2…), and in place of a raw `<a name="x">` or
 * `<a id="x">` (raw HTML is skipped otherwise) an empty element with that id.
 */
export function rehypeAnchors(): (tree: HastNode) => void {
  return (tree) => {
    const seen = new Map<string, number>()
    const unique = (base: string): string => {
      let slug = base
      while (seen.has(slug)) {
        const n = (seen.get(base) ?? 0) + 1
        seen.set(base, n)
        slug = `${base}-${n}`
      }
      seen.set(slug, 0)
      return slug
    }
    const visit = (node: HastNode): void => {
      node.children?.forEach((c, i, all) => {
        if (c.type === 'raw') {
          const name = /<a\s[^>]*?\b(?:name|id)\s*=\s*["']?([^"'\s>]+)/i.exec(c.value ?? '')?.[1]
          if (name) all[i] = { type: 'element', tagName: 'span', properties: { id: ID_PREFIX + name }, children: [] }
          return
        }
        if (/^h[1-6]$/.test(c.tagName ?? '') && !c.properties?.id) {
          const slug = unique(headingSlug(headingText(c)))
          if (slug) c.properties = { ...c.properties, id: ID_PREFIX + slug }
        }
        visit(c)
      })
    }
    visit(tree)
  }
}
