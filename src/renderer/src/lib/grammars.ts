// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Our own highlight.js grammars, for file types it has none for (Bicep, HCL, Modelfile), or none that fits (Jinja:
// its Django and Twig grammars miss whitespace control or Jinja's own tags), and Markdown with YAML front matter.
// Loaded only by highlight.ts. They colour, they do not validate: anything unknown stays plain.
import type { LanguageFn, Mode } from 'highlight.js'
import markdownBase from 'highlight.js/lib/languages/markdown'

/** Markdown whose front matter (`---` … `---` at the very start of the text) is YAML, not a rule and a heading. */
export const markdown: LanguageFn = (hljs) => {
  const base = markdownBase(hljs)
  const frontMatter: Mode = {
    // `(?<![\s\S])` is the start of the text (highlight.js matches with the m flag, so ^ is any line's start). The
    // closing line must exist, else a text that begins with a rule would be YAML to its end.
    begin: /(?<![\s\S])\uFEFF?---[ \t]*$(?=[\s\S]*?^(?:---|\.\.\.)[ \t]*$)/,
    beginScope: 'meta',
    end: /^(?:---|\.\.\.)[ \t]*$/,
    endScope: 'meta',
    subLanguage: 'yaml',
  }
  return { ...base, contains: [frontMatter, ...base.contains] }
}

