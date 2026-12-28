// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// GitHub alerts in Markdown (#191): a blockquote whose first line is `[!NOTE]` (TIP, IMPORTANT, WARNING, CAUTION)
// becomes a callout. A remark plugin of our own, pure over the syntax tree.

export const ALERT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const
export type AlertKind = (typeof ALERT_KINDS)[number]

/** A Markdown syntax tree node, as far as the plugin needs it. */
export interface MdNode {
  type: string
  value?: string
  children?: MdNode[]
  data?: { hProperties?: Record<string, unknown> }
}

/** The marker, alone on its line. */
const MARKER = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i

/** Takes the marker out of a blockquote and returns its kind, or null (the quote is left as it is). */
function takeMarker(quote: MdNode): AlertKind | null {
  const para = quote.children?.[0]
  const text = para?.children?.[0]
  if (para?.type !== 'paragraph' || text?.type !== 'text') return null
  const m = MARKER.exec(text.value ?? '')
  if (!m) return null
  const rest = (text.value ?? '').slice(m[0].length)
  if (rest) text.value = rest
  else {
    // The marker's text ended here: its line must end too (a hard break, from trailing spaces), not go on in bold or a link.
    const next = para.children![1]
    if (next && next.type !== 'break' && !m[0].endsWith('\n')) return null
    para.children!.splice(0, next?.type === 'break' ? 2 : 1)
    if (para.children!.length === 0) quote.children!.shift()
  }
  return m[1].toLowerCase() as AlertKind
}

/** The remark plugin: alert blockquotes get the classes `md-alert md-alert-<kind>`, without their marker. */
export function remarkAlerts(): (tree: MdNode) => void {
  const visit = (node: MdNode): void => {
    if (node.type === 'blockquote') {
      const kind = takeMarker(node)
      if (kind) node.data = { ...node.data, hProperties: { ...node.data?.hProperties, className: ['md-alert', `md-alert-${kind}`] } }
    }
    node.children?.forEach(visit)
  }
  return visit
}

/** The alert a blockquote's class names, or null for a plain quote. */
export function alertKind(className: string | undefined): AlertKind | null {
  const kind = /(?:^|\s)md-alert-(\w+)/.exec(className ?? '')?.[1]
  return ALERT_KINDS.find((k) => k === kind) ?? null
}
