// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// File name → highlight.js language id (kept apart from highlight.ts so it loads without highlight.js).

const BY_EXT: Record<string, string> = {
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', ps1xml: 'xml',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json', jsonl: 'json', ndjson: 'json', ipynb: 'json',
  webmanifest: 'json', geojson: 'json', har: 'json', 'code-workspace': 'json', map: 'json', slnf: 'json',
  xml: 'xml', html: 'xml', htm: 'xml', xhtml: 'xml', svg: 'xml', xaml: 'xml', config: 'xml', manifest: 'xml',
  csproj: 'xml', vbproj: 'xml', fsproj: 'xml', props: 'xml', targets: 'xml', resx: 'xml', nuspec: 'xml', xsd: 'xml', xsl: 'xml',
  slnx: 'xml', wxs: 'xml', plist: 'xml', rss: 'xml', vue: 'xml', svelte: 'xml', astro: 'xml',
  css: 'css', scss: 'scss', less: 'scss',
  cs: 'csharp', csx: 'csharp',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
  java: 'java', kt: 'kotlin', kts: 'kotlin', go: 'go', rs: 'rust',
  py: 'python', pyw: 'python', pyi: 'python', rb: 'ruby', php: 'php', lua: 'lua',
  sh: 'bash', bash: 'bash', zsh: 'bash', env: 'bash',
  bat: 'dos', cmd: 'dos',
  ini: 'ini', cfg: 'ini', conf: 'ini', toml: 'ini', editorconfig: 'ini', gitconfig: 'ini', reg: 'ini', inf: 'ini',
  properties: 'ini', service: 'ini',
  yml: 'yaml', yaml: 'yaml',
  md: 'markdown', markdown: 'markdown', mdc: 'markdown', mdx: 'markdown', prompty: 'markdown',
  sql: 'sql', diff: 'diff', patch: 'diff',
  mk: 'makefile', cmake: 'cmake',
  jinja: 'jinja', jinja2: 'jinja', j2: 'jinja', hbs: 'handlebars', handlebars: 'handlebars',
  proto: 'protobuf', graphql: 'graphql', graphqls: 'graphql', gql: 'graphql', http: 'http', rest: 'http',
  r: 'r', jl: 'julia', swift: 'swift', dart: 'dart', scala: 'scala', sc: 'scala', sbt: 'scala', pl: 'perl', pm: 'perl',
  groovy: 'groovy', gradle: 'gradle', fs: 'fsharp', fsx: 'fsharp', fsi: 'fsharp', vb: 'vbnet', vbs: 'vbscript',
  nix: 'nix', tex: 'latex', sty: 'latex',
  bicep: 'bicep', bicepparam: 'bicep', tf: 'hcl', tofu: 'hcl', tfvars: 'hcl', hcl: 'hcl', tfstate: 'json', modelfile: 'modelfile',
}

const BY_NAME: Record<string, string> = {
  dockerfile: 'dockerfile', containerfile: 'dockerfile', modelfile: 'modelfile', makefile: 'makefile', gnumakefile: 'makefile',
  '.bashrc': 'bash', '.zshrc': 'bash', '.profile': 'bash', '.gitconfig': 'ini', '.editorconfig': 'ini', '.npmrc': 'ini',
  'cargo.lock': 'ini', 'poetry.lock': 'ini', 'uv.lock': 'ini',
  '.prettierrc': 'json', '.babelrc': 'json', '.clang-format': 'yaml',
  jenkinsfile: 'groovy', gemfile: 'ruby', rakefile: 'ruby', 'cmakelists.txt': 'cmake', 'nginx.conf': 'nginx',
  'llms.txt': 'markdown', 'llms-full.txt': 'markdown',
  '.cursorrules': 'markdown', '.windsurfrules': 'markdown', '.clinerules': 'markdown',
}

export const LANGUAGE_NAMES: Record<string, string> = {
  bash: 'Shell', bicep: 'Bicep', c: 'C', cmake: 'CMake', cpp: 'C++', csharp: 'C#', css: 'CSS', dart: 'Dart', diff: 'Diff',
  dockerfile: 'Dockerfile', dos: 'Batch', fsharp: 'F#', go: 'Go', gradle: 'Gradle', graphql: 'GraphQL', groovy: 'Groovy',
  handlebars: 'Handlebars', hcl: 'HCL', http: 'HTTP', ini: 'INI', java: 'Java', javascript: 'JavaScript', jinja: 'Jinja',
  json: 'JSON', julia: 'Julia', kotlin: 'Kotlin', latex: 'LaTeX', lua: 'Lua', makefile: 'Makefile', markdown: 'Markdown', modelfile: 'Modelfile', nginx: 'nginx', nix: 'Nix', perl: 'Perl', php: 'PHP',
  powershell: 'PowerShell', protobuf: 'Protocol Buffers', python: 'Python', r: 'R', ruby: 'Ruby',
  rust: 'Rust', scala: 'Scala', scss: 'SCSS', sql: 'SQL', swift: 'Swift', typescript: 'TypeScript',
  vbnet: 'VB.NET', vbscript: 'VBScript', xml: 'XML', yaml: 'YAML',
}

/** Info-string names of a Markdown fence that are not themselves highlight.js ids or file extensions. */
const BY_FENCE: Record<string, string | null> = {
  '': 'powershell', pwsh: 'powershell', ps: 'powershell', posh: 'powershell', ps1: 'powershell',
  shell: 'bash', sh: 'bash', zsh: 'bash', console: 'bash', terminal: 'bash', shellsession: 'bash',
  cmd: 'dos', bat: 'dos', batch: 'dos', 'c#': 'csharp', 'c++': 'cpp', golang: 'go', docker: 'dockerfile',
  html: 'xml', xaml: 'xml', svg: 'xml', toml: 'ini', jsonc: 'json', md: 'markdown', patch: 'diff',
  terraform: 'hcl', opentofu: 'hcl', dotenv: 'bash', jsonlines: 'json', 'f#': 'fsharp',
  text: null, txt: null, plaintext: null, plain: null, output: null, log: null,
}

/** highlight.js language id for a Markdown fence's info string (`powershell`, `js`, ''), or null for plain text. */
export function languageForFence(info: string): string | null {
  const lang = info.trim().split(/\s+/)[0].toLowerCase()
  if (Object.hasOwn(BY_FENCE, lang)) return BY_FENCE[lang]
  if (Object.hasOwn(LANGUAGE_NAMES, lang)) return lang
  return languageFor(`x.${lang}`)
}

/** highlight.js language id for a file name or path, or null when the type is not known. */
export function languageFor(fileName: string): string | null {
  const name = (fileName.split(/[\\/]/).pop() ?? '').toLowerCase()
  if (Object.hasOwn(BY_NAME, name)) return BY_NAME[name]
  // Names with a variant after them: Dockerfile.dev, .env.local.
  const variant = /^(dockerfile|containerfile|modelfile|\.env)\./.exec(name)?.[1]
  if (variant) return variant === '.env' ? 'bash' : BY_NAME[variant]
  const dot = name.lastIndexOf('.')
  const ext = name.slice(dot + 1)
  return dot >= 0 && Object.hasOwn(BY_EXT, ext) ? BY_EXT[ext] : null
}

/** Every language id a file name or a fence can give; each is registered in highlight.ts (a test checks it). */
export const MAPPED_LANGUAGES: ReadonlySet<string> = new Set([BY_EXT, BY_NAME, BY_FENCE].flatMap((m) => Object.values(m)).filter((l) => l !== null))
