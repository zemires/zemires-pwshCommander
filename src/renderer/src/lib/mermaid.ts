// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Mermaid diagrams in rendered Markdown (#189): the pure parts. The renderer itself (lib/mermaidRender.ts, which
// imports mermaid) is loaded only when a document has a diagram; Mermaid.tsx draws the block.

/** Diagram text longer than this is not rendered (the source shows with a note): Mermaid's own default limit. */
export const MAX_DIAGRAM_CHARS = 50_000

/** Whether a fence's language (`fenceLanguage`) is a Mermaid diagram. */
export function isMermaidFence(lang: string | null | undefined): boolean {
  return (lang ?? '').toLowerCase() === 'mermaid'
}

/** Whether a computed `color-scheme` (the root's, set by the design tokens) is the dark theme. */
export function isDarkScheme(colorScheme: string): boolean {
  return !/\blight\b/.test(colorScheme)
}

/**
 * The text shown under a diagram that failed: a Mermaid error's message (it points at the line and column with a
 * caret under the source line), else the thrown value as text.
 */
export function diagramError(e: unknown): string {
  if (e instanceof Error) return e.message.replace(/\s+$/, '') || e.name
  if (typeof e === 'string' && e) return e
  return 'The diagram could not be drawn.'
}

/** The note for a diagram over `MAX_DIAGRAM_CHARS`. */
export function tooLargeText(chars: number): string {
  return `This diagram has ${chars.toLocaleString('en-US')} characters, more than the ${MAX_DIAGRAM_CHARS.toLocaleString('en-US')} drawn here.`
}

/** The link a click in a diagram hit (an SVG `<a>`'s `href` or `xlink:href`), or null. */
export function linkHref(a: Element | null): string | null {
  if (!a) return null
  return a.getAttribute('href') ?? a.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? a.getAttribute('xlink:href')
}
