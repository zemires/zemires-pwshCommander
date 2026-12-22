// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent's replies as Markdown: CommonMark + GFM through react-markdown, rendered as React elements
// (raw HTML in a reply is skipped, never injected). Fenced code and inline PowerShell statements are
// highlighted with highlight.js, loaded lazily as for the F3 viewer (highlight.js escapes the text).
import { memo, useEffect, useMemo, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { fenceLanguage, isWebUrl, looksLikeStatement } from './lib/markdown'
import { isMermaidFence } from './lib/mermaid'
import { MermaidBlock } from './Mermaid'

type HighlightModule = typeof import('./lib/highlight')

let highlighter: HighlightModule | null = null
let loading: Promise<HighlightModule> | null = null

/** Loads the highlight module (once); the pane calls it when it opens, so the first reply is not shown plain. */
export function loadHighlighter(): Promise<HighlightModule> {
  loading ??= import('./lib/highlight').then((m) => (highlighter = m))
  return loading
}

/** The highlight module once loaded (null until then; the component renders again when it arrives). */
function useHighlighter(): HighlightModule | null {
  const [mod, setMod] = useState(highlighter)
  useEffect(() => {
    if (mod) return
    let live = true
    void loadHighlighter().then((m) => live && setMod(m))
    return () => {
      live = false
    }
  }, [mod])
  return mod
}

const noFocus = (e: React.MouseEvent): void => e.preventDefault()

/** A code block with a copy button; `lang` is the fence's language ('' = PowerShell, see `languageForFence`). */
export function CodeBlock({ lang, text }: { lang: string; text: string }): React.JSX.Element {
  const hl = useHighlighter()
  const html = useMemo(() => hl?.highlightCode(text, lang) ?? null, [hl, text, lang])
  return (
    <div className="agent-code">
      <button
        className="agent-code-copy"
        title="Copy"
        tabIndex={-1}
        onMouseDown={noFocus}
        onClick={() => void navigator.clipboard.writeText(text)}
      >
        copy
      </button>
      {html !== null ? <pre dangerouslySetInnerHTML={{ __html: html }} /> : <pre>{text}</pre>}
    </div>
  )
}

/** Inline code: highlighted as PowerShell when it looks like a statement, else plain. */
export function InlineCode({ text }: { text: string }): React.JSX.Element {
  const statement = looksLikeStatement(text)
  const hl = useHighlighter()
  const html = useMemo(() => (statement && hl ? hl.highlightCode(text, 'powershell') : null), [hl, text, statement])
  return html !== null ? <code className="hljs-inline" dangerouslySetInnerHTML={{ __html: html }} /> : <code>{text}</code>
}

/** A hast node, as far as the text of a code element needs it. */
interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

function textOf(node: HastNode): string {
  return node.value ?? (node.children ?? []).map(textOf).join('')
}

function openLink(url: string): (e: React.MouseEvent) => void {
  return (e) => {
    e.preventDefault()
    void window.pc.openUrl(url)
  }
}

const COMPONENTS: Components = {
  // A fence: the <pre> holds one <code class="language-x">; it becomes a CodeBlock (the code override below
  // only sees inline code then).
  pre({ node }) {
    const { lang, text } = fenceOf(node as HastNode | undefined)
    return <CodeBlock lang={lang} text={text} />
  },
  code({ children }) {
    return <InlineCode text={String(children ?? '')} />
  },
  // Links open in the browser through main (http(s) only); the page itself never navigates.
  a({ href, children }) {
    return isWebUrl(href) ? (
      <a className="agent-link" title={href} onClick={openLink(href)} onMouseDown={noFocus}>
        {children}
      </a>
    ) : (
      <span className="agent-link-text">{children}</span>
    )
  },
  // Images are never loaded (a reply could leak data through an image URL): the alt text stands in.
  img({ src, alt }) {
    const label = `[image${alt ? `: ${alt}` : ''}]`
    return isWebUrl(src) ? (
      <a className="agent-link" title={src} onClick={openLink(src)} onMouseDown={noFocus}>
        {label}
      </a>
    ) : (
      <span className="agent-img">{label}</span>
    )
  },
  table({ children }) {
    return (
      <div className="agent-table-wrap">
        <table className="agent-table">{children}</table>
      </div>
    )
  },
}

/** A fence's language and text. */
function fenceOf(node: HastNode | undefined): { lang: string; text: string } {
  const code = node?.children?.find((c) => c.type === 'element' && c.tagName === 'code')
  const cls = code?.properties?.className
  const lang = fenceLanguage(Array.isArray(cls) ? cls.join(' ') : typeof cls === 'string' ? cls : undefined) ?? ''
  return { lang, text: code ? textOf(code).replace(/\n$/, '') : '' }
}

/** Documents (the F3 viewer) also draw ```mermaid fences as diagrams (#189); the agent's replies keep them as code. */
const DOC_COMPONENTS: Components = {
  ...COMPONENTS,
  pre({ node }) {
    const { lang, text } = fenceOf(node as HastNode | undefined)
    return isMermaidFence(lang) ? (
      <MermaidBlock text={text}>
        <CodeBlock lang="text" text={text} />
      </MermaidBlock>
    ) : (
      <CodeBlock lang={lang} text={text} />
    )
  },
}

const PLUGINS = [remarkGfm]

/** Markdown as React elements; `diagrams` draws Mermaid fences as diagrams. */
export const Markdown = memo(function Markdown({ text, diagrams = false }: { text: string; diagrams?: boolean }): React.JSX.Element {
  return (
    <ReactMarkdown remarkPlugins={PLUGINS} components={diagrams ? DOC_COMPONENTS : COMPONENTS} skipHtml>
      {text}
    </ReactMarkdown>
  )
})
