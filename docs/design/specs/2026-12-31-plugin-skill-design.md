# Agent skill for writing plugins

Status: 2026-12-31, approved, issue #372. Decided by the owner: shipped in the app and installed by a command
(repository publishing later), unedited copies refresh after an app update, skill and samples are MIT-0. Everything else
here was proposed and approved with the spec.

pwshCommander ships an [Agent Skill](https://agentskills.io/specification): a folder of instructions, reference and
samples that teaches the user's own coding agent (Claude Code, OpenAI Codex, GitHub Copilot, Gemini CLI) to write
pwshCommander plugins. One command copies it to where those agents look.

## Goals

- "Write me a pwshCommander plugin that …" gives a plugin that `Test-PcPlugin` accepts without problems, installed only
  after the user agreed.
- The skill describes the API of the app that is installed, not of `main`.
- One source: the reference and the samples come from `docs/plugins.md` and `docs/plugin-sample`.

**Not in it:** publishing from the repository, starting an agent from the app (#244), an MCP server, a plugin gallery, and
teaching the built-in agent pane to write plugins.

**It would be a failure if** the app overwrote something the user wrote, touched agent folders nobody asked it to touch,
or made starting a terminal noticeably slower.

## Approaches

| | Trade-off | |
|---|---|---|
| **A. Shipped in the app, installed by a command** | Matches the installed API, offline, no other tools. We own a small installer and the refresh | **Chosen** |
| **B. Published in the repository** (`npx skills`, `gh skill`, a Claude Code marketplace) | Hardly any code, but follows `main` and needs other tools | Later, from the same source |
| **C. MCP server** | Could reload plugins and read the live session, but far more work and set up per agent | No; see #244 |

## What the user sees

Command palette → **Install plugin skill for AI agents…**, or Settings → Plugins → **Install skill for AI agents…**:

```
┌ Install plugin skill for AI agents ───────────────────────────┐
│ [x] Claude Code                                               │
│ [x] Codex, Copilot, Gemini CLI                                │
│ [ ] Replace edited copies (the old one goes to the Recycle Bin)│
│                                                               │
│ Agents                      Folder             State          │
│ Claude Code                 ~\.claude\skills   not installed  │
│ Codex, Copilot, Gemini CLI  ~\.agents\skills   up to date     │
│                                          [ Install ] [Cancel] │
└───────────────────────────────────────────────────────────────┘
```

The boxes of the agents found are ticked. OK types `Install-PcSkill -Agent Claude, Codex` in the terminal, like every
other action. The command prints what it wrote and one hint: start a new agent session if the skill does not show up.

## The skill

```
pwshcommander-plugins\
├── SKILL.md            hand-written
├── LICENSE             MIT-0, hand-written
├── skill.json          generated: digest and file hashes
├── scripts\
│   └── Test-Plugin.ps1 hand-written: runs Test-PcPlugin outside the app
├── references\*.md     generated from docs\plugins.md
└── assets\samples\     generated: copies of docs\plugin-sample\*
```

### SKILL.md

Frontmatter: `name: pwshcommander-plugins`, `license: MIT-0`, `compatibility: Windows, PowerShell 7.4.6+, pwshCommander`,
and a `description` that says when to use it (create, change, fix or check a pwshCommander plugin, `plugin.psd1`,
`Register-PcDrive`, `keys.ps1` commands). Only fields of the open specification, so every agent accepts it. Under 500
lines, with:

1. **Workflow.** Clarify the task → choose the extension point → read its reference and the closest sample → write the
   plugin in a work folder, not in the plugins folder → run `scripts/Test-Plugin.ps1` → fix until there are no problems →
   show the user what it does and ask → copy it to `%APPDATA%\pwshCommander\plugins\<Name>` → tell the user to run
   **Reload plugins** and what to press.
2. **Choosing**: a table from what the user wants ("a column", "browse X like a folder", "a form", "a key") to the
   cmdlet, its reference and a sample.
3. **Rules** an agent gets wrong without help: `$PcPlugin.Dir`, not `$PSScriptRoot`; only definitions and registrations at
   the top level, since it runs in every listing runspace and the administrator helper; `$script:` names prefixed with the
   plugin's name; quote values in generated commands with `[PwshCommander.Bridge.Engine]::Quote`; nothing named `__pc*`;
   `ApiVersion` of the newest feature used; `MinAppVersion` only when known.
4. **Safety**: a plugin runs with the user's rights. Read code before testing it, because the top level really runs. Never
   replace an existing plugin folder without asking. `Invoke-PcAdmin` only when the task needs it. No secrets in files.

### References

`scripts/skill.ts` splits `docs/plugins.md` by its headings, using a table in the script:

| File | Sections |
|---|---|
| `getting-started.md` | Quick start, the plugin folder, how a plugin is loaded, checking, troubleshooting, security, sharing, ApiVersion 1, what is private |
| `keys-and-commands.md` | Keys, commands, menu and toolbar; selection variables; hotlist entries |
| `cmdlets.md` | The cmdlet table |
| `files-and-system.md` | Disk usage, processes, services, multi-rename, folders, Git, cloud files |
| `media.md` | Images, image metadata, video and audio |
| `drives.md` | `Register-PcDrive`, the Bookmarks walkthrough |
| `dialogs-and-lists.md` | Dialogs, list actions, terminal tabs, viewer, and the Renamer, Duplicates and LogTail walkthroughs |
| `columns-and-colours.md` | Columns, decorations, file colours, the GitStatus walkthrough |
| `describers-and-agent.md` | Describers, `agent.md` |
| `content-stores.md` | `IPcContentStore` |

The Hashes walkthrough goes to `getting-started.md`. The "Shipped: …" sections (about 44 KB) describe finished plugins,
not the API, and are left out.

- Every `##`, `###` and `####` heading must be assigned to a file, directly or through its parent, or be listed as left
  out. An unknown heading stops the script with its name, so a new section cannot be forgotten. Headings inside code
  fences do not count.
- `#anchor` links become `file.md#anchor`, links to samples point to `../assets/samples/…`, and a link into a left-out
  section becomes plain text. Any other relative link is an error.

### Build

- Source: `skills/pwshcommander-plugins/` (the hand-written files). Output: `resources/skills/pwshcommander-plugins/`,
  git-ignored like `resources/bridge`, and bundled as `"../resources/skills/": "skills/"`.
- `pnpm skill` (`node scripts/skill.ts`) builds it, and `pnpm bridge` runs that too, so `dev`, `build`, `test:int` and
  CI get it without further changes. The output folder is emptied first.
- `skill.json` in the output: `{ "digest": …, "files": { "<relative path>": "<sha256>" } }`. The digest is the SHA-256 of
  the sorted file list, and does not change when only the app version does.

## Installing

### Commands

Compiled cmdlets in the bridge (`AgentSkill.cs`):

| Command | |
|---|---|
| `Install-PcSkill [-Agent <Claude\|Codex\|Copilot\|Gemini>[]] [-Path <folder>] [-Force] [-WhatIf]` | Installs or updates. Without `-Agent` and `-Path`: the agents found. `-Path` is a skills folder of any other agent or of a project |
| `Uninstall-PcSkill [same parameters]` | Removes our copies. Without `-Agent` and `-Path`: from both folders below |
| `Get-PcSkill` | One row per folder: agents, path, state, app version. The dialog's preview uses it |
| `Show-PcSkillDialog` | The dialog, a `Show-PcDialog` form in `init.ps1` next to `Show-PcColorDialog` |

`Get-PcSkill` works everywhere, because the dialog's preview runs in the listing pool. `Install-PcSkill` and
`Uninstall-PcSkill` refuse outside the app's terminal session (listing pool, `Test-PcPlugin`, administrator helper, a plain
pwsh): the pool gets every bridge cmdlet, and a plugin's top level must not write to the user's home folder.

They return objects (`Agents`, `Path`, `State`, `Action`). `resources/keys.ps1` gets
`Add-PcCommand install-skill -Title 'Install plugin skill for AI agents…' -Silent { Show-PcSkillDialog }`, and the
Settings button dispatches `install-skill`. They are plugin API additions: the next free 1.x, documented in
`docs/plugins.md`.

### Folders and agents

| Folder | Agents | Taken as found when |
|---|---|---|
| `~\.claude\skills` | Claude Code | `~\.claude` exists or `claude` is on PATH |
| `~\.agents\skills` | Codex, Copilot, Gemini CLI | `~\.codex`, `~\.copilot`, `~\.gemini` or `~\.agents` exists, or `codex`, `copilot` or `gemini` is on PATH |

Checked 2026-12-31 in the vendors' documentation: [Claude Code](https://code.claude.com/docs/en/skills),
[Codex](https://learn.chatgpt.com/docs/build-skills),
[Copilot](https://docs.github.com/en/copilot/concepts/agents/about-agent-skills),
[Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md). Cursor's own documentation could
not be read, so the app does not name Cursor; its users can pass `-Path`.

Three agents share a folder, so `-Agent Codex` also makes the skill visible to Copilot and Gemini CLI. The dialog
therefore offers folders, not single agents. With no agent found, the command writes nothing and names `-Agent` and
`-Path`.

### States

An installed copy keeps `skill.json`, with `appVersion` and `bridge` (the app's bridge folder, for `Test-Plugin.ps1`)
added.

| State | Meaning | Install | Uninstall |
|---|---|---|---|
| `NotInstalled` | No such folder | Writes it | Nothing |
| `Current` | Our copy, unedited, same digest | Nothing, except refreshing `appVersion` and `bridge` | Removes it |
| `Outdated` | Our copy, unedited, other digest | Replaces it | Removes it |
| `Edited` | Our copy with a changed, missing or added file | Refuses; `-Force` replaces it | Refuses; `-Force` removes it |
| `Foreign` | A folder of that name without a readable `skill.json` of ours, or a link (junction, symlink) | Refuses, also with `-Force`; the message names the folder to move away | Refuses, also with `-Force` |

- `-Force` is only for edited copies of ours, which is also what the dialog's box says. It moves the old folder to the Recycle Bin. When that fails, nothing is changed.
- Writing: the new copy goes to a temporary sibling folder (`.pwshcommander-plugins.<random>`), the old one is renamed
  aside, the new one renamed into place, then the old one is deleted. If a rename is refused because a file is open, the
  old copy is put back and the command fails with the path.
- Two terminals at once: a named mutex per target folder.

## Refresh after an app update

- When a session has connected, the bridge checks the two folders above on a background thread. It uses files only and
  never touches a runspace, so the threading rule holds and the prompt does not wait.
- It reads the shipped and the installed `skill.json`. Same digest, `bridge` and `appVersion`: done, without hashing any
  file. Only `bridge` or `appVersion` differ (most app updates): it rewrites `skill.json` alone, in edited copies too, so
  `Test-Plugin.ps1` checks `MinAppVersion` against the installed app.
- `Outdated`: replaced as above, silently. `Edited`: left alone. Not installed or `Foreign`: nothing. **A refresh never
  creates a copy where there was none.** Copies installed with `-Path` are not refreshed; running the command again is.
- For an edited, outdated copy, the page flashes once per app version: "Your edited plugin skill for AI agents is
  outdated: Install plugin skill…". This is a new bridge event `{t:'skill', outdated: string[]}`; the version last told
  about is kept in the copy's `skill.json`, which does not count as an edit.
- Development builds (`0.0.0-…`) and sessions without `PWSHCMD_VERSION` (the integration tests) never refresh.
- A failure is silent for the user and retried at the next start. The log gets a fixed event name and the error type only.
- Uninstalling the app leaves the copies; `Uninstall-PcSkill` removes them. The documentation says so.

## Checking plugins outside the app

An agent usually runs outside the app's terminal, where `Test-PcPlugin` does not exist. The skill's script fills that gap:

```powershell
pwsh -NoProfile -File <skill>/scripts/Test-Plugin.ps1 <plugin folder>
```

- It looks for `PwshCommander.Bridge.dll` in the `bridge` folder from `skill.json`, then in
  `%LOCALAPPDATA%\Programs\pwshCommander\bridge`, then in the `InstallLocation` of the app's uninstall entry (its value is
  in quotes). `-Bridge <folder>` overrides all three.
- It sets `PWSHCMD_VERSION` from `skill.json` when it is empty, so `MinAppVersion` is checked, runs `Test-PcPlugin` and
  prints the result as JSON.
- Exit code 0: no problems. 1: problems. 2: could not check (app not found, PowerShell too old, no `plugin.psd1`), with
  one line saying what to do.
- Each check is its own pwsh process: a loaded dll stays locked until the process ends, and a lasting one would block the
  app's updates.

Tried 2026-12-31 with app 0.20.0 and PowerShell 7.7.1: from a plain `pwsh -NoProfile`, all seven samples pass, in 4.7 s
together with loading the bridge.

## Licence

- MIT-0, copyright zemires GmbH: the skill folder, and `docs/plugin-sample` (a `LICENSE` file there too). The references
  are MIT-0 as part of the skill; `docs/plugins.md` itself and the app stay under the repository's licence.
- README's License section and `COMMERCIAL.md` name the exception. `docs/plugins.md` says that plugins made from the
  samples may be used and shared, commercially too.
- MIT-0 (MIT No Attribution, SPDX `MIT-0`) instead of MIT: no notice has to stay in plugins that start from a sample, so
  neither the user nor the agent has to think about it.
- `scripts/headers.ts` skips `skills/`; `Test-Plugin.ps1` carries an MIT-0 SPDX line instead.
- Git history shows one author for `docs/plugins.md` and `docs/plugin-sample`, so no other contributor has to agree.

## Tests

| Where | What |
|---|---|
| Unit (`tests/skill.test.ts`) | Frontmatter within the specification's limits and `name` equal to the folder; `SKILL.md` under 500 lines; every heading assigned; no dead link; every cmdlet named in `SKILL.md` is in the references; the digest is stable |
| Integration (`tests/int/skill.int.test.ts`) | In a temporary home (`PWSHCMD_TEST_HOME`, so tests never touch the real one): each state with install, uninstall and `-Force`; `-Path`; no agent found; a link is not followed; a refused rename keeps the old copy; refresh replaces an unedited copy, keeps an edited one, tells once and creates nothing; the same digest with a new app version only rewrites `skill.json`; installing from a plugin's top level is refused |
| Integration | `Test-Plugin.ps1` in a separate pwsh: a good sample gives 0, a broken plugin 1, a missing bridge 2 |
| Package check (`check-package.ps1`) | `skills\pwshcommander-plugins\SKILL.md` and `skill.json` are next to the exe |
| By hand | In Claude Code and Codex, with and without the skill: a hash command, a column, a drive, a dialog. Done when each passes `Test-PcPlugin` and works in the app |

## Documentation

`docs/plugins.md` (a section "Writing plugins with an AI agent" and the cmdlets), `README.md`,
`docs/architecture/plugins.md` (skill, states, refresh), `docs/architecture/build-and-release.md` (`pnpm skill`),
`docs/architecture/logging.md` (the event), and CLAUDE.md's "Keep in step": a new section in `docs/plugins.md` needs its
place in `scripts/skill.ts`.

## Steps

Each is a pull request that works on its own:

1. **Content**: `SKILL.md`, `Test-Plugin.ps1`, `scripts/skill.ts`, licences, unit tests, and the trial by hand with the
   folder copied manually. This comes first because it shows whether the skill helps at all.
2. **Install**: the cmdlets, the dialog, palette and Settings entries, bundling.
3. **Refresh**: the check after connecting, the event and the message.

## Left to the builder

The wording of `SKILL.md` (improved from the trial), the class layout in `AgentSkill.cs`, and how the dialog's preview
formats paths.
