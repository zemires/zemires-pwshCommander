# Containers plugin: Docker / Podman drive `Container:` (#28) Implementation Plan

> **For agentic workers:** Steps use checkbox (`- [ ]`) syntax for tracking. Work task by task; each task ends green (`pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm test:int` where the bridge or a plugin changed).

**Goal:** A shipped, script-only plugin `Containers` that finds the `docker` or `podman` CLI and shows its engine as the drive `Container:` with the folders `Containers`, `Images`, `Volumes` and `Networks`. In those folders you can start, stop, restart, remove and rename containers. Logs and a shell open in a new terminal tab, F3 shows `inspect` JSON, and images can be pulled and the engine pruned. Every action is a typed, echoed `docker …` / `podman …` command.

**Architecture:** One plugin folder `resources/plugins/Containers` (tracked source, like ShellExtensions; on by default), built only on the public API: `Register-PcDrive`, scoped keys and menu entries (`-Path 'Container:\…'`), `New-PcSession`, `Show-PcDialog`, `Register-PcColumn`, `Add-PcHotlistItem`. The issue's one gap is F3. Today the viewer's `read` op cannot read a `PcScript` item, so the plan adds one small public API: an optional `-Read { param($Path) }` on `Register-PcDrive` (ApiVersion **1.3**), which any plugin drive can use (Processes and Services will want it too). Browsing container files through `docker cp` is left for later (see "Out of scope").

**Tech Stack:** PowerShell 7 (plugin), C# (bridge: `ScriptDrives.cs`, `Lister.cs`), TypeScript (viewer language hint), vitest integration tests with a fake CLI.

**Spec:** `docs/design/specs/2026-12-13-plugin-tools-design.md` (Tools table: "Docker/Podman (`Container:`)", P1; "Script provider"; "Lists, terminals, columns"). Depends on #19 (drives), #20 (scoped keys) and #22 (`New-PcSession`, columns), all merged.

## Global Constraints

- Every UI action runs as a typed command in the session, with `$selPaths`. Nothing that changes state runs hidden. The one exception is listing and `inspect` for F3, which are reads in the Lister pool.
- Plugin code must not rely on user session state. It loads in the main session, every pool runspace and the admin helper. Each runspace detects the CLI on its own, so detection must be cheap (`Get-Command`, no process start).
- A listing must never hang a panel. Every CLI call has a timeout, and a stopped engine is an error message, not an empty folder.
- No `*-Pc*` function names in the plugin. The integration test keeps docs/plugins.md's API reference equal to the session's `*-Pc*` commands, so plugin helpers use the noun prefix `Container` (`Get-ContainerCli`, `Invoke-ContainerCli`…).
- Quote names in command text with `[PwshCommander.Bridge.Engine]::Quote()`.
- Docs stay in step: docs/plugins.md (API reference for `-Read`, "Shipped: Containers", the ApiVersion 1.3 note), `resources/plugins/README.md`, CLAUDE.md's Plugins section.

## Decisions

### Engine detection

- `$env:PWSHCMD_CONTAINER_CLI` (`docker` | `podman` | a full path) wins. Otherwise `docker` is used when it is on PATH (`Get-Command -CommandType Application`), else `podman`. When neither is found the plugin registers nothing: no drive, keys or menu entries. Reloading the plugins after installing one brings them up.
- `$script:ContainerCli` holds `{ Name = 'docker'|'podman'; Path }`. The flavour decides the output parsing (below). `podman` aliased as `docker` (podman-docker) counts as docker, except where the output gives it away (`docker version --format '{{.Client.Os}}'` is not needed; see the normalizer).

### CLI calls: `Invoke-ContainerCli`

- `System.Diagnostics.Process` with an argument list (`ArgumentList`, no string joining), UTF-8 stdout/stderr, read asynchronously. It times out after 15 s for listings and 30 s for inspect, then kills the process tree and throws `docker ps timed out after 15 s`.
- A non-zero exit throws the stderr's first line. A daemon that cannot be reached is detected from stderr (`Cannot connect to the Docker daemon`, `error during connect`, podman's `unable to connect to Podman socket`) and reported as `Docker is not running: start Docker Desktop, then Ctrl+R.` or `Podman machine is not running: run podman machine start, then Ctrl+R.`.
- The typed actions never go through this helper: they type the plain CLI line so it shows in the terminal (`docker start web`).

