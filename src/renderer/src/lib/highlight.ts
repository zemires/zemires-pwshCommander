// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Syntax highlighting for the F3 viewer and the agent pane (highlight.js core with a chosen set of languages).
// Both import this module lazily, so it stays out of the startup bundle.
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import dos from 'highlight.js/lib/languages/dos'
import go from 'highlight.js/lib/languages/go'
import ini from 'highlight.js/lib/languages/ini'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import kotlin from 'highlight.js/lib/languages/kotlin'
import lua from 'highlight.js/lib/languages/lua'
import makefile from 'highlight.js/lib/languages/makefile'
import markdown from 'highlight.js/lib/languages/markdown'
import php from 'highlight.js/lib/languages/php'
import powershell from 'highlight.js/lib/languages/powershell'
import python from 'highlight.js/lib/languages/python'
import ruby from 'highlight.js/lib/languages/ruby'
import rust from 'highlight.js/lib/languages/rust'
import scss from 'highlight.js/lib/languages/scss'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import { LANGUAGE_NAMES, languageFor, languageForFence } from './languages'

const LANGS = {
  bash, c, cpp, csharp, css, diff, dockerfile, dos, go, ini, java, javascript, json, kotlin, lua, makefile,
  markdown, php, powershell, python, ruby, rust, scss, sql, typescript, xml, yaml,
}
for (const [name, lang] of Object.entries(LANGS)) hljs.registerLanguage(name, lang)

/** Larger texts are shown plain: highlighting runs on the UI thread. */
export const MAX_HIGHLIGHT = 1024 * 1024

export interface Highlighted {
  /** HTML with hljs-* spans; highlight.js escapes the text. */
  html: string
  /** Display name, e.g. "PowerShell". */
  language: string
}

/** Highlighted HTML for a file's text, or null for an unknown type or a text too large. */
export function highlight(text: string, fileName: string): Highlighted | null {
  const lang = languageFor(fileName)
  if (!lang || text.length > MAX_HIGHLIGHT || !hljs.getLanguage(lang)) return null
  return { html: hljs.highlight(text, { language: lang, ignoreIllegals: true }).value, language: LANGUAGE_NAMES[lang] ?? lang }
}

/** Highlighted HTML for code in a Markdown fence of language `info` (see `languageForFence`), or null. */
export function highlightCode(text: string, info: string): string | null {
  const lang = languageForFence(info)
  if (!lang || text.length > MAX_HIGHLIGHT || !hljs.getLanguage(lang)) return null
  return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
}
