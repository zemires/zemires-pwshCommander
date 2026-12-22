// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// A Mermaid diagram in a rendered Markdown document (#189). The renderer loads lazily, and a diagram renders only
// once it comes near the view, so a long document with many diagrams opens at once. Until then, and when the
// diagram fails, its source shows (`children`: the code block), the error under it.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isWebUrl } from './lib/markdown'
import { diagramError, isDarkScheme, linkHref, MAX_DIAGRAM_CHARS, tooLargeText } from './lib/mermaid'
import type { Diagram } from './lib/mermaidRender'

type RenderModule = typeof import('./lib/mermaidRender')

let loading: Promise<RenderModule> | null = null
const loadRenderer = (): Promise<RenderModule> => (loading ??= import('./lib/mermaidRender'))

/** How far outside the view a diagram starts rendering. */
const AHEAD = '600px'

type Result = { text: string; diagram: Diagram } | { text: string; error: string }

/** Whether `el` is in (or near) the view; true once it has been, and at once where IntersectionObserver is missing. */
function useSeen(el: React.RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    const node = el.current
    if (seen || !node) return
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: AHEAD })
    io.observe(node)
    return () => io.disconnect()
  }, [el, seen])
  return seen
}

const noFocus = (e: React.MouseEvent): void => e.preventDefault()

/** Links in a diagram open in the browser (http(s) only); the page itself never navigates. */
function onDiagramClick(e: React.MouseEvent): void {
  const a = (e.target as Element).closest('a')
  if (!a) return
  e.preventDefault()
  const href = linkHref(a)
  if (isWebUrl(href)) void window.pc.openUrl(href)
}

export function MermaidBlock({ text, children }: { text: string; children: React.ReactNode }): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const svgBox = useRef<HTMLDivElement>(null)
  const seen = useSeen(box)
  const [result, setResult] = useState<Result | null>(null)
  const tooLarge = text.length > MAX_DIAGRAM_CHARS
  useEffect(() => {
    if (!seen || tooLarge) return
    let live = true
    const root = getComputedStyle(document.documentElement)
    const font = root.getPropertyValue('--font-sans').trim() || 'sans-serif'
    loadRenderer()
      .then((m) => m.renderDiagram(text, font, isDarkScheme(root.colorScheme)))
      .then(
        (diagram) => live && setResult({ text, diagram }),
        (e: unknown) => live && setResult({ text, error: diagramError(e) }),
      )
    return () => {
      live = false
    }
  }, [seen, text, tooLarge])
  const current = result?.text === text ? result : null
  const diagram = current && 'diagram' in current ? current.diagram : null
  // Mermaid sizes the svg to its container (width 100%, max-width inline); the CSS sizes it from its natural
  // width and the document's zoom instead.
  useLayoutEffect(() => {
    const svg = svgBox.current?.querySelector('svg')
    if (!svg) return
    svg.removeAttribute('width')
    svg.style.removeProperty('max-width')
  }, [diagram])
  if (diagram)
    return (
      <div ref={box} className="mermaid-diagram">
        <button
          className="agent-code-copy"
          title="Copy the diagram's source"
          tabIndex={-1}
          onMouseDown={noFocus}
          onClick={() => void navigator.clipboard.writeText(text)}
        >
          copy
        </button>
        <div
          ref={svgBox}
          className="mermaid-svg"
          style={{ '--mermaid-w': `${diagram.width}px` } as React.CSSProperties}
          onClick={onDiagramClick}
          dangerouslySetInnerHTML={{ __html: diagram.svg }}
        />
      </div>
    )
  const error = tooLarge ? tooLargeText(text.length) : current && 'error' in current ? current.error : null
  return (
    <div ref={box} className={`mermaid-source${error ? ' is-error' : ''}`}>
      {children}
      {error && <pre className="mermaid-error">{error}</pre>}
    </div>
  )
}
