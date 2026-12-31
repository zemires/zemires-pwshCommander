# Agent skill for writing plugins: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** pwshCommander ships an Agent Skill that teaches the user's own coding agent to write plugins, installs it with one command and keeps it in step with the app.

**Architecture:** A Node script builds the skill from hand-written files, `docs/plugins.md` and the sample plugins into `resources/skills`, which Tauri bundles. A C# class in the bridge does all file work (states, install, uninstall, refresh); three cmdlets, a `Show-PcDialog` form and a background check after connecting use it. The skill's own script runs `Test-PcPlugin` outside the app.

**Tech stack:** TypeScript on Node 26 (build script, unit tests), C# `net8.0-windows` (bridge), PowerShell 7.4.6+, vitest integration tests against a real pwsh.

**Spec:** [../specs/2026-12-31-plugin-skill-design.md](../specs/2026-12-31-plugin-skill-design.md). Read it with this plan. Issue #372.

## Global constraints

- Skill folder name and frontmatter `name`: `pwshcommander-plugins`. `description` at most 1024 characters, `compatibility` at most 500, `SKILL.md` under 500 lines. Only fields of the open specification.
- Licence of the skill and `docs/plugin-sample`: `MIT-0`, copyright zemires GmbH. The app and `docs/plugins.md` keep the repository's licence.
- Folders: `~\.claude\skills` (Claude Code) and `~\.agents\skills` (Codex, Copilot, Gemini CLI). No text of the app names Cursor.
- Never overwrite an edited copy without `-Force`; never touch a `Foreign` folder or a link; a refresh never creates a copy.
- Never touch the main runspace from another thread: the refresh uses files only.
- The log takes the area `skill` and the error's type and code, never a path or message.
- Tests never touch the real home folder: `PWSHCMD_TEST_HOME` replaces it, and `tests/int/globalSetup.ts` sets it for every integration test.
- No new dependency. New source files get the header (`pnpm headers`), except under `skills/`.
- Stop a running app before `pnpm bridge`. Commit steps apply only once the user has asked for commits.
- Pull requests: tasks 1–4, tasks 5–6, task 7. Each updates the documentation it names.

## Review focus

Most likely first; each has its test in the task named.

1. An install killed between the two renames: the next install or refresh puts the old copy back or finishes, and no temporary folder stays (task 5).
2. Paths with spaces, `[`, `]` and `'` (a user named `O'Neil [x]`): installing and `Test-Plugin.ps1` work (tasks 2 and 5).
3. `-Path` given the skill folder itself (`…\skills\pwshcommander-plugins`): refused with a message, not nested (task 5).
4. Sources checked out with CRLF or LF: the same digest, so a build machine's setting never makes copies "outdated" (task 1).
5. A plugin that prints while loading: `Test-Plugin.ps1` still writes only JSON to stdout (task 2).

## Files

| File | Responsibility |
|---|---|
| `scripts/skill.ts` | Splits `docs/plugins.md`, copies files, writes `skill.json` |
| `skills/pwshcommander-plugins/` | Hand-written: `SKILL.md`, `LICENSE`, `scripts/Test-Plugin.ps1` |
| `resources/skills/` | Build output, git-ignored |
| `bridge/PwshCommander.Bridge/AgentSkill.cs` | Folders, states, install, uninstall, refresh; no PowerShell types |
| `bridge/PwshCommander.Bridge/AgentSkillCmdlets.cs` | `Get-`, `Install-`, `Uninstall-PcSkill` |
| `bridge/PwshCommander.Bridge/init.ps1` | `Show-PcSkillDialog` |
| `tests/skill.test.ts`, `tests/int/skill.int.test.ts` | Tests |

---

### Task 1: Build script

**Files:**
- Create: `scripts/skill.ts`, `tests/skill.test.ts`
- Modify: `package.json`, `.gitignore`

**Interfaces — produces:**

```ts
export const SKILL_NAME = 'pwshcommander-plugins'
/** Heading (exact text, without the #) → reference file, or null when left out. Children inherit. */
export const SECTIONS: Record<string, string | null>
export function splitReference(markdown: string, sections?: typeof SECTIONS): Map<string, string> // 'drives.md' → text
export interface SkillManifest { digest: string; files: Record<string, string> }
export function manifestOf(files: Map<string, Buffer>): SkillManifest // paths with '/'
export function buildSkill(root: string): Map<string, Buffer>          // every file, skill.json included
```

