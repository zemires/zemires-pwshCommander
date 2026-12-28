// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { highlight, highlightCode } from './highlight'
import { LANGUAGE_NAMES, languageFor, languageForFence, MAPPED_LANGUAGES } from './languages'

const html = (text: string, file: string): string => highlight(text, file)?.html ?? ''
/** The texts of the spans of a scope, without nested markup. */
const scoped = (text: string, file: string, scope: string): string[] =>
  [...html(text, file).matchAll(new RegExp(`<span class="hljs-${scope}">([^<]*)`, 'g'))].map((m) => m[1])
/** The text the markup shows: what is between highlight.js's spans. Any other tag stays in part, so a text not escaped differs. */
const plain = (markup: string): string =>
  [...markup.matchAll(/<\/?span[^>]*>|([^<]+)/g)].map((m) => m[1] ?? '').join('').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&')

describe('languages', () => {
  it('registers and names every language a name can map to', () => {
    for (const lang of new Set([...MAPPED_LANGUAGES, ...Object.keys(LANGUAGE_NAMES)])) {
      expect(LANGUAGE_NAMES[lang], lang).toBeTruthy()
      expect(highlightCode('x', lang), lang).not.toBeNull()
    }
  })

  it.each([
    ['session.jsonl', 'json'], ['train.ndjson', 'json'], ['nb.ipynb', 'json'], ['.prettierrc', 'json'], ['a.code-workspace', 'json'],
    ['rule.mdc', 'markdown'], ['page.mdx', 'markdown'], ['chat.prompty', 'markdown'], ['C:\\site\\llms.txt', 'markdown'], ['.cursorrules', 'markdown'],
    ['app.slnx', 'xml'], ['App.vue', 'xml'], ['.env', 'bash'], ['.env.local', 'bash'], ['.npmrc', 'ini'], ['Cargo.lock', 'ini'],
    ['Containerfile', 'dockerfile'], ['Containerfile.dev', 'dockerfile'], ['Jenkinsfile', 'groovy'], ['Gemfile', 'ruby'], ['x.pyi', 'python'],
    ['chat_template.jinja', 'jinja'], ['play.yml.j2', 'jinja'], ['p.hbs', 'handlebars'], ['onnx.proto', 'protobuf'], ['CMakeLists.txt', 'cmake'],
    ['nginx.conf', 'nginx'], ['other.conf', 'ini'], ['build.gradle', 'gradle'], ['build.gradle.kts', 'kotlin'], ['a.R', 'r'],
    ['main.bicep', 'bicep'], ['main.bicepparam', 'bicep'], ['main.tf', 'hcl'], ['main.tofu', 'hcl'], ['.terraform.lock.hcl', 'hcl'], ['Modelfile', 'modelfile'], ['Modelfile.coder', 'modelfile'],
  ])('%s is %s', (file, lang) => expect(languageFor(file)).toBe(lang))

  it('leaves other names plain, also those of object members', () => {
    for (const f of ['notes.txt', 'yarn.lock', 'constructor', 'a.constructor', 'model.gguf']) expect(languageFor(f), f).toBeNull()
    expect(languageForFence('constructor')).toBeNull()
  })

  it('knows the new languages as fences', () => {
    expect(languageForFence('terraform')).toBe('hcl')
    expect(languageForFence('tf')).toBe('hcl')
    expect(languageForFence('bicep')).toBe('bicep')
    expect(languageForFence('jinja2')).toBe('jinja')
    expect(languageForFence('dotenv')).toBe('bash')
    expect(languageForFence('mermaid')).toBeNull()
  })
})

describe('front matter in Markdown', () => {
  const doc = '---\nname: x\ndescription: use when\n---\n# Title\n'

  it('is YAML at the start of the text', () => {
    expect(scoped(doc, 'SKILL.md', 'attr')).toEqual(['name:', 'description:'])
    expect(scoped(doc, 'SKILL.md', 'meta')).toEqual(['---', '---'])
    expect(scoped(doc, 'SKILL.md', 'section')).toEqual(['# Title'])
    expect(scoped(doc.replaceAll('\n', '\r\n'), 'SKILL.md', 'attr')).toEqual(['name:', 'description:'])
  })

  it('does not touch a rule elsewhere, or one that nothing closes', () => {
    expect(scoped(`Text\n\n${doc}`, 'a.md', 'attr')).toEqual([])
    expect(scoped('---\n# Title\nname: x\n', 'a.md', 'section')).toEqual(['# Title'])
    expect(scoped('---\n# Title\nname: x\n', 'a.md', 'attr')).toEqual([])
  })
})

