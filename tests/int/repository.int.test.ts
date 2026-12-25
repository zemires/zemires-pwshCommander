// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped Repository plugin: its describer and Get-PcRepositoryCommand (Repositories.cs).
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { runCommands } from '../../src/renderer/src/lib/markdown'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir } from './helpers'
import { evaluate, reload, root as dir, s, userDir, usePluginSession } from './pluginSession'

describe('Repository (shipped)', () => {
  usePluginSession()

  beforeAll(async () => {
    cpSync(resolve(testsDir, '../resources/plugins/Repository'), join(userDir, 'Repository'), { recursive: true })
    const { def, plugins } = await reload()
    expect(plugins.find((p) => p.name === 'Repository')).toMatchObject({ status: 'ok', source: 'user' })
    expect(def.errors.filter((e) => e.includes('Repository'))).toEqual([])
  }, 60000)

  const make = (name: string, files: Record<string, string>): string => {
    const root = join(dir, name)
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), text)
    }
    return root
  }
  /** The commands by group, as the page reads them from the facts' Markdown. */
  const commands = async (root: string): Promise<{ describer: string; groups: Record<string, string[]>; markdown: string; technologies?: string; instructions?: string }> => {
    const d = await s.request('describe', { path: root, maxBytes: 65536 })
    const markdown = d.facts.markdown ?? ''
    const groups: Record<string, string[]> = {}
    for (const m of markdown.matchAll(/\*\*(\w+)\*\*\n\n(`{3,})run\n([\s\S]*?)\n\2(?:\n|$)/g)) groups[m[1]] = runCommands(m[3]).map((c) => c.command)
    return { describer: d.describer, groups, markdown, technologies: d.facts.rows.find((r) => r.label === 'Technologies')?.value, instructions: d.instructions }
  }

  it('.NET with Aspire: Visual Studio, VS Code, restore, build, test, start the AppHost', async () => {
    const root = make("it's net", {
      'App One.sln': '',
      'src/Shop.AppHost/Shop.AppHost.csproj': '<Project Sdk="Aspire.AppHost.Sdk/13.0.0"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>',
      'src/Api/Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
      'src/Lib/Lib.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
      'tests/Api.Tests/Api.Tests.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup></Project>',
      'node_modules/x/X.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
    })
    // A `code` on PATH, whatever this machine has installed.
    const bin = make('bin-code', { 'code.cmd': '' })
    await s.request('run', { kind: 'silent', script: `$env:PATH = ${q(bin + ';')} + $env:PATH` })
    const { describer, groups, instructions } = await commands(root)
    expect(describer).toBe('repository')
    expect(instructions).toMatch(/^Explain this code repository/)
    expect(groups.Open).toEqual([`Invoke-Item -LiteralPath ${q(join(root, 'App One.sln'))}`, `code ${q(root)}`])
    expect(groups.Setup).toEqual(["dotnet restore 'App One.sln'"])
    expect(groups.Build).toEqual(["dotnet build 'App One.sln'"])
    expect(groups.Test).toEqual(["dotnet test 'App One.sln'"])
    expect(groups.Run).toEqual(['dotnet run --project src\\Api\\Api.csproj'])
    const host = 'src\\Shop.AppHost\\Shop.AppHost.csproj'
    expect(groups.Aspire).toEqual([`aspire run --apphost ${host}`, `aspire start --apphost ${host}`, `dotnet run --project ${host}`])
  }, 60000)

  it('package.json: the package manager, scripts by kind, names that need run or quotes, no hooks', async () => {
    const scripts = { dev: 'vite', build: 'vite build', prebuild: 'x', 'test:int': 'vitest', deploy: 'x', "we;ird'": 'x', 'bad\u001bname': 'x', headers: 'node h.ts' }
    const root = make('node', { 'package.json': JSON.stringify({ scripts }), 'pnpm-lock.yaml': '', 'packages/a/package.json': JSON.stringify({ scripts: { dev: 'x' } }) })
    const { groups } = await commands(root)
    expect(groups.Setup).toEqual(['pnpm install'])
    expect(groups.Run).toEqual(['pnpm dev'])
    expect(groups.Build).toEqual(['pnpm build'])
    expect(groups.Test).toEqual(['pnpm test:int'])
    expect(groups.Scripts).toEqual(['pnpm run deploy', "pnpm run 'we;ird'''", 'pnpm headers'])
    // A workspace's package: the lock file above it.
    expect((await commands(join(root, 'packages', 'a'))).groups.Run).toEqual(['pnpm dev'])

    const npm = make('npm', { '.git/HEAD': '', 'package.json': JSON.stringify({ scripts: { start: 'x', test: 'x', dev: 'x' } }) })
    const n = (await commands(npm)).groups
    expect(n.Run).toEqual(['npm start', 'npm run dev'])
    expect(n.Test).toEqual(['npm test'])
  }, 60000)

  it('README: shell blocks, prompts, inline commands; not other code, output, scripts or what was found already', async () => {
    const readme = [
      '# Demo',
      '## Getting *started*',
      '```bash',
      '# comment',
      'pnpm install',
      'docker run \\',
      '  -p 80:80 demo   # the server',
      '```',
      '```',
      '$ demo --version',
      '1.2.3',
      '```',
      '```js',
      'run()',
      '```',
      '```powershell',
      'foreach ($x in 1) {',
      '  $x',
      '}',
      '```',
      '## Checks',
      'Run `dotnet format` or `pnpm <name>`; see `config.json`.',
      '````sh',
      'echo one',
      'echo ```x',
      '````',
    ].join('\n')
    const root = make('readme', { 'README.md': readme, 'package.json': '{}', 'pnpm-lock.yaml': '' })
    const { groups, markdown } = await commands(root)
    expect(groups.README).toEqual(['docker run -p 80:80 demo', 'demo --version', 'dotnet format', 'echo one', 'echo ```x'])
    expect(markdown).toContain('# Getting started\ndocker run')
    // A command of backticks does not close the fence.
    expect(markdown).toContain('**README**\n\n````run\n')
  }, 60000)

  it('Python: pip with a virtual environment, uv, Django, pytest', async () => {
    const pip = (await commands(make('py', { 'requirements.txt': 'pytest\nruff\n', 'manage.py': '', 'main.py': '' }))).groups
    expect(pip.Setup).toEqual([
      'python -m venv .venv',
      '.\\.venv\\Scripts\\Activate.ps1',
      'python -m pip install -r requirements.txt',
      'python manage.py migrate',
    ])
    expect(pip.Run).toEqual(['python manage.py runserver', 'python main.py'])
    expect(pip.Test).toEqual(['python -m pytest', 'python -m ruff check'])
    const uv = (await commands(make('uv', { 'pyproject.toml': '[project]\nname = "x"\n[build-system]\n[tool.pytest.ini_options]\n', 'uv.lock': '', 'app.py': '' }))).groups
    expect(uv).toMatchObject({ Setup: ['uv sync'], Build: ['uv build'], Run: ['uv run python app.py'], Test: ['uv run pytest'] })
  }, 60000)

  it('Go and Rust: programs in cmd, workspace members', async () => {
    const go = (await commands(make('go', { 'go.mod': 'module x', 'cmd/server/main.go': 'package main', 'cmd/cli/main.go': 'package main' }))).groups
    expect(go).toMatchObject({ Setup: ['go mod download'], Build: ['go build ./...'], Run: ['go run ./cmd/cli', 'go run ./cmd/server'], Test: ['go test ./...', 'go vet ./...'] })
    const member = '[package]\nname = "tool"\nversion = "0.1.0"\n[dependencies]\n'
    const rust = (await commands(make('rust', { 'Cargo.toml': '[workspace]\nmembers = ["crates/*"]', 'crates/tool/Cargo.toml': member, 'crates/tool/src/main.rs': '' }))).groups
    // A member belongs to the workspace: no commands of its own folder.
    expect(rust).toMatchObject({ Build: ['cargo build', 'cargo build --release'], Run: ['cargo run -p tool'], Test: ['cargo test', 'cargo clippy --all-targets'] })
  }, 60000)

  it('Java, Kotlin and Android: Maven, Gradle, their editors', async () => {
    const bin = make('bin-java', { 'studio64.exe': '', 'idea64.exe': '', 'eclipse.exe': '' })
    await s.request('run', { kind: 'silent', script: '$env:PATH = ' + q(bin + ';') + ' + $env:PATH' })
    const maven = make('maven', { 'pom.xml': '<artifactId>spring-boot-maven-plugin</artifactId>', 'mvnw.cmd': '', 'module/pom.xml': '' })
    const m = (await commands(maven)).groups
    expect(m).toMatchObject({ Build: ['.\\mvnw.cmd package', '.\\mvnw.cmd clean install'], Run: ['.\\mvnw.cmd spring-boot:run'], Test: ['.\\mvnw.cmd test'] })
    expect(m.Open).toContain('Start-Process idea64 -ArgumentList ' + q('"' + maven + '"'))
    expect(m.Open).toContain('Start-Process eclipse')

    const kotlin = await commands(make('kotlin', { 'settings.gradle.kts': '', 'app/build.gradle.kts': 'plugins {\n  kotlin("jvm")\n  application\n}' }))
    expect(kotlin.technologies).toBe('Kotlin (Gradle)')
    expect(kotlin.groups).toMatchObject({ Build: ['gradle build'], Run: ['gradle run'], Test: ['gradle test'] })

    const root = make('android', {
      'settings.gradle.kts': '',
      'gradlew.bat': '',
      'gradle/libs.versions.toml': 'android-application = { id = "com.android.application" }\nkotlin-android = { id = "org.jetbrains.kotlin.android" }',
      'app/build.gradle.kts': 'plugins { alias(libs.plugins.android.application) }',
    })
    const android = await commands(root)
    expect(android.technologies).toBe('Android, Kotlin (Gradle)')
    expect(android.groups.Open).toContain('Start-Process studio64 -ArgumentList ' + q('"' + root + '"'))
    expect(android.groups.Build).toEqual(['.\\gradlew.bat assembleDebug', '.\\gradlew.bat assembleRelease'])
    expect(android.groups.Run).toEqual(['.\\gradlew.bat installDebug'])
  }, 60000)

  it('C++ and .NET Framework: CMake with presets, vcpkg, MSBuild for what dotnet cannot build', async () => {
    const cmake = (await commands(make('cmake', { 'CMakeLists.txt': 'enable_testing()', 'vcpkg.json': '{}', 'build/Gen.sln': '' }))).groups
    expect(cmake).toMatchObject({
      Setup: ['vcpkg install', 'cmake -S . -B build'],
      Build: ['cmake --build build'],
      Test: ['ctest --test-dir build -C Debug --output-on-failure'],
    })
    const presets = { configurePresets: [{ name: 'base', hidden: true }, { name: 'x64' }], buildPresets: [{ name: 'x64-debug' }] }
    const p = (await commands(make('presets', { 'CMakeLists.txt': '', 'CMakePresets.json': JSON.stringify(presets) }))).groups
    expect(p).toMatchObject({ Setup: ['cmake --preset x64'], Build: ['cmake --build --preset x64-debug'] })

    const bin = make('bin-msbuild', { 'msbuild.exe': '' })
    await s.request('run', { kind: 'silent', script: '$env:PATH = ' + q(bin + ';') + ' + $env:PATH' })
    const cpp = await commands(make('cpp', { 'App.sln': 'Project("{8BC9}") = "App", "App\\App.vcxproj", "{1}"', 'App/App.vcxproj': '<Project></Project>' }))
    expect(cpp.technologies).toBe('C++ (Visual Studio)')
    expect(cpp.groups.Build).toEqual(['msbuild App.sln -m -restore -p:RestorePackagesConfig=true'])
    expect(cpp.groups.Setup).toBeUndefined()
    const old = (await commands(make('old', { 'Old.sln': '"Old\\Old.csproj"', 'Old/Old.csproj': '<Project ToolsVersion="15.0"><OutputType>Exe</OutputType></Project>' }))).groups
    expect(old.Build).toEqual(['msbuild Old.sln -m -restore -p:RestorePackagesConfig=true'])
    expect(old.Run).toBeUndefined()
  }, 60000)

  it('Docker, Terraform, OpenTofu, Terragrunt', async () => {
    const docker = (await commands(make('My App', { 'compose.yaml': '', Dockerfile: '' }))).groups
    expect(docker).toMatchObject({ Run: ['docker compose up', 'docker compose up -d', 'docker compose down'], Build: ['docker build -t my-app .'] })

    // Both tools on PATH, so neither is chosen for being the only one.
    const bin = make('bin-tf', { 'terraform.exe': '', 'tofu.exe': '' })
    await s.request('run', { kind: 'silent', script: '$env:PATH = ' + q(bin + ';') + ' + $env:PATH' })
    const tf = await commands(make('tf', { 'main.tf': '', 'terraform.tfvars': '', 'dev.tfvars': '', 'modules/net/main.tf': '' }))
    expect(tf.technologies).toBe('Terraform')
    expect(tf.groups.Infrastructure).toEqual(
      ['init', 'validate', 'fmt -recursive', 'plan', "plan '-var-file=dev.tfvars'", 'apply'].map((c) => 'terraform ' + c),
    )
    const tofu = (await commands(make('tofu', { '.git/HEAD': '', 'infra/main.tofu': '', 'modules/net/main.tf': '' }))).groups
    expect(tofu.Infrastructure[0]).toBe('Set-Location infra; tofu init')
    expect(tofu.Infrastructure.every((c) => c.startsWith('Set-Location infra; tofu '))).toBe(true)

    const unit = (await commands(make('tg-unit', { 'terragrunt.hcl': '', 'main.tf': '' }))).groups
    expect(unit.Infrastructure).toEqual(['terragrunt init', 'terragrunt validate', 'terragrunt plan', 'terragrunt apply'])
    const live = (await commands(make('tg-live', { 'root.hcl': '', 'dev/app/terragrunt.hcl': '', 'dev/db/terragrunt.hcl': '' }))).groups
    expect(live.Infrastructure).toEqual(['init', 'validate', 'plan', 'apply'].map((c) => 'terragrunt run --all ' + c))
  }, 60000)

  it('PHP, Ruby, Flutter and Deno', async () => {
    expect((await commands(make('php', { 'composer.json': '{}', artisan: '' }))).groups).toMatchObject({ Setup: ['composer install'], Run: ['php artisan serve'] })
    expect((await commands(make('ruby', { Gemfile: '', 'spec/a.rb': '' }))).groups).toMatchObject({ Setup: ['bundle install'], Test: ['bundle exec rspec'] })
    expect((await commands(make('flutter', { 'pubspec.yaml': 'dependencies:\n  flutter:\n    sdk: flutter\n' }))).groups).toMatchObject({ Setup: ['flutter pub get'], Run: ['flutter run'] })
    expect((await commands(make('deno', { 'deno.json': '{ "tasks": { "dev": "deno run main.ts" } }' }))).groups).toMatchObject({ Run: ['deno task dev'], Test: ['deno test'] })
  }, 60000)

  it('projects in subfolders: their commands go there first; output folders are left out', async () => {
    const root = make('mixed', {
      '.git/HEAD': '',
      'my web/package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
      'services/api/go.mod': 'module x',
      'node_modules/a/package.json': '{}',
    })
    const { groups, markdown, technologies } = await commands(root)
    expect(technologies).toBe('Node.js (npm), Go')
    expect(groups.Setup).toEqual(["Set-Location 'my web'; npm install", 'Set-Location services\\api; go mod download'])
    expect(groups.Run).toEqual(["Set-Location 'my web'; npm run dev"])
    expect(markdown).toContain('# my web: dev: vite')
  }, 60000)

  it('says when a tool is not on PATH', async () => {
    const root = make('no-path', { 'go.mod': 'module x' })
    await s.request('run', { kind: 'silent', script: '$global:keepPath = $env:PATH; $env:PATH = ' + q(join(dir, 'nothing')) })
    try {
      expect((await commands(root)).markdown).toContain('# Build (go.mod) · go is not on PATH\ngo build ./...')
    } finally {
      await s.request('run', { kind: 'silent', script: '$env:PATH = $global:keepPath' })
    }
  }, 60000)

  it('Get-PcRepositoryCommand: objects for the terminal and scripts, of the given folder or the current one', async () => {
    const root = make('cmdlet', { 'go.mod': 'module x', 'a.txt': '' })
    const list = '| Where-Object Group -eq Build | ForEach-Object { "$($_.Command) in $($_.Folder)" }'
    expect(await evaluate(`Get-PcRepositoryCommand ${q(root)} ${list}`)).toBe(`go build ./... in ${root}`)
    expect(await evaluate(`Push-Location ${q(root)}; Get-PcRepositoryCommand ${list}; Pop-Location`)).toBe(`go build ./... in ${root}`)
    expect(await evaluate(`Get-PcRepositoryCommand ${q(join(dir, 'missing'))} -ErrorVariable e 2>$null; $e.Count`)).toBe('1')
  }, 60000)

  it('-Contains: the names the detection knows; which describer a folder gets and why; paths are refused', async () => {
    const sorted = (list: string): Promise<string> => evaluate(`(${list} | Sort-Object) -join ' '`)
    expect(await sorted('(Get-PcDescriber repository).Contains')).toBe(await sorted('[PwshCommander.Bridge.Repositories]::Markers'))
    const root = make('why', { 'App.SLN': '' })
    const match = (p: string): Promise<string> => evaluate(`Get-PcDescriber -Path ${q(p)} | ForEach-Object { "$($_.Describer): $($_.Reason)" }`)
    expect(await match(root)).toMatch(/^repository: kind Folder; contains \.git, /)
    expect(await match(join(root, 'App.SLN'))).toMatch(/^\(built-in\)/)
    // One with as many conditions, registered later (the user's), wins.
    await evaluate("Register-PcDescriber mine -Kind Folder -Contains '*.sln' -Instructions 'Mine.'")
    expect(await match(root)).toMatch(/^mine: /)
    await evaluate('Unregister-PcDescriber mine')
    expect(await evaluate("try { Register-PcDescriber bad -Contains 'a\\b' -Instructions x } catch { $_.Exception.Message }")).toMatch(/-Contains: 'a\\b' must be the name/)
  }, 60000)

  it('without the plugin a repository is a folder like others', async () => {
    const root = make('off', { 'go.mod': 'module x' })
    await reload(['Repository'])
    try {
      const { describer, groups } = await commands(root)
      expect(describer).toBe('folder')
      expect(groups).toEqual({})
    } finally {
      await reload()
    }
  }, 60000)

  it('leaves other folders to the folder describer', async () => {
    const { describer, groups } = await commands(make('plain', { 'README.md': '```sh\nls\n```', 'a.txt': 'x' }))
    expect(describer).toBe('folder')
    expect(groups).toEqual({})
  }, 60000)
})