`SECTIONS` holds (a heading not listed inherits from its parent):

| File | Headings of `docs/plugins.md` |
|---|---|
| `getting-started.md` | `Quick start`, `The plugin folder`, `How a plugin is loaded`, `API reference (ApiVersion 1)`, ``Checking a plugin: `Test-PcPlugin` ``, `What is private`, `Sample: the Hashes plugin`, `Problems and troubleshooting`, `Security`, `Sharing a plugin`, `ApiVersion 1` |
| `keys-and-commands.md` | `Keys, commands, menu and toolbar`, `Selection variables`, ``Hotlist entries: `Add-PcHotlistItem` `` |
| `cmdlets.md` | `Cmdlets` |
| `files-and-system.md` | The `####` sections on disk usage, processes, services, multi-rename, folders, Git and cloud files |
| `media.md` | The `####` sections on images, image metadata, video and audio |
| `drives.md` | ``Drives: `Register-PcDrive` ``, `Sample: the Bookmarks drive` |
| `dialogs-and-lists.md` | Dialogs, list actions, terminal tabs, viewer; `Sample: the Renamer dialog`, `Sample: the Duplicates list`, `Sample: the LogTail tab` |
| `columns-and-colours.md` | Columns, decorations, file colours; `Sample: the GitStatus column` |
| `describers-and-agent.md` | Describers, agent instructions |
| `content-stores.md` | ``Content stores (API 1.2): `IPcContentStore` `` |
| `null` | Every `Shipped: …` heading, listed one by one |

- [ ] **Step 1: Write the failing tests** in `tests/skill.test.ts`

```ts
const doc = '# T\nintro\n\n## A\na [b](#b-x) [s](#shipped-s) [h](plugin-sample/Hashes)\n\n```md\n## not a heading\n```\n\n### B: x\nb\n\n## Shipped: S\ns\n'
const map = { A: 'a.md', 'B: x': 'b.md', 'Shipped: S': null }

it('splits by heading, children inherit, fences do not count', () => {
  const r = splitReference(doc, map)
  expect([...r.keys()]).toEqual(['a.md', 'b.md'])
  expect(r.get('a.md')).toContain('## not a heading')
  expect(r.get('a.md')).not.toContain('intro')
  expect(splitReference(doc, { A: 'a.md', 'Shipped: S': null }).get('a.md')).toContain('### B: x')
})
it('rewrites links', () => {
  const a = splitReference(doc, map).get('a.md')
  expect(a).toContain('[b](b.md#b-x) s [h](../assets/samples/Hashes)')
})
it('stops at an unknown heading, a stale entry, a dead anchor and any other relative link', () => {
  expect(() => splitReference(doc, { A: 'a.md' })).toThrow('Shipped: S')
  expect(() => splitReference(doc, { ...map, Gone: 'a.md' })).toThrow('Gone')
  expect(() => splitReference(doc + '\n[x](#nowhere)\n', map)).toThrow('#nowhere')
  expect(() => splitReference('## A\n[x](../README.md)\n', { A: 'a.md' })).toThrow('../README.md')
})
it('digest: independent of line ends and order, changes with content', () => {
  const m = (o: Record<string, string>) => manifestOf(new Map(Object.entries(o).map(([k, v]) => [k, Buffer.from(v)])))
  expect(m({ 'a.md': 'x', 'b.md': 'y' }).digest).toBe(m({ 'b.md': 'y', 'a.md': 'x' }).digest)
  expect(m({ 'a.md': 'x' }).digest).not.toBe(m({ 'a.md': 'z' }).digest)
  for (const [name, data] of buildSkill(root)) expect(data.includes('\r\n'), name).toBe(false)
})
it('builds references and samples from the repository', () => {
  const files = buildSkill(root)
  expect(files.get('references/drives.md')!.toString()).toContain('Register-PcDrive')
  expect(files.has('assets/samples/Hashes/plugin.psd1')).toBe(true)
  expect([...files.keys()].some((f) => files.get(f)!.toString().includes('#### Shipped:'))).toBe(false)
  const m = JSON.parse(files.get('skill.json')!.toString()) as SkillManifest
  expect(Object.keys(m.files).sort()).toEqual([...files.keys()].filter((f) => f !== 'skill.json').sort())
})
```

- [ ] **Step 2: Run them.** `pnpm exec vitest run tests/skill.test.ts` → FAIL, `scripts/skill` not found.
- [ ] **Step 3: Implement `scripts/skill.ts`.** Decisions:
  - Only `##`–`####` are headings; an unlisted `##` throws, an unlisted `###`/`####` inherits, but a heading starting with `Shipped:` must be listed. A `SECTIONS` key that matches no heading throws, so a renamed one is noticed.
  - Each file starts with `# <title>` (a title per file next to `SECTIONS`). The document's introduction and contents list are dropped.
  - Anchors use GitHub's rule: lower case, characters other than letters, digits, `_`, `-` and space removed, spaces to `-`. Links inside code fences and code spans are left alone. `http(s)` links stay.
  - Every file is text; line ends become LF. `manifestOf` hashes with SHA-256 (lower-case hex); the digest is the SHA-256 of `<path>\t<hash>\n` per file, sorted by ordinal path.
  - `skills/pwshcommander-plugins` does not exist until task 2: a missing folder gives no hand-written files, no error.
  - Run as a script, it empties `resources/skills/pwshcommander-plugins` and writes the files.
