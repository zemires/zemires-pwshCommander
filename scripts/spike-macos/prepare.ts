// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// macOS spike (docs/design/plans/2026-12-27-macos-spike.md): builds a portable copy of the bridge into
// out/spike-macos/app/bridge. The product's sources are not changed: they are copied, and the copy is patched so that
//   - it targets net8.0 without WPF, with the files that need WPF replaced by Stubs.cs;
//   - the wake asks the app over the socket ({t:'wake'}) instead of writing into the Windows console;
//   - the wake chords are those of WAKES in session.ts, which run.ts tries in turn. F24, the chord on Windows, .NET
//     cannot read from a Unix terminal.
// Every patch must find its text exactly once, so a changed bridge fails here rather than in the tests.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const bridge = join(root, 'bridge/PwshCommander.Bridge')
export const outDir = join(root, 'out/spike-macos')
const src = join(outDir, 'src')
const app = join(outDir, 'app')

const WPF_FILES = ['Clipboard.cs', 'Exif.cs', 'ImageConvert.cs', 'ImageMetadata.cs', 'Media.cs', 'RawDecoder.cs']

function patch(file: string, changes: [from: string, to: string][]): void {
  let text = readFileSync(join(src, file), 'utf8')
  for (const [from, to] of changes) {
    if (text.split(from).length !== 2) throw new Error(`${file}: expected exactly once: ${from}`)
    text = text.replace(from, () => to)
  }
  writeFileSync(join(src, file), text)
}

rmSync(src, { recursive: true, force: true })
rmSync(app, { recursive: true, force: true })
mkdirSync(src, { recursive: true })
for (const f of readdirSync(bridge)) {
  if (/\.(cs|ps1|csproj)$/.test(f) && !WPF_FILES.includes(f)) cpSync(join(bridge, f), join(src, f))
}
cpSync(join(import.meta.dirname, 'Stubs.cs'), join(src, 'Stubs.cs'))

patch('PwshCommander.Bridge.csproj', [
  ['<TargetFramework>net8.0-windows</TargetFramework>', '<TargetFramework>net8.0</TargetFramework>'],
  ['<UseWPF>true</UseWPF>', '<NoWarn>$(NoWarn);CA1416;CS0162</NoWarn>'],
])
patch('Native.cs', [['if (!OperatingSystem.IsWindows()) return false;', 'if (Engine.Connected) return Engine.RequestWake();']])
patch('Engine.cs', [
  ['    private static void Wake()', `    internal static bool RequestWake() => _pipe?.TrySend(new { t = "wake" }) ?? false;\n\n    private static void Wake()`],
])
// SetApartmentState throws outside Windows, and the icons' thread starts while the bridge connects.
for (const f of ['Describe.cs', 'Icons.cs', 'NetworkProvider.cs', 'ShellMenu.cs', 'Thumbs.cs']) {
  patch(f, [['t.SetApartmentState(ApartmentState.STA);', 't.TrySetApartmentState(ApartmentState.STA);']])
}
// Setting an execution policy throws outside Windows, which has none: the listing pool did not open.
patch('Lister.cs', [['iss.ExecutionPolicy = ExecutionPolicy.Bypass;', 'if (OperatingSystem.IsWindows()) iss.ExecutionPolicy = ExecutionPolicy.Bypass;']])
patch('init.ps1', [["-Chord 'Ctrl+Alt+Shift+F24'", "-Chord ([string][char]0xFFFD),'Ctrl+@','Ctrl+Alt+Shift+F20','Ctrl+Alt+Shift+F12'"]])

execFileSync('dotnet', ['build', join(src, 'PwshCommander.Bridge.csproj'), '-c', 'Release', '-o', join(app, 'bridge'), '--nologo', '-v', 'q'], { stdio: 'inherit' })

// What init.ps1 expects next to the bridge folder. No shipped plugins: they are not part of the question.
cpSync(join(root, 'resources/keys.ps1'), join(app, 'keys.ps1'))
cpSync(join(root, 'resources/agent'), join(app, 'agent'), { recursive: true })
mkdirSync(join(app, 'plugins'), { recursive: true })
console.log(`Portable bridge: ${join(app, 'bridge')}`)