### The tree and item names

```
Container:\
  Containers\<name>                   leaf    (State, Status, Image, Ports, Id, CreatedAt → LastWriteTime)
  Images\<repo path…>\<tag>           leaf    (Id, Repository, Tag, Size → Length, CreatedAt → LastWriteTime)
  Images\<none>\<short id>            leaf    (dangling images)
  Volumes\<name>                      leaf    (Driver, Mountpoint, Scope)
  Networks\<name>                     leaf    (Id, Driver, Scope)
```

- Container, volume and network names are `[a-zA-Z0-9][a-zA-Z0-9_.-]*`, so they are safe as path segments.
- Image references contain `/` and `:`, which a PowerShell path cannot carry in one name. So each `/` of the repository becomes a folder and the tag is the leaf: `ghcr.io/org/app:1.2` is `Container:\Images\ghcr.io\org\app\1.2`, and `nginx:latest` is `Images\nginx\latest`. A `:port` in a registry host (`localhost:5000/app`) is the one `:` left in a folder name. Task 2 checks whether `Test-Path`/`Get-Item` take that through `PcScript`. If they do not, the host folder is written `localhost_5000` and the item keeps the real `Repository` for commands.
- Every item has `PSTypeName = 'Containers.Container' | 'Containers.Image' | 'Containers.Volume' | 'Containers.Network' | 'Containers.Folder'`, plus a `Ref` property that commands use: the container name, `repo:tag` (or the image ID for `<none>`), or the volume or network name. Menu scriptblocks read `Ref` through `Get-ContainerRef $selPaths`, which maps paths back to refs without calling the CLI. The path alone is enough: the leaf for containers, volumes and networks; for images, the segments joined with `/` and the last one with `:`.

### Listing

| Folder | docker | podman |
| --- | --- | --- |
| Containers | `ps -a --no-trunc --format '{{json .}}'` (JSON lines) | `ps -a --format json` (one array) |
| Images | `images --format '{{json .}}'` | `images --format json` |
| Volumes | `volume ls --format '{{json .}}'` | `volume ls --format json` |
| Networks | `network ls --format '{{json .}}'` | `network ls --format json` |