/** Bicep and .bicepparam. */
export const bicep: LanguageFn = (hljs) => {
  const KEYWORDS = {
    keyword:
      'targetScope metadata param var resource module output type func import using extends extension provider assert test existing if for in as with from none',
    literal: 'true false null',
    type: 'string int bool object array resourceInput resourceOutput',
  }
  const interpolation: Mode = { scope: 'subst', begin: /\$\{/, end: /\}/, keywords: KEYWORDS }
  const multiline: Mode = { scope: 'string', begin: /'''/, end: /'''/ }
  const string: Mode = { scope: 'string', begin: /'/, end: /'/, illegal: /\n/, contains: [{ begin: /\\(?:u\{[0-9a-fA-F]+\}|.)/ }, interpolation] }
  const call: Mode = { scope: 'title.function', begin: /\b(?!(?:if|for|in)\b)[A-Za-z_]\w*(?=\s*\()/ }
  const values: Mode[] = [multiline, string, call, hljs.C_NUMBER_MODE]
  interpolation.contains = ['self', ...values]
  return {
    name: 'Bicep',
    keywords: KEYWORDS,
    contains: [
      hljs.C_LINE_COMMENT_MODE,
      hljs.C_BLOCK_COMMENT_MODE,
      { scope: 'meta', begin: /#(?:disable-(?:next-line|diagnostics)|restore-diagnostics)\b/, end: /$/ },
      { scope: 'meta', begin: /@(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*/ },
      {
        begin: [/\b(?:param|var|resource|module|output|type|func|metadata|extension|assert|test)\b/, /[ \t]+/, /[A-Za-z_]\w*/],
        beginScope: { 1: 'keyword', 3: 'variable' },
      },
      { scope: 'attr', begin: /^[ \t]*[A-Za-z_]\w*(?=[ \t]*:)/ },
      ...values,
    ],
  }
}

/** HCL: Terraform / OpenTofu (.tf, .tofu, .tfvars) and other HashiCorp files. */
export const hcl: LanguageFn = (hljs) => {
  const KEYWORDS = { keyword: 'for in if else endif endfor', literal: 'true false null', type: 'string number bool list map set object tuple any' }
  // ${ … } and %{ … }; the doubled $${ and %%{ are text.
  const interpolation: Mode = { scope: 'subst', begin: /[$%]\{~?/, end: /\}/, keywords: KEYWORDS }
  const escaped: Mode = { begin: /\\.|\$\$\{|%%\{/ }
  const string: Mode = { scope: 'string', begin: /"/, end: /"/, illegal: /\n/, contains: [escaped, interpolation] }
  const heredoc: Mode = hljs.END_SAME_AS_BEGIN({
    scope: 'string',
    begin: /<<[-~]?([A-Za-z_][\w-]*)[ \t]*$/,
    end: /^[ \t]*([A-Za-z_][\w-]*)[ \t]*$/,
    contains: [escaped, interpolation],
  })
  const call: Mode = { scope: 'title.function', begin: /\b(?!(?:if|for|in)\b)[A-Za-z_][\w-]*(?=\()/ }
  const values: Mode[] = [string, call, hljs.C_NUMBER_MODE]
  // An object or a map inside an interpolation has braces of its own.
  interpolation.contains = [{ begin: /\{/, end: /\}/, keywords: KEYWORDS, contains: ['self', ...values] }, ...values]
  return {
    name: 'HCL',
    keywords: KEYWORDS,
    contains: [
      hljs.HASH_COMMENT_MODE,
      hljs.C_LINE_COMMENT_MODE,
      hljs.C_BLOCK_COMMENT_MODE,
      // A block's type: `resource "a" "b" {`, `locals {`, `dynamic "x" {`.
      { scope: 'keyword', begin: /^[ \t]*[A-Za-z_][\w-]*(?=(?:[ \t]+(?:"[^"\n]*"|[A-Za-z_][\w-]*))*[ \t]*\{)/ },
      { scope: 'attr', begin: /[A-Za-z_][\w-]*(?=[ \t]*=(?![=>]))/ },
      heredoc,
      ...values,
    ],
  }
}

/** Ollama's Modelfile. */
export const modelfile: LanguageFn = (hljs) => {
  const template: Mode = { scope: 'template-variable', begin: /\{\{/, end: /\}\}/ }
  const strings: Mode[] = [
    { scope: 'string', begin: /"""/, end: /"""/, contains: [template] },
    { scope: 'string', begin: /"/, end: /"/, illegal: /\n/, contains: [hljs.BACKSLASH_ESCAPE, template] },
  ]
  return {
    name: 'Modelfile',
    case_insensitive: true,
    contains: [
      hljs.HASH_COMMENT_MODE,
      { begin: [/^[ \t]*PARAMETER/, /[ \t]+/, /\w+/], beginScope: { 1: 'keyword', 3: 'attr' } },
      { begin: [/^[ \t]*MESSAGE/, /[ \t]+/, /(?:system|user|assistant)\b/], beginScope: { 1: 'keyword', 3: 'attr' } },
      { scope: 'keyword', begin: /^[ \t]*(?:FROM|TEMPLATE|SYSTEM|ADAPTER|LICENSE|MESSAGE|REQUIRES)\b/ },
      ...strings,
      // Only a value of its own: not the digits in `llama3.2:3b`.
      { scope: 'number', begin: /(?<=[ \t])-?\d+(?:\.\d+)?(?=[ \t]*$)/ },
    ],
  }
}

/** Jinja templates (chat templates, prompts, Ansible…) over HTML or plain text. */
export const jinja: LanguageFn = (hljs) => {
  const KEYWORDS = {
    keyword:
      'if elif else endif for endfor in not and or is recursive break continue set endset macro endmacro call endcall filter endfilter block endblock extends include import from as with endwith without context ignore missing scoped required autoescape endautoescape raw endraw trans endtrans pluralize do generation endgeneration',
    literal: 'true false none True False None',
    built_in: 'loop range namespace dict lipsum cycler joiner raise_exception strftime_now caller self super',
  }
  const expression: Mode[] = [
    hljs.APOS_STRING_MODE,
    hljs.QUOTE_STRING_MODE,
    { begin: [/\|/, /\s*/, /[A-Za-z_]\w*/], beginScope: { 3: 'title.function' } },
    // A member is not a keyword: `message.from`.
    { begin: /\.[A-Za-z_]\w*/ },
    hljs.C_NUMBER_MODE,
  ]
  return {
    name: 'Jinja',
    subLanguage: 'xml',
    contains: [
      hljs.COMMENT(/\{#/, /#\}/),
      // What is between raw and endraw is text.
      { begin: /\{%[-+]?\s*raw\s*[-+]?%\}/, beginScope: 'template-tag', end: /\{%[-+]?\s*endraw\s*[-+]?%\}/, endScope: 'template-tag' },
      { scope: 'template-tag', begin: /\{%[-+]?/, end: /[-+]?%\}/, keywords: KEYWORDS, contains: expression },
      { scope: 'template-variable', begin: /\{\{[-+]?/, end: /[-+]?\}\}/, keywords: KEYWORDS, contains: expression },
    ],
  }
}