- [ ] **Step 4:** Add to `package.json`: `"skill": "node scripts/skill.ts"`, and append ` && pnpm skill` to `bridge`. Add `resources/skills/` to `.gitignore`.
- [ ] **Step 5: Run** `pnpm exec vitest run tests/skill.test.ts` → PASS, and `pnpm skill` → ten files in `resources/skills/pwshcommander-plugins/references`.
- [ ] **Step 6: Commit** `feat(skill): build the plugin skill's reference from docs/plugins.md (#372)`

### Task 2: Test-Plugin.ps1

**Files:**
- Create: `skills/pwshcommander-plugins/scripts/Test-Plugin.ps1`, `tests/int/skill.int.test.ts`
- Modify: `scripts/headers.ts` (`EXCLUDED` gets `/^skills\//`), `tests/headers.test.ts`

**Interfaces — produces:** `pwsh -NoProfile -File Test-Plugin.ps1 [-Path] <folder> [-Bridge <folder>]`. Exit codes 0, 1, 2. Reads `bridge` and `appVersion` from `..\skill.json`.

- [ ] **Step 1: Write the failing tests** (`describe('Test-Plugin.ps1')`; `run(...args)` uses `spawnSync('pwsh', ['-NoProfile', '-File', script, ...args])` with every `PWSHCMD_*` variable removed)

| Test | Assertion |
|---|---|
| `accepts a good sample` | Hashes with `-Bridge <bridgeDir>`: status 0; `JSON.parse(stdout)` has `Status: 'ok'`, `Problems: []` |
| `reports a broken plugin` | Entry script `throw 'boom'`: status 1, `Problems[0]` contains `boom` |
| `writes only JSON to stdout` | Entry script `Write-Host 'hi'; 'out'; Write-Warning 'w'`: stdout parses as JSON |
| `takes odd paths` | Hashes copied to `it's [x] y\Hashes`: status 0 |
| `reads bridge and version from skill.json` | The script copied to `<tmp>\skill\scripts` with `skill.json` `{ bridge, appVersion: '1.0.0' }`, a plugin with `MinAppVersion = '2.0.0'`: status 1, `Status: 'skipped'` |
| `says when it cannot check` | `-Bridge` without the dll: status 2, stderr contains `Bridge`; a folder without `plugin.psd1`: status 2, stderr contains `plugin.psd1` |

- [ ] **Step 2: Run them.** `pnpm bridge`, then `pnpm exec vitest run --config vitest.int.config.ts tests/int/skill` → FAIL, script missing.
- [ ] **Step 3: Implement.** First lines: `# SPDX-License-Identifier: MIT-0` and `# Copyright (c) zemires GmbH, CH-Baden`. Search order for the dll: `-Bridge` alone if given; else `skill.json`'s `bridge`, `%LOCALAPPDATA%\Programs\pwshCommander\bridge`, `InstallLocation` of `HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\pwshCommander` with its quotes trimmed, plus `\bridge`. PowerShell below 7.4.6: exit 2. Send the warning stream away (`3>$null`), errors to stderr with `[Console]::Error.WriteLine`.
- [ ] **Step 4: Run** the same command → PASS; `pnpm test` → the headers test passes with `skills/` excluded (assert it as for `docs/`); `pnpm lint:ps` → no findings.
- [ ] **Step 5: Commit** `feat(skill): check a plugin outside the app (#372)`