const BICEP = `// note
targetScope = 'resourceGroup'
@description('The name')
param name string = 'app'
var text = '''
it's raw \${x}
'''
resource sa 'Microsoft.Storage/storageAccounts@2023-01-01' = if (name != '') {
  name: 'st\${uniqueString(resourceGroup().id, 'a')}x'
  properties: { count: 3, on: true }
}
output id string = sa.id
`

const HCL = `# note
resource "azurerm_storage_account" "main" {
  name  = "st\${lower(var.name)}x"
  count = 2
  tags  = { a = true }
  text  = <<-EOT
    hello \${var.x}
  EOT
  ok = a == b
}
`

const MODELFILE = `# note
FROM llama3.2:3b
PARAMETER temperature 0.7
SYSTEM """
You are {{ .Name }}
FROM here is text
"""
message user hi
`

const JINJA = `{# note #}
{%- for message in messages -%}
<|im_start|>{{ message.from + '\\n' + message['content'] | trim }}
{%- elif x -%}<b>hi</b>
{% raw %}{{ not_a_var }}{% endraw %}
`

describe('own grammars', () => {
  it('Bicep', () => {
    const s = (scope: string): string[] => scoped(BICEP, 'main.bicep', scope)
    expect(s('comment')).toEqual(['// note'])
    expect(s('meta')).toEqual(['@description'])
    expect(s('keyword')).toEqual(['targetScope', 'param', 'var', 'resource', 'if', 'output'])
    expect(s('variable')).toEqual(['name', 'text', 'sa', 'id'])
    expect(s('attr').map((x) => x.trim())).toEqual(['name', 'properties'])
    expect(s('title function_')).toEqual(['uniqueString', 'resourceGroup'])
    expect(s('string')).toContain("'''\nit&#x27;s raw ${x}\n'''".replaceAll("'''", '&#x27;&#x27;&#x27;'))
    expect(s('number')).toEqual(['3'])
    expect(s('literal')).toEqual(['true'])
  })

  it('HCL', () => {
    const s = (scope: string): string[] => scoped(HCL, 'main.tf', scope)
    expect(s('comment')).toEqual(['# note'])
    expect(s('keyword')).toEqual(['resource'])
    expect(s('attr')).toEqual(['name', 'count', 'tags', 'a', 'text', 'ok'])
    expect(s('title function_')).toEqual(['lower'])
    expect(s('subst')).toHaveLength(2)
    expect(s('string')).toContain('&lt;&lt;-EOT\n    hello ')
    expect(s('literal')).toEqual(['true'])
  })

  it('Modelfile', () => {
    const s = (scope: string): string[] => scoped(MODELFILE, 'Modelfile', scope)
    expect(s('keyword')).toEqual(['FROM', 'PARAMETER', 'SYSTEM', 'message'])
    expect(s('attr')).toEqual(['temperature', 'user'])
    expect(s('number')).toEqual(['0.7'])
    expect(s('template-variable')).toEqual(['{{ .Name }}'])
  })

  it('Jinja', () => {
    const s = (scope: string): string[] => scoped(JINJA, 'chat_template.jinja', scope)
    expect(s('comment')).toEqual(['{# note #}'])
    expect(s('keyword')).toEqual(['for', 'in', 'elif'])
    expect(s('title function_')).toEqual(['trim'])
    expect(s('template-variable')).toHaveLength(1)
    expect(s('name')).toEqual(['b', 'b'])
  })

  it('keep the text as it is', () => {
    for (const [text, file] of [[BICEP, 'a.bicep'], [HCL, 'a.tf'], [MODELFILE, 'Modelfile'], [JINJA, 'a.jinja'], ['---\na: 1\n---\n<b>', 'a.md']])
      expect(plain(html(text, file)), file).toBe(text)
  })
})
