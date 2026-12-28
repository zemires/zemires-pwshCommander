// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Syntax highlighting for the F3 viewer and the agent pane (highlight.js core with a chosen set of languages,
// and our own in grammars.ts).
// Both import this module lazily, so it stays out of the startup bundle.
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cmake from 'highlight.js/lib/languages/cmake'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import css from 'highlight.js/lib/languages/css'
import dart from 'highlight.js/lib/languages/dart'
import diff from 'highlight.js/lib/languages/diff'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import dos from 'highlight.js/lib/languages/dos'
import fsharp from 'highlight.js/lib/languages/fsharp'
import go from 'highlight.js/lib/languages/go'
import gradle from 'highlight.js/lib/languages/gradle'
import graphql from 'highlight.js/lib/languages/graphql'
import groovy from 'highlight.js/lib/languages/groovy'
import handlebars from 'highlight.js/lib/languages/handlebars'
import http from 'highlight.js/lib/languages/http'
import ini from 'highlight.js/lib/languages/ini'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import julia from 'highlight.js/lib/languages/julia'
import kotlin from 'highlight.js/lib/languages/kotlin'
import latex from 'highlight.js/lib/languages/latex'
import lua from 'highlight.js/lib/languages/lua'
import makefile from 'highlight.js/lib/languages/makefile'
import nginx from 'highlight.js/lib/languages/nginx'
import nix from 'highlight.js/lib/languages/nix'
import perl from 'highlight.js/lib/languages/perl'
import php from 'highlight.js/lib/languages/php'
import powershell from 'highlight.js/lib/languages/powershell'
import protobuf from 'highlight.js/lib/languages/protobuf'
import python from 'highlight.js/lib/languages/python'
import r from 'highlight.js/lib/languages/r'
import ruby from 'highlight.js/lib/languages/ruby'
import rust from 'highlight.js/lib/languages/rust'
import scala from 'highlight.js/lib/languages/scala'
import scss from 'highlight.js/lib/languages/scss'
import sql from 'highlight.js/lib/languages/sql'
import swift from 'highlight.js/lib/languages/swift'
import typescript from 'highlight.js/lib/languages/typescript'
import vbnet from 'highlight.js/lib/languages/vbnet'
import vbscript from 'highlight.js/lib/languages/vbscript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import { bicep, hcl, jinja, markdown, modelfile } from './grammars'
import { LANGUAGE_NAMES, languageFor, languageForFence } from './languages'

const LANGS = {
  bash, bicep, c, cmake, cpp, csharp, css, dart, diff, dockerfile, dos, fsharp, go, gradle, graphql, groovy,
  handlebars, hcl, http, ini, java, javascript, jinja, json, julia, kotlin, latex, lua, makefile, markdown,
  modelfile, nginx, nix, perl, php, powershell, protobuf, python, r, ruby, rust, scala, scss, sql, swift,
  typescript, vbnet, vbscript, xml, yaml,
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
