// The little Markdown the agent writes: paragraphs, headings, lists, fenced code, `code` and **bold**.
// Parsed into blocks the pane renders as React elements (never as HTML). Tolerates a reply still being
// streamed: an open fence is code up to the end.

export type Inline = { t: 'text' | 'code' | 'bold'; text: string }

export type Block =
  | { t: 'p'; inlines: Inline[] }
  | { t: 'h'; inlines: Inline[] }
  | { t: 'code'; lang: string; text: string }
  | { t: 'list'; ordered: boolean; items: Inline[][] }

export function parseInline(text: string): Inline[] {
  const out: Inline[] = []
  const push = (t: Inline['t'], s: string): void => {
    if (!s) return
    const last = out.at(-1)
    if (t === 'text' && last?.t === 'text') last.text += s
    else out.push({ t, text: s })
  }
  let i = 0
  while (i < text.length) {
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        push('code', text.slice(i + 1, end))
        i = end + 1
        continue
      }
    } else if (text.startsWith('**', i)) {
      const end = text.indexOf('**', i + 2)
      if (end > i + 2) {
        push('bold', text.slice(i + 2, end))
        i = end + 2
        continue
      }
    }
    // Plain text up to the next marker.
    let j = i + 1
    while (j < text.length && text[j] !== '`' && !text.startsWith('**', j)) j++
    push('text', text.slice(i, j))
    i = j
  }
  return out
}

const FENCE = /^\s*```\s*([\w+#.-]*)\s*$/
const BULLET = /^\s*[-*]\s+(.*)$/
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/
const HEADING = /^\s*#{1,6}\s+(.*)$/

export function parseMarkdown(text: string): Block[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let para: string[] = []
  const flush = (): void => {
    if (para.length) blocks.push({ t: 'p', inlines: parseInline(para.join('\n')) })
    para = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = FENCE.exec(line)
    if (fence) {
      flush()
      const code: string[] = []
      i++
      while (i < lines.length && !FENCE.test(lines[i])) code.push(lines[i++])
      blocks.push({ t: 'code', lang: fence[1], text: code.join('\n') })
      continue
    }
    if (line.trim() === '') {
      flush()
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      flush()
      blocks.push({ t: 'h', inlines: parseInline(heading[1]) })
      continue
    }
    const bullet = BULLET.exec(line)
    const numbered = bullet ? null : NUMBERED.exec(line)
    if (bullet || numbered) {
      flush()
      const ordered = !!numbered
      const last = blocks.at(-1)
      const item = parseInline((bullet ?? numbered)![1])
      if (last?.t === 'list' && last.ordered === ordered && i > 0 && lines[i - 1].trim() !== '') last.items.push(item)
      else blocks.push({ t: 'list', ordered, items: [item] })
      continue
    }
    para.push(line)
  }
  flush()
  return blocks
}
