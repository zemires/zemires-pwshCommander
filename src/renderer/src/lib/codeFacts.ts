// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The code describer's facts, computed in the page from the text the bridge read (#174 PR 5, design §3.4): the
// language, code / comment / blank lines, and the classes, functions and imports found by patterns. Approximate:
// no parser, so strings that look like comments and unusual layouts can be miscounted.

import { LANGUAGE_NAMES, languageFor } from './languages'

interface Syntax {
  line: string[]
  block: [string, string][]
  /** Patterns of type and function definitions and of imports, one match per definition. */
  types: RegExp
  functions: RegExp
  imports: RegExp
}

const C_LIKE = { line: ['//'], block: [['/*', '*/']] as [string, string][] }

const SYNTAX: Record<string, Syntax> = {
  typescript: {
    ...C_LIKE,
    types: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum|type)\s+[A-Za-z_$][\w$]*/gm,
    functions: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+[A-Za-z_$][\w$]*|^\s*(?:export\s+)?const\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/gm,
    imports: /^\s*import\s[^;]*?from\s*['"][^'"]+['"]|^\s*import\s*['"][^'"]+['"]|\brequire\(\s*['"][^'"]+['"]\s*\)/gm,
  },
  csharp: {
    ...C_LIKE,
    types: /^\s*(?:(?:public|internal|private|protected|static|sealed|abstract|partial|readonly|file)\s+)*(?:class|interface|struct|enum|record)\s+\w+/gm,
    functions: /^\s*(?:(?:public|internal|private|protected|static|virtual|override|async|abstract|sealed|extern|new|unsafe)\s+)+[\w<>[\],.? ]+\s+\w+\s*(?:<[^>]*>)?\s*\(/gm,
    imports: /^\s*(?:global\s+)?using\s+(?:static\s+)?[\w.]+\s*;/gm,
  },
  java: {
    ...C_LIKE,
    types: /^\s*(?:(?:public|private|protected|static|final|abstract|sealed)\s+)*(?:class|interface|enum|record)\s+\w+/gm,
    functions: /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native)\s+)+[\w<>[\],.? ]+\s+\w+\s*\(/gm,
    imports: /^\s*import\s+[\w.*]+\s*;/gm,
  },
  kotlin: {
    ...C_LIKE,
    types: /^\s*(?:(?:public|private|internal|data|sealed|abstract|open|enum)\s+)*(?:class|interface|object)\s+\w+/gm,
    functions: /^\s*(?:(?:public|private|internal|override|suspend|inline)\s+)*fun\s+[\w.<>]+/gm,
    imports: /^\s*import\s+[\w.*]+/gm,
  },
  go: {
    ...C_LIKE,
    types: /^\s*type\s+\w+\s+(?:struct|interface)\b/gm,
    functions: /^\s*func\s+(?:\([^)]*\)\s*)?\w+/gm,
    imports: /^\s*import\s+(?:\w+\s+)?"[^"]+"|^\s+(?:\w+\s+)?"[^"]+"\s*$/gm,
  },
  rust: {
    ...C_LIKE,
    types: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union|type)\s+\w+/gm,
    functions: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+\w+/gm,
    imports: /^\s*(?:pub\s+)?use\s+[^;]+;|^\s*(?:pub\s+)?mod\s+\w+\s*;/gm,
  },
  c: {
    ...C_LIKE,
    types: /^\s*(?:typedef\s+)?(?:struct|enum|union)\s+\w+\s*\{/gm,
    functions: /^[A-Za-z_][\w\s*]*?\b\w+\s*\([^;{}]*\)\s*\{/gm,
    imports: /^\s*#\s*include\s*[<"][^>"]+[>"]/gm,
  },
  cpp: {
    ...C_LIKE,
    types: /^\s*(?:template\s*<[^>]*>\s*)?(?:class|struct|enum(?:\s+class)?|union)\s+\w+[^;]*\{/gm,
    functions: /^[A-Za-z_][\w\s*&:<>,~]*?\b[\w:~]+\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?\{/gm,
    imports: /^\s*#\s*include\s*[<"][^>"]+[>"]/gm,
  },
  python: {
    line: ['#'],
    block: [
      ['"""', '"""'],
      ["'''", "'''"],
    ],
    types: /^\s*class\s+\w+/gm,
    functions: /^\s*(?:async\s+)?def\s+\w+/gm,
    imports: /^\s*(?:from\s+[\w.]+\s+import\b|import\s+[\w.]+)/gm,
  },
  powershell: {
    line: ['#'],
    block: [['<#', '#>']],
    types: /^\s*(?:class|enum)\s+\w+/gim,
    functions: /^\s*(?:function|filter|workflow)\s+[\w-]+/gim,
    imports: /^\s*(?:\.\s+\S+\.ps1|Import-Module\s+\S+|using\s+(?:module|namespace|assembly)\s+\S+)/gim,
  },
  ruby: {
    line: ['#'],
    block: [['=begin', '=end']],
    types: /^\s*(?:class|module)\s+\w+/gm,
    functions: /^\s*def\s+[\w.?!]+/gm,
    imports: /^\s*require(?:_relative)?\s+['"][^'"]+['"]/gm,
  },
  php: {
    line: ['//', '#'],
    block: [['/*', '*/']],
    types: /^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+\w+/gm,
    functions: /^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+\w+/gm,
    imports: /^\s*(?:use\s+[\w\\]+|(?:require|include)(?:_once)?\s*\(?\s*['"][^'"]+['"])/gm,
  },
  bash: { line: ['#'], block: [], types: /(?!)/g, functions: /^\s*(?:function\s+[\w-]+|[\w-]+\s*\(\)\s*\{)/gm, imports: /^\s*(?:source|\.)\s+\S+/gm },
  lua: {
    line: ['--'],
    block: [['--[[', ']]']],
    types: /(?!)/g,
    functions: /^\s*(?:local\s+)?function\s+[\w.:]+/gm,
    imports: /\brequire\s*\(?\s*['"][^'"]+['"]/gm,
  },
  sql: { line: ['--'], block: [['/*', '*/']], types: /^\s*create\s+(?:or\s+replace\s+)?(?:table|view|type)\s+[\w.[\]"]+/gim, functions: /^\s*create\s+(?:or\s+(?:replace|alter)\s+)?(?:function|procedure|proc|trigger)\s+[\w.[\]"]+/gim, imports: /(?!)/g },
}
SYNTAX.javascript = SYNTAX.typescript

/** A pattern's matches in the text. */
const count = (re: RegExp, text: string): number => text.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))?.length ?? 0

export interface CodeFacts {
  language: string
  lines: number
  code: number
  comment: number
  blank: number
  types: number
  functions: number
  imports: number
}

/** Line counts of a text by the language's comment syntax: code, comment (whole-line), blank. */
function lineCounts(text: string, s: Syntax): { code: number; comment: number; blank: number } {
  let code = 0
  let comment = 0
  let blank = 0
  let inBlock: string | null = null
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const line = raw.trim()
    if (inBlock) {
      comment++
      if (line.includes(inBlock)) inBlock = null
      continue
    }
    if (!line) {
      blank++
      continue
    }
    if (s.line.some((l) => line.startsWith(l)) && !s.block.some(([open]) => line.startsWith(open))) {
      comment++
      continue
    }
    const block = s.block.find(([open]) => line.startsWith(open))
    if (block) {
      comment++
      const rest = line.slice(block[0].length)
      if (!rest.includes(block[1])) inBlock = block[1]
      continue
    }
    code++
  }
  return { code, comment, blank }
}

/** The facts of a source file, or null when its language is not one of those above. */
export function codeFacts(text: string, path: string): CodeFacts | null {
  const lang = languageFor(path)
  const s = lang ? SYNTAX[lang] : undefined
  if (!lang || !s) return null
  const counts = lineCounts(text, s)
  return {
    language: LANGUAGE_NAMES[lang] ?? lang,
    lines: counts.code + counts.comment + counts.blank,
    ...counts,
    types: count(s.types, text),
    functions: count(s.functions, text),
    imports: count(s.imports, text),
  }
}

/** The facts as rows of the explain dialog ("Code" section). `cut`: the text was only the file's start. */
export function codeFactRows(f: CodeFacts, cut: boolean): { label: string; value: string }[] {
  const n = (v: number): string => v.toLocaleString()
  const of = cut ? ' (in the part read)' : ''
  return [
    { label: 'Language', value: f.language },
    { label: 'Lines of code', value: `${n(f.code)}${of}` },
    { label: 'Comment lines', value: n(f.comment) },
    { label: 'Blank lines', value: n(f.blank) },
    ...(f.types ? [{ label: 'Types', value: `${n(f.types)} (approximate)` }] : []),
    ...(f.functions ? [{ label: 'Functions', value: `${n(f.functions)} (approximate)` }] : []),
    ...(f.imports ? [{ label: 'Imports', value: n(f.imports) }] : []),
  ]
}