- `ConvertFrom-ContainerJson` takes either form: a line starting with `[` is an array, else one object per line. `ConvertTo-ContainerItem` normalizes the field names (docker `ID`/`Names`/`CreatedAt` as text; podman `Id`/`Names[]`/`Created` as Unix seconds; `Size` as text `"187MB"` vs bytes), so both engines give the same item shape. Unit-testable as pure functions (Task 3).
- `Images` lists the whole image table once per call and builds the folder level asked for (`$Path` = `Images\ghcr.io\org`), so the CLI runs once per listing.
- `-Item`: derived from the parent listing. No `-Item` scriptblock unless Task 2 shows `Get-Item` is too slow.
- `-Refresh 5s` keeps container states current while a panel shows the drive. It costs one CLI call per panel every 5 s, only while the drive is shown; images, volumes and networks relist too, which is cheap. (Refresh is per drive, not per folder.)
- The root lists the four folders without calling the CLI, so `Container:\` opens even with a stopped engine. Folders below it show the "not running" error.

### Operations

| Where | Key / menu | Command typed |
| --- | --- | --- |
| Containers | F8 (`-Remove`) | `docker rm <name>` (a running container fails with docker's own message; the menu has "Remove (force)") |
| Containers | Shift+F6 (`-Rename`) | `docker rename <old> <new>` |
| Containers | menu "Start", "Stop", "Restart" (commands `container-start`/`-stop`/`-restart`, palette; no default keys, since F5/Ctrl+S etc. keep their meaning) | `docker start\|stop\|restart <names…>` |
| Containers | F4 (scoped, title "Logs"), menu "Logs" | `New-PcSession -Command 'docker logs -f --tail 200 <name>' -Title 'logs <name>'` |
| Containers | Shift+F4 (scoped, title "Shell"), menu "Shell" | `New-PcSession -Command "docker exec -it <name> sh -c 'command -v bash >/dev/null && exec bash \|\| exec sh'" -Title 'sh <name>'` |
| Containers | menu "Remove (force)" | `docker rm -f <names…>` |
| Images | F8 | `docker rmi <repo:tag \| id>` |
| Images | menu "Pull again" | `docker pull <repo:tag>` |
| Images | menu "Run…" (dialog: name, ports, detach, extra args) | `docker run [-d] [--name n] [-p …] <ref> [args]` (Show-PcDialog; optional, see Task 6) |
| Volumes / Networks | F8 | `docker volume rm` / `docker network rm` |
| Anywhere in `Container:\` | command "Pull image…" (`container-pull`, dialog with one Text field) | `docker pull <ref>` |
| Anywhere in `Container:\` | command "Prune…" (`container-prune`, dialog: Choice containers / images / volumes / networks / system, Bool "all unused images") | `docker <kind> prune [-a]` without `-f`, so the CLI asks y/N in the terminal |
| Any folder | F3 (`-Read`) | `docker inspect <ref>` (or `volume inspect`, `network inspect`, `image inspect`) shown as JSON in the viewer; read-only, Lister pool |

- `-Remove` and `-Rename` run through `Remove-Item`/`Rename-Item`, which are typed and echoed already. Their scriptblocks call the CLI with `Invoke-ContainerCli`, so a failure is the cmdlet's error.
- Menu entries and commands are scriptblocks typed in the session, e.g. `& (Get-ContainerCli) start @(Get-ContainerRef $selPaths)`. Echoing the scriptblock shows what runs, and history keeps it.
- No `-NewItem` and no `-Copy` in this issue. F7 and F5 flash the drive's "not supported" message.
- Keys are scoped with `-Path 'Container:\Containers'` (or `\Images` …), so F4/Shift+F4 keep their meaning everywhere else. The F-key bar shows "Logs"/"Shell" there through `-Title`.

### F3: `Register-PcDrive -Read` (bridge, ApiVersion 1.3)

- `-Read { param($Path) }` returns either a string or an object `@{ Text = …; Language = 'json' }`. `Lister.Read` already resolves paths. For a `PcScript` path whose drive has `Read`, it now runs the scriptblock in the pool runspace (like `-List`), caps the text at the op's `maxBytes`, and returns a `FileHead` with `text`, `size` = the text's UTF-8 length, `truncated`, and the new optional `language`. Without `-Read` it stays "Not a file".
- `FileHead.language?: string` (`src/shared/protocol.ts`). The viewer uses it before `languageFor(path)`, so `inspect` output highlights as JSON although the item has no `.json` extension.
- `PcDriveInfo.Read`, `Listing.pcDrive.ops` gains `'read'`. Plugins.cs accepts ApiVersion 1.3 (the major check is unchanged, so 1.3 plugins only need `MinAppVersion` set to the release that brings it).
- docs/plugins.md: the parameter row, the API-version note ("1.3: `Register-PcDrive -Read`"), and `Test-PcPlugin` already records drives.

### Columns and format view

- Normal view: `Register-PcColumn State -Provider PcScript -Path 'Container:\Containers' -Value { param($Item) $Item.State } -Width 10` and `Image` (width 24). Both read properties of the listed item, so they cost no CLI call. Images: `Id` (width 12). Size and Date come from `Length`/`LastWriteTime`.
- Format view: `Containers.format.ps1xml` with a table view per type name (Container: Name, State, Status, Image, Ports; Image: Repository, Tag, Id, Size, Created; Volume: Name, Driver, Scope; Network: Name, Driver, Scope), loaded with `Update-FormatData -AppendPath`. The same views make `gci Container:\Containers` readable in the terminal.

### Rest

- `Register-PcDrive Container -Description 'Docker containers'` (or 'Podman containers') `-Icon package`. `package` is in `TOOLBAR_ICONS`; if none of the icons fits, a new `container` icon is added in Task 7 together with the header list of the default keys.ps1 (the unit test keeps both in step).
- `Add-PcHotlistItem Containers 'Container:\' -Icon package`.
- Manifest: `Name = 'Containers'`, `ApiVersion = '1.3'`, `MinAppVersion` = the version that ships `-Read`, `EntryScript = 'Containers.ps1'`.

## Review Focus

1. Docker Desktop installed but stopped, Podman machine stopped, CLI hanging: panels show the error within the timeout and Ctrl+R relists, with no zombie `docker.exe`.
2. Image names with registry ports, digests only (`<none>` tag), the same image under several tags, a repository that is both a folder and has tags (`foo` and `foo/bar`).
3. `docker exec -it` under ConPTY in a new tab: the TTY works, Ctrl+C reaches the container shell, `exit` leaves the tab at the pwsh prompt.
4. The load in every pool runspace and the admin helper: detection only, no process start at load.
5. Prune never runs with `-f`: the y/N question shows in the terminal.