### Task 3: SKILL.md, licences, documentation

**Files:**
- Create: `skills/pwshcommander-plugins/SKILL.md`, `skills/pwshcommander-plugins/LICENSE`, `docs/plugin-sample/LICENSE`
- Modify: `tests/skill.test.ts`, `README.md`, `COMMERCIAL.md`, `docs/plugins.md`, `docs/architecture/plugins.md`, `docs/architecture/build-and-release.md`, `CLAUDE.md`

- [ ] **Step 1: Write the failing tests**

```ts
const skill = () => buildSkill(root).get('SKILL.md')!.toString()
it('has valid frontmatter', () => {
  const [, fm] = /^---\n([\s\S]*?)\n---\n/.exec(skill())!
  const f = Object.fromEntries(fm.split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]))
  expect(Object.keys(f).sort()).toEqual(['compatibility', 'description', 'license', 'name'])
  expect(f.name).toBe(SKILL_NAME)
  expect(f.license).toBe('MIT-0')
  expect(f.description.length).toBeLessThanOrEqual(1024)
  expect(f.compatibility.length).toBeLessThanOrEqual(500)
})
it('stays short', () => expect(skill().split('\n').length).toBeLessThan(500))
it('links only to files of the skill, and to every reference', () => {
  const links = [...skill().matchAll(/\]\(([^)#]+)[^)]*\)/g)].map((m) => m[1]).filter((l) => !l.startsWith('http'))
  const files = [...buildSkill(root).keys()]
  for (const l of links) expect(files.some((f) => f === l || f.startsWith(`${l.replace(/\/$/, '')}/`)), l).toBe(true)
  for (const f of files.filter((x) => x.startsWith('references/'))) expect(links, f).toContain(f)
})
it('names only commands the references document', () => {
  const refs = [...buildSkill(root)].filter(([f]) => f.startsWith('references/')).map(([, d]) => d.toString()).join('\n')
  for (const [c] of skill().matchAll(/\b[A-Z][a-z]+-Pc[A-Za-z]+\b/g)) expect(refs, c).toContain(c)
})
it('is MIT-0, as are the samples', () => {
  for (const f of ['skills/pwshcommander-plugins/LICENSE', 'docs/plugin-sample/LICENSE'])
    expect(readFileSync(join(root, f), 'utf8')).toMatch(/^MIT No Attribution\s+Copyright 2026 zemires GmbH/)
})
```

- [ ] **Step 2: Run them** → FAIL, `SKILL.md` missing.
- [ ] **Step 3: Write `SKILL.md`** with the four parts of the spec's "SKILL.md" section, in that order: Workflow (its eight steps, with the exact `Test-Plugin.ps1` command line and exit codes), Choosing (table: wish, cmdlet, reference, sample), Rules (all seven), Safety (all four). One-line frontmatter values. Both `LICENSE` files hold the standard MIT-0 text.
- [ ] **Step 4: Documentation.** README's License section and `COMMERCIAL.md` name the exception; `docs/plugins.md` "Sharing a plugin" says plugins made from the samples may be used and shared, commercially too; `docs/architecture/plugins.md` and `build-and-release.md` describe the source, `pnpm skill` and the output; CLAUDE.md's Commands and "Keep in step" say that a new `##` or `Shipped:` heading in `docs/plugins.md` needs its place in `SECTIONS`.
- [ ] **Step 5: Run** `pnpm test`, `pnpm typecheck`, `pnpm lint` → PASS (the installer licence test reads `COMMERCIAL.md`).
- [ ] **Step 6: Commit** `feat(skill): instructions, licence and documentation (#372)`

### Task 4: Trial by hand

**Files:** Modify `skills/pwshcommander-plugins/SKILL.md` as the trial shows.

