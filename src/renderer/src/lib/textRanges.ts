// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Places in the text an element shows, for the CSS Custom Highlight API: the F3 viewer and Go to file's preview.

/** DOM ranges for matches of `length` at `starts` (ascending) in the text nodes under `root`. */
export function rangesAt(root: Node, starts: readonly number[], length: number): Range[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode() as Text | null
  let base = 0
  // Moves to the node holding `offset`: a start belongs to the node it begins, an end to the node it closes.
  const seek = (offset: number, end: boolean): boolean => {
    while (node && (end ? base + node.length < offset : base + node.length <= offset)) {
      base += node.length
      node = walker.nextNode() as Text | null
    }
    return node !== null
  }
  const out: Range[] = []
  for (const s of starts) {
    if (!seek(s, false) || !node) break
    const r = new Range()
    r.setStart(node, s - base)
    if (!seek(s + length, true) || !node) break
    r.setEnd(node, s + length - base)
    out.push(r)
  }
  return out
}

/** Scrolls `box` so the range shows, a third down and in from the left, if it is out of view. */
export function scrollToRange(box: HTMLElement, range: Range): void {
  const r = range.getBoundingClientRect()
  const b = box.getBoundingClientRect()
  const margin = 24
  if (r.top < b.top + margin || r.bottom > b.bottom - margin) box.scrollTop += r.top - b.top - b.height / 3
  if (r.left < b.left + margin || r.right > b.right - margin) box.scrollLeft += r.left - b.left - b.width / 3
}

/** Where line `line` (from 1) starts in `text`, -1 when it has fewer lines. */
export function lineStart(text: string, line: number): number {
  let at = 0
  for (let n = 1; n < line; n++) {
    at = text.indexOf('\n', at) + 1
    if (at === 0) return -1
  }
  return at
}

/** Line `line` (from 1) without its line end, as a range of `text`; null when it is not there. */
export function lineRange(text: string, line: number): [start: number, end: number] | null {
  const start = lineStart(text, line)
  if (start < 0) return null
  const nl = text.indexOf('\n', start)
  const end = nl < 0 ? text.length : nl
  return [start, end > start && text[end - 1] === '\r' ? end - 1 : end]
}