---

### Task 1: `Register-PcDrive -Read` in the bridge (API 1.3)

**Files:** `bridge/PwshCommander.Bridge/ScriptDrives.cs`, `Lister.cs`, `Plugins.cs` (accepted API versions, if a minor list exists), `src/shared/protocol.ts` (`FileHead.language`, `PcDriveOp` `'read'`), the viewer's language choice (where `languageFor` is called for the F3 text), `docs/plugins.md`, `tests/session.int.test.ts`.

- [ ] `PcDriveInfo.Read` plus `[Parameter] public ScriptBlock? Read` on `RegisterPcDriveCmdlet`; a re-registration updates it in place, like the others.
- [ ] `Lister.Read`: when `ResolveTarget` gives neither a store nor a disk path and the path's provider is `PcScript`, find the drive in the pool runspace and invoke `Read` with the drive-relative path. A string → text; an object with `Text`/`Language` → both. Null or empty → "Not a file". What the scriptblock throws → the op's error.
- [ ] `ops` in `Listing.pcDrive` gains `read`. In the renderer, F3 on a plugin drive without `read` flashes the `driveOpBlocked` message instead of the "Not a file" error (`lib/scriptDrive.ts`).
- [ ] The viewer prefers `head.language`; Alt+F3 (own window) carries it in `ViewerContent.head`.
- [ ] Integration test in `describe('plugins')`: a temporary drive with `-Read { param($Path) @{ Text = '{"a":1}'; Language = 'json' } }`. Then `read` on `Demo:\x` gives the text and language, a drive without `-Read` is refused, and a throwing `-Read` gives its message.
- [ ] docs/plugins.md: the `-Read` row, the "ApiVersion 1" section's 1.3 line, the Bookmarks sample untouched.

### Task 2: plugin skeleton, detection, CLI helper, drive root

**Files:** `resources/plugins/Containers/plugin.psd1`, `Containers.ps1`, `resources/plugins/README.md`, `tests/fixtures/fake-container-cli/` (new), `tests/session.int.test.ts`.

