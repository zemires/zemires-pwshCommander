// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent's replies as Markdown: CommonMark + GFM through react-markdown, rendered as React elements
// (raw HTML in a reply is skipped, never injected). Fenced code and inline PowerShell statements are
// highlighted with highlight.js, loaded lazily as for the F3 viewer (highlight.js escapes the text).
import { memo, useEffect, useMemo, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { alertKind, remarkAlerts } from './lib/alerts'
import { isAnsiFence, stripAnsi } from './lib/ansi'
import { isDiffFence } from './lib/diff'
import { fenceLanguage, isWebUrl, looksLikeStatement, RUN_FENCE } from './lib/markdown'
import { rehypeAnchors } from './lib/docLinks'
import { isMermaidFence } from './lib/mermaid'
import { DocImage, DocLink } from './DocLinks'
import { Alert, AnsiText, CopyButton, DiffText, TreeBlock } from './MarkdownBlocks'
import { MermaidBlock } from './Mermaid'
import { RunBlock } from './RunBlock'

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

/**
 * A code block with a copy button; `lang` is the fence's language ('' = PowerShell, see `languageForFence`). Diffs are
 * coloured by line and terminal output (`ansi`) by its escape sequences, which the copy leaves out (#191).
 */
export function CodeBlock({ lang, text }: { lang: string; text: string }): React.JSX.Element {
  const hl = useHighlighter()
  const diff = isDiffFence(lang)
  const ansi = isAnsiFence(lang)
  const html = useMemo(() => (diff || ansi ? null : (hl?.highlightCode(text, lang) ?? null)), [hl, text, lang, diff, ansi])
  if (diff || ansi)
    return (
      <div className={`agent-code ${diff ? 'md-diff' : 'md-ansi'}`}>
        <CopyButton text={diff ? text : stripAnsi(text)} />
        <pre>{diff ? <DiffText text={text} /> : <AnsiText text={text} />}</pre>
      </div>
    )
  return (
    <div className="agent-code">
      <CopyButton text={text} />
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

/** A link that opens in the browser. */
function WebLink({ url, id, children }: { url: string; id?: string; children?: React.ReactNode }): React.JSX.Element {
  return (
    <a id={id} className="agent-link" title={url} onClick={openLink(url)} onMouseDown={noFocus}>
      {children}
    </a>
  )
}

const imageLabel = (alt: string | undefined): string => `[image${alt ? `: ${alt}` : ''}]`

/** A fence that is code, or a directory tree. */
function Fence({ lang, text }: { lang: string; text: string }): React.JSX.Element {
  return /^tree$/i.test(lang) ? (
    <TreeBlock text={text}>
      <CodeBlock lang="text" text={text} />
    </TreeBlock>
  ) : (
    <CodeBlock lang={lang} text={text} />
  )
}

const COMPONENTS: Components = {
  // A fence: the <pre> holds one <code class="language-x">; it becomes a CodeBlock (the code override below
  // only sees inline code then).
  pre({ node }) {
    const { lang, text } = fenceOf(node as HastNode | undefined)
    return lang === RUN_FENCE ? (
      <RunBlock text={text}>
        <CodeBlock lang="powershell" text={text} />
      </RunBlock>
    ) : (
      <Fence lang={lang} text={text} />
    )
  },
  // GitHub alerts (remarkAlerts marked them) are callouts, any other quote stays one.
  blockquote({ className, children }) {
    const kind = alertKind(className)
    return kind ? <Alert kind={kind}>{children}</Alert> : <blockquote>{children}</blockquote>
  },
  code({ children }) {
    return <InlineCode text={String(children ?? '')} />
  },
  // Links open in the browser through main (http(s) only); the page itself never navigates.
  a({ href, children }) {
    return isWebUrl(href) ? (
      <WebLink url={href}>{children}</WebLink>
    ) : (
      <span className="agent-link-text">{children}</span>
    )
  },
  // Images are never loaded (a reply could leak data through an image URL): the alt text stands in.
  img({ src, alt }) {
    return isWebUrl(src) ? <WebLink url={src}>{imageLabel(alt)}</WebLink> : <span className="agent-img">{imageLabel(alt)}</span>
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

/**
 * Documents (the F3 viewer) also draw ```mermaid fences as diagrams (#189), follow anchors and links to other Markdown
 * files, and show local images (DocLinks.tsx); the agent's replies do none of it.
 */
const DOC_COMPONENTS: Components = {
  ...COMPONENTS,
  a({ href, id, children }) {
    return isWebUrl(href) ? (
      <WebLink url={href} id={id}>
        {children}
      </WebLink>
    ) : (
      <DocLink href={href} id={id}>
        {children}
      </DocLink>
    )
  },
  img({ src, alt }) {
    return isWebUrl(src) ? <WebLink url={src}>{imageLabel(alt)}</WebLink> : <DocImage src={src} alt={alt} label={imageLabel(alt)} />
  },
  pre({ node }) {
    const { lang, text } = fenceOf(node as HastNode | undefined)
    return isMermaidFence(lang) ? (
      <MermaidBlock text={text}>
        <CodeBlock lang="text" text={text} />
      </MermaidBlock>
    ) : (
      <Fence lang={lang} text={text} />
    )
  },
}

const PLUGINS = [remarkGfm, remarkAlerts]
const DOC_PLUGINS = [rehypeAnchors]

/** Markdown as React elements; `diagrams`: as a document (DOC_COMPONENTS), with heading ids. */
export const Markdown = memo(function Markdown({ text, diagrams = false }: { text: string; diagrams?: boolean }): React.JSX.Element {
  return (
    <ReactMarkdown remarkPlugins={PLUGINS} rehypePlugins={diagrams ? DOC_PLUGINS : undefined} components={diagrams ? DOC_COMPONENTS : COMPONENTS} skipHtml>
      {text}
    </ReactMarkdown>
  )
})