- [ ] **Step 1:** `pnpm skill`, then copy the built folder by hand to `~\.claude\skills` and `~\.agents\skills`. This writes to the real home folder, so ask the user first.
- [ ] **Step 2:** In Claude Code and in Codex, in an empty folder, with and without the skill, ask for: "a command that copies the selected files' MD5 as Markdown", "a column with an image's dimensions", "a drive that shows my npm global packages", "a dialog that adds a prefix to file names".
- [ ] **Step 3:** Record per run: did the skill load, `Test-Plugin.ps1`'s first and last result, does it work in the app, did the agent ask before installing. Put the table in the pull request.
- [ ] **Step 4:** Correct `SKILL.md` where the agent went wrong and repeat that run. Expected: with the skill, all eight end with exit code 0 and ask before installing.
- [ ] **Step 5:** Remove the hand-made copies. Commit `docs(skill): improve the instructions after the trial (#372)`. **Pull request 1.** If the skill does not clearly help, stop and tell the user.

### Task 5: Install and uninstall

**Files:**
- Create: `bridge/PwshCommander.Bridge/AgentSkill.cs`, `bridge/PwshCommander.Bridge/AgentSkillCmdlets.cs`
- Modify: `bridge/PwshCommander.Bridge/Engine.cs`, `tests/int/globalSetup.ts`, `tests/int/skill.int.test.ts`, `docs/plugins.md`

**Interfaces — produces:**

```csharp
public enum SkillState { NotInstalled, Current, Outdated, Edited, Foreign }
/// Action: None, Installed, Updated, Replaced, Removed, Refused
public sealed record PcSkillInfo(string[] Agents, string Path, string State, string? AppVersion, string Action);

internal static class AgentSkill
{
    internal const string FolderName = "pwshcommander-plugins";
    internal sealed record Target(string[] Agents, string SkillsFolder);       // the skill is <SkillsFolder>\<FolderName>
    internal static string Source { get; }                                     // <bridge>\..\skills\<FolderName>
    internal static Target[] KnownTargets();                                   // Claude; Codex, Copilot, Gemini
    internal static bool Found(Target t);
    internal static (SkillState State, string? AppVersion) Inspect(Target t);
    internal static PcSkillInfo Install(Target t, bool force);                 // throws IOException with the path
    internal static PcSkillInfo Uninstall(Target t, bool force);
}
// Engine.cs: the runspace Connect ran in
internal static bool InMainRunspace { get; }
```

Installed `skill.json`: the shipped one plus `"appVersion"`, `"bridge"` and, from task 7, `"toldFor"`.

- [ ] **Step 1: Isolate the tests.** `globalSetup.ts` creates a temporary folder and sets `process.env.PWSHCMD_TEST_HOME`; its teardown removes it. `AgentSkill` uses that folder instead of the user profile when the variable is set.
- [ ] **Step 2: Write the failing tests.** One session (`usePluginSession`), `PWSHCMD_TEST_HOME` set to a new folder per test with `evaluate`, and `PATH` without agents.

| Test | Assertion |
|---|---|
| `finds the agents` | Empty home: `Get-PcSkill` gives two rows, `NotInstalled`; `Install-PcSkill` writes nothing and its error names `-Agent` and `-Path`. With `.codex` only `.agents\skills` is written; a `claude.cmd` on PATH adds `.claude\skills` |
| `installs every file` | `Install-PcSkill -Agent Claude`: Action `Installed`; the files equal `resources/skills` byte for byte; `skill.json` has `bridge` = the bridge folder |
| `one row for a shared folder` | `-Agent Codex, Gemini`: one row, `Agents` = Codex, Copilot, Gemini |
| `leaves a current copy alone` | Second run: Action `None`, `SKILL.md`'s write time unchanged |
| `updates an unedited old copy` | Rewrite `SKILL.md` and its hash and digest in `skill.json`: state `Outdated`; install gives `Updated` |
| `keeps an edited copy` | For a changed, an added and a missing file: state `Edited`; install gives `Refused` and an error naming `-Force`, files unchanged; `-Force` gives `Replaced` |
| `never touches a foreign folder or a link` | A folder without `skill.json`, one with a broken `skill.json`, and a junction: `Foreign`; install and uninstall with `-Force` are `Refused`, contents unchanged, also behind the junction |
| `installs into -Path` | A folder that does not exist, named `it's [x]`: created and installed; a path ending in `pwshcommander-plugins` is an error |
| `keeps the old copy when a file is open` | Hold `SKILL.md` open without sharing: the command fails with the path, the old copy is complete, no `.pwshcommander-plugins.*` stays |
| `recovers from an interrupted install` | Rename the copy to `.pwshcommander-plugins.old`, add a half-written `.pwshcommander-plugins.new`: `Install-PcSkill` ends with a `Current` copy and neither folder |
| `uninstalls` | `Current` and `Outdated`: `Removed`, the skills folder itself stays; `Edited` needs `-Force`; not installed: `None`; without parameters both known folders |
| `-WhatIf writes nothing` | No folder appears |
| `works only in the terminal session` | A plugin whose top level runs `Install-PcSkill -Agent Claude`: `Test-PcPlugin` lists a problem and nothing is written; `Get-PcSkill` in the pool works (as a dialog preview) |