- [ ] `Get-ContainerCli` (env var, docker, podman; `$null` when none) and `Invoke-ContainerCli -Arguments <string[]> [-TimeoutSec]`, as in Decisions.
- [ ] The fake CLI for tests: `docker.cmd` / `podman.cmd` → `node fake-container-cli.mjs <flavour> %*`. It answers `ps`, `images`, `volume ls`, `network ls` and `inspect` from fixture JSON in each flavour's format, appends every call to a log file named by an environment variable, and can be switched to "daemon down" (exit 1 with docker's real stderr text) or "hang" (sleep).
- [ ] `Register-PcDrive Container` with the root's four folders only; nothing registered without a CLI.
- [ ] Check the `:` in folder names question (`Test-Path 'Container:\Images\localhost:5000'`) and record the answer in this plan.
- [ ] Int test: with only the fake on PATH (like the ShellExtensions test's `setEnv`), the plugin loads `ok` with no errors and `list Container:\` gives the four folders. With an empty PATH it registers no drive.

### Task 3: listing and normalization

- [ ] `ConvertFrom-ContainerJson`, `ConvertTo-ContainerItem` (four kinds × two flavours), the images tree builder (`Get-ContainerImageLevel $images $Path`), and `Get-ContainerRef` (paths → refs).
- [ ] `-List` for the four folders and the image levels; `-Refresh 5s`; the daemon-down and timeout errors.
- [ ] Int tests for both flavours: the item names and their `IsContainer`, `LastWriteTime`, `Length`, `State`, `Ref`, with `ghcr.io/org/app:1.2`, `nginx:latest`, a `<none>` image and a registry with a port. A daemon-down listing has the message. A hanging CLI fails after the timeout (shortened through an env var in the test) and leaves no process.

### Task 4: remove, rename, typed actions, menu and keys

- [ ] `-Remove` (per kind: `rm`, `rmi`, `volume rm`, `network rm`) and `-Rename` (containers only; other kinds throw "Only containers can be renamed.").
- [ ] Commands and menu entries scoped by `-Path`: start, stop, restart, remove (force), pull again; their scriptblocks type the CLI line with `Get-ContainerRef $selPaths`.
- [ ] Int test: `Remove-Item Container:\Containers\web`, `Rename-Item … -NewName api`, and running the `container-start` command with a selection write the expected argument lines to the fake's log. `def.menu`/`def.keys` carry the scopes.

### Task 5: logs and shell tabs

- [ ] `container-logs` (F4, title "Logs") and `container-shell` (Shift+F4, title "Shell") through `New-PcSession`, names quoted with `Engine.Quote`; several selected containers open one tab each, up to 5. More than 5 flashes and opens none.
- [ ] Int test: the commands send `newSession` events with the expected `command` and `title` (as the LogTail test checks).
- [ ] Manual check in the built app against real Docker Desktop: logs follow, the shell is interactive, Ctrl+C and `exit` behave (Review Focus 3).

### Task 6: F3 inspect, pull and prune dialogs (Run… optional)

- [ ] `-Read`: `inspect` per kind, returning `@{ Text; Language = 'json' }`.
- [ ] `container-pull` (Show-PcDialog, one Text field; empty refused) and `container-prune` (Choice and Bool; the command has no `-f`).
- [ ] Optional: "Run…" on images (name, ports as `8080:80, 8443:443`, detach Bool, extra args). Leave it out if the dialog grows past these fields; it can be its own issue.
- [ ] Int tests: `read` on a container gives the fake's inspect JSON with `language: 'json'`; `formOk` of both dialogs types the expected command line (`dialogOk`, as the Renamer sample test does).

### Task 7: columns, format view, hotlist, docs

- [ ] `Register-PcColumn` State/Image/Id; `Containers.format.ps1xml`; the hotlist entry; the drive icon (`package`, or a new `container` icon in `TOOLBAR_ICONS` plus the keys.ps1 header list).
- [ ] docs/plugins.md "Shipped: Containers"; `resources/plugins/README.md`; CLAUDE.md Plugins section (one bullet: where it lives, detection, `-Read`, the fake CLI test).
- [ ] The existing `Test-PcPlugin` test over `resources/plugins` passes for Containers with and without a CLI on PATH.
- [ ] Full suite: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:int`, `cargo test`, `cargo clippy -- -D warnings`.

## Implementation notes (2026-12-17)

- **`:` in folder names works:** `Container:\Images\localhost:5000\tool\dev` lists, resolves and is removed through `PcScript`; no escaping was needed.
- **Bridge fix: the drive root.** A plugin drive's root was its bare name, and PowerShell strips the root from provider paths as a plain string prefix, so the folder `Container:\Containers` became `s`. Any drive with a top folder whose name starts with the drive's name was affected. The root is now `Name\` (`PcDriveInfo`).
- **Bridge fix: the pool after a reload.** The pool is rebuilt only when plugin files change. A plugin that registers its drive only when a CLI is found (this one) kept a pool without the drive after the CLI was installed and the plugins reloaded. `Plugins.Imported` (called after `__pcImportPlugins`) compares the main session's plugin drives (name, description, icon) with the last import and replaces the pool when they differ.
- Menu actions run `Invoke-ContainerAction <action> $selPaths`, which prints the `docker …` line it runs. Typed scriptblocks run at global scope, so they cannot reach the plugin's `$script:` state, and a function keeps the history line short.
- "Run…" on images was left out (optional in Task 6): it can be its own issue.

## Out of scope (follow-ups)

- Browsing a container's files (`Container:\Containers\web\fs\…` through `docker exec ls` and `docker cp`): needs `-Copy` both ways, and copying *into* a plugin drive is not in the API today. That is its own issue.
- Compose projects as folders, remote contexts (`docker context`), Kubernetes.
- Live stats (CPU/memory columns): `docker stats --no-stream` is too slow for a column's 2 s budget.

## Open questions

1. Should the plugin ship on by default when neither CLI is installed? It registers nothing then, so leaving it on costs one `Get-Command` per runspace. Proposed: on.
2. F4/Shift+F4 for logs and shell, or Enter for logs? Enter on a leaf opens it, and that is unbound for plugin drive items today. Proposed: F4/Shift+F4, leaving Enter alone.
3. `-Read` is a small API addition (1.3). The alternative, a `Show-PcViewer -Text -Title -Language` cmdlet, would let any command open the viewer, but it is a bigger surface. Proposed: `-Read` now, the cmdlet only if another tool needs it.
