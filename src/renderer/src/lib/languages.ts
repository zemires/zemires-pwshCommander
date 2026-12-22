// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// File name → highlight.js language id (kept apart from highlight.ts so it loads without highlight.js).

const BY_EXT: Record<string, string> = {
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', ps1xml: 'xml',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json',
  xml: 'xml', html: 'xml', htm: 'xml', xhtml: 'xml', svg: 'xml', xaml: 'xml', config: 'xml', manifest: 'xml',
  csproj: 'xml', vbproj: 'xml', fsproj: 'xml', props: 'xml', targets: 'xml', resx: 'xml', nuspec: 'xml', xsd: 'xml', xsl: 'xml',
  css: 'css', scss: 'scss', less: 'scss',
  cs: 'csharp', csx: 'csharp',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
  java: 'java', kt: 'kotlin', kts: 'kotlin', go: 'go', rs: 'rust',
  py: 'python', pyw: 'python', rb: 'ruby', php: 'php', lua: 'lua',
  sh: 'bash', bash: 'bash', zsh: 'bash',
  bat: 'dos', cmd: 'dos',
  ini: 'ini', cfg: 'ini', conf: 'ini', toml: 'ini', editorconfig: 'ini', gitconfig: 'ini', reg: 'ini', inf: 'ini',
  yml: 'yaml', yaml: 'yaml',
  md: 'markdown', markdown: 'markdown',
  sql: 'sql', diff: 'diff', patch: 'diff',
  mk: 'makefile',
}

const BY_NAME: Record<string, string> = {
  dockerfile: 'dockerfile', makefile: 'makefile', gnumakefile: 'makefile',
  '.bashrc': 'bash', '.zshrc': 'bash', '.profile': 'bash', '.gitconfig': 'ini', '.editorconfig': 'ini',
}

export const LANGUAGE_NAMES: Record<string, string> = {
  bash: 'Shell', c: 'C', cpp: 'C++', csharp: 'C#', css: 'CSS', diff: 'Diff', dockerfile: 'Dockerfile', dos: 'Batch',
  go: 'Go', ini: 'INI', java: 'Java', javascript: 'JavaScript', json: 'JSON', kotlin: 'Kotlin', lua: 'Lua',
  makefile: 'Makefile', markdown: 'Markdown', php: 'PHP', powershell: 'PowerShell', python: 'Python', ruby: 'Ruby',
  rust: 'Rust', scss: 'SCSS', sql: 'SQL', typescript: 'TypeScript', xml: 'XML', yaml: 'YAML',
}

/** Info-string names of a Markdown fence that are not themselves highlight.js ids or file extensions. */
const BY_FENCE: Record<string, string | null> = {
  '': 'powershell', pwsh: 'powershell', ps: 'powershell', posh: 'powershell', ps1: 'powershell',
  shell: 'bash', sh: 'bash', zsh: 'bash', console: 'bash', terminal: 'bash', shellsession: 'bash',
  cmd: 'dos', bat: 'dos', batch: 'dos', 'c#': 'csharp', 'c++': 'cpp', golang: 'go', docker: 'dockerfile',
  html: 'xml', xaml: 'xml', svg: 'xml', toml: 'ini', jsonc: 'json', md: 'markdown', patch: 'diff',
  text: null, txt: null, plaintext: null, plain: null, output: null, log: null,
}

/** highlight.js language id for a Markdown fence's info string (`powershell`, `js`, ''), or null for plain text. */
export function languageForFence(info: string): string | null {
  const lang = info.trim().split(/\s+/)[0].toLowerCase()
  if (lang in BY_FENCE) return BY_FENCE[lang]
  if (LANGUAGE_NAMES[lang]) return lang
  return languageFor(`x.${lang}`)
}

/** highlight.js language id for a file name or path, or null when the type is not known. */
export function languageFor(fileName: string): string | null {
  const name = (fileName.split(/[\\/]/).pop() ?? '').toLowerCase()
  if (BY_NAME[name]) return BY_NAME[name]
  if (name.startsWith('dockerfile.')) return 'dockerfile'
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? (BY_EXT[name.slice(dot + 1)] ?? null) : null
}