- [ ] **Step 3: Run them** → FAIL, `Get-PcSkill` not recognized.
- [ ] **Step 4: Implement `AgentSkill.cs`.** Decisions:
  - `Foreign` when the folder is a link (`CloudFiles.IsLink`), or `skill.json` is missing, unreadable, or has no `digest` and `files`. `Edited` when the set of files other than `skill.json` or any hash differs from `files`. Otherwise `Current` or `Outdated` by digest.
  - Everything that writes holds the mutex `Local\pwshCommander-skill-<first 16 hex of SHA-256 of the lower-case path>` (wait 10 s, then fail; an abandoned one counts as taken).
  - The temporary names are fixed, since the mutex is held: `.pwshcommander-plugins.new` and `.old`. Before any work: when the target is missing and `.old` exists, rename it back; then delete leftovers.
  - Order: write `.new` → (`-Force` on `Edited`: Recycle Bin; else rename to `.old`) → rename `.new` into place → delete `.old`. On failure: rename `.old` back, delete `.new`.
  - Recycle Bin as in `FolderSync.cs`, after `MediaReplace.NoRecycleBin(path)` says there is one; otherwise refuse.
  - `appVersion` is `PWSHCMD_VERSION`, or null when empty. A `Current` copy with another `appVersion` or `bridge` gets only a new `skill.json`.
- [ ] **Step 5: Implement the cmdlets** with the parameters of the spec (`SupportsShouldProcess` on install and uninstall; `-Agent` a `ValidateSet`). A refusal is a non-terminating error plus the row. Install and uninstall throw outside `Engine.InMainRunspace` with `Install-PcSkill works only in the app's terminal.` (its own name for uninstall). After a successful install, one line: `Start a new agent session if the skill does not show up.`
- [ ] **Step 6: Document** the three commands in `docs/plugins.md` "Cmdlets" with their API version, and add it to "Added so far". Use the next free 1.x (1.21 at the time of writing; check `main`).
- [ ] **Step 7: Run** `pnpm bridge` and `pnpm exec vitest run --config vitest.int.config.ts tests/int/skill tests/int/session` → PASS.
- [ ] **Step 8: Commit** `feat(skill): Install-PcSkill, Uninstall-PcSkill, Get-PcSkill (#372)`

### Task 6: Dialog, palette, Settings, package

**Files:**
- Modify: `bridge/PwshCommander.Bridge/init.ps1`, `resources/keys.ps1`, `src/renderer/src/SettingsPlugins.tsx`, `src/renderer/src/Settings.tsx`, `src-tauri/tauri.conf.json`, `scripts/check-package.ps1`, `tests/int/skill.int.test.ts`, `docs/plugins.md`, `docs/architecture/plugins.md`, `docs/architecture/build-and-release.md`, `README.md`

**Interfaces — consumes:** task 5's cmdlets. **Produces:** `Show-PcSkillDialog`, command `install-skill`, `PluginSettings` prop `onInstallSkill: () => void`.

- [ ] **Step 1: Write the failing tests** (dialog requests as `samples.int.test.ts` does for the Renamer)

| Test | Assertion |
|---|---|
| `the dialog offers the two folders` | Home with `.claude`: fields `Claude` (default true), `Agents` (default false), `Force` (default false); title `Install plugin skill for AI agents`, OK label `Install` |
| `its preview shows the folders` | Two rows with `Agents`, `Folder`, `State`; `not installed`, `up to date`, `outdated`, `edited`, `not ours`; `edited` and `not ours` have `PcState` `warning` |
| `OK types the command` | Claude and Agents ticked: `Install-PcSkill -Agent Claude, Codex`; with Force ` -Force` at the end; none ticked: the message `Tick at least one.` |
| `the palette has it` | `install-skill` is in the default commands with the title `Install plugin skill for AI agents…` |

- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement** `Show-PcSkillDialog` next to `Show-PcColorDialog`, with labels `&Claude Code`, `Code&x, Copilot, Gemini CLI`, `&Replace edited copies (the old one goes to the Recycle Bin)`; in `resources/keys.ps1` after `color-items`: `Add-PcCommand install-skill -Title 'Install plugin skill for AI agents…' -Silent { Show-PcSkillDialog }`. The preview shortens the home folder to `~`.
- [ ] **Step 4: Settings.** A second button `Install skill for AI &agents…` in `PluginSettings`, wired as `SettingsColors.tsx` does for `color-items` (`leave(() => store.dispatch('install-skill'))`), so unsaved settings are asked about.
- [ ] **Step 5: Package.** `"../resources/skills/": "skills/"` in `bundle.resources`; `check-package.ps1` fails unless `skills\pwshcommander-plugins\SKILL.md` and `skill.json` are next to the exe.
- [ ] **Step 6: Document** `Show-PcSkillDialog` in the cmdlet table, a section "Writing plugins with an AI agent" in `docs/plugins.md` (add it to `SECTIONS`: `getting-started.md`), what the states mean, and that uninstalling the app leaves the copies.
- [ ] **Step 7: Run** `pnpm typecheck`, `pnpm lint`, `pnpm lint:ps`, `pnpm test`, `pnpm test:int`, then `pnpm build` and `./scripts/check-package.ps1` → PASS. In the running app: open the dialog from the palette and from Settings, install, look at both.
- [ ] **Step 8: Commit** `feat(skill): install dialog, palette and Settings (#372)`. **Pull request 2.**

### Task 7: Refresh after an app update

**Files:**
- Modify: `bridge/PwshCommander.Bridge/AgentSkill.cs`, `bridge/PwshCommander.Bridge/Engine.cs`, `src/shared/protocol.ts`, `src/renderer/src/store/sessions.ts`, `src-tauri/src/applog.rs`, `tests/int/skill.int.test.ts`, `docs/architecture/plugins.md`, `docs/architecture/logging.md`
- Create: `src/renderer/src/store/skill.test.ts`

**Interfaces — produces:** `internal static string[] AgentSkill.Refresh(string appVersion)` (the skills folders of edited, outdated copies to tell about); bridge event `{ t: 'skill'; outdated: string[] }`.

- [ ] **Step 1: Write the failing integration tests.** Each prepares a home, then starts its own `PwshSession` with `appVersion: '1.2.0'` and waits for the state.

| Test | Assertion |
|---|---|
| `replaces an unedited old copy` | Becomes `Current` with `appVersion` `1.2.0`; no `skill` event |
| `only rewrites skill.json for a new app version` | Same digest, `appVersion` `1.1.0`: becomes `1.2.0`, `SKILL.md`'s write time unchanged; also in an edited copy |
| `keeps an edited old copy and tells once` | Files unchanged, event `outdated` = its skills folder; a second session sends none; with `appVersion: '1.3.0'` it is told again |
| `creates nothing` | Empty home, and a foreign folder: unchanged after `prompt` |
| `puts an interrupted copy back` | Only `.pwshcommander-plugins.old` exists: it is renamed back, then refreshed |
| `does nothing in a development build` | `appVersion` `0.0.0-dev` and none: an old copy stays |

- [ ] **Step 2: Write the failing page test** `skill.test.ts` (set up as `intro.test.ts`): the event calls `flash` once with `Your edited plugin skill for AI agents is outdated. Command palette: Install plugin skill for AI agents…`; an empty list does not.
- [ ] **Step 3: Run both** → FAIL.
- [ ] **Step 4: Implement.** `Connect` queues it with `ThreadPool.QueueUserWorkItem` after `WarmUp`, and only when `PWSHCMD_VERSION` is set and does not start with `0.0.0-`. `Refresh` compares `digest`, `bridge` and `appVersion` first and hashes files only when the digest differs. It keeps the version last told about in `toldFor`. A failure goes to `SendLog("skill", …, "warn")`; add `"skill"` to `AREAS`.
- [ ] **Step 5: Document** the refresh in `docs/architecture/plugins.md` and the area in `docs/architecture/logging.md`.
- [ ] **Step 6: Run** `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:int`, `cargo test --manifest-path src-tauri/Cargo.toml`, `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` → PASS.
- [ ] **Step 7: Commit** `feat(skill): refresh installed copies after an app update (#372)`. **Pull request 3**, which closes #372.
