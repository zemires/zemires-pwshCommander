# Git status and actions (#41)

Tool (P3) from `2026-12-13-plugin-tools-design.md`: in folders inside a Git work tree, each item's state (a column
and the name's colour), the branch, and the everyday actions: stage, unstage, discard, diff, log, blame, commit and a
list of all changes. Colouring is built on the mechanism #197 (custom colours for files and folders) designed for
script rules: results that arrive **after** the listing. This tool builds that mechanism once, for both.

Decided with the owner (2026-12-20):

- **Scope:** the working set above. Not a `Git:` drive (branches, tags, stashes, commits to browse): later, its own
  issue.
- **Colouring:** #41 builds #197's phase 3 ("script rules, results arrive afterwards") as shared plumbing, used by a
  deferred Git column, `Register-PcColor -Folder` and a folder info (tags, status text).

## Analysis

- **What exists.** `docs/plugin-sample/GitStatus` already shows a per-item column (`Register-PcColumn -Value`): one
  `git status --porcelain=v1` per folder, cached 2 s in `$script:` state, letters `M A D R U ?`; a folder shows `M`
  when something under it changed by scanning every changed path for each folder (O(folders × changes)).
- **Columns hold up the listing.** `Lister.List` computes plugin columns before it answers (`PcColumns.Budget`,
  2 s). `git status` is often 50–300 ms, but seconds in large repos (tens of thousands of files, a cold cache,
  Defender scanning, a network share). A Git column that blocks makes every listing in a repo as slow as
  `git status`, and every prompt reloads both panels. So Git status must not block: the panel shows at once, the
  states follow. That is exactly #197's decision for script rules.
- **Git facts that matter for speed and safety:**
  - `--no-optional-locks` (`GIT_OPTIONAL_LOCKS=0`): `status` otherwise refreshes the index and takes
    `index.lock`, which collides with the user's own `git` in the terminal ("Another git process seems to be
    running"). VS Code sets it for the same reason.
  - `status --porcelain=v2 -z --branch`: machine format with branch, upstream and ahead/behind in the header lines,
    paths unquoted, NUL-separated; renames carry their original path.
  - `--untracked-files=normal` reports an untracked folder once (`dir/`), not every file in it: cheap, and a whole
    new folder is one entry. `--ignored=traditional` reports ignored folders collapsed (`node_modules/`), cheap
    enough to dim `bin`, `obj`, `node_modules`.
  - Finding the repository needs no process: walk up from the folder to the first `.git` folder or `.git` file
    (`gitdir: …`, worktrees and submodules). Inside `.git` itself there is no status.
  - Errors to expect: git not installed; "detected dubious ownership" (`safe.directory`: a repo on another
    user's disk or a share); a repo mid-merge or rebase; a corrupt index; a share that hangs.
  - Deleted files are not in the listing (they no longer exist), so a column cannot show them: a changes list can.
- **Scoping actions to repos.** Keys, commands and menu entries scope by provider and path wildcards (`lib/scope.ts`).
  "Inside a Git work tree" is not a path pattern. A folder-level fact the bridge computes is needed: a tag.
- **No viewer for text.** Plugins can show text in the F3 viewer only through a drive's `-Read`. Diff, blame and a
  commit need "show this text in the viewer", with highlighting (`diff` is already a highlight.js language).
- **No submenus** in the item menu; entries are grouped by separators.

## Approach

Three layers, as the tools design asks: general, public bridge API first; Git-specific native code as a public
cmdlet; the tool itself a script-only shipped plugin.

1. **Deferred decorations** (bridge + renderer, plugin API 1.7, shared with #197): folder scriptblocks that run in
   the pool after the listing and send cells, styles, tags and a status text as a follow-up event.
2. **`Get-PcGitStatus`** (bridge, `Git.cs`, API 1.7): repo discovery and a cached, parsed `git status`, process-wide.
3. **`Show-PcViewer`** (bridge + renderer, API 1.7): text into the F3 viewer.
4. **Plugin `resources/plugins/Git`** (script only, shipped, on by default; nothing registered without git).

### 1. Deferred decorations

New registrations, all main-session only (pool registrations ignored, `Begin`/`Commit` in `$__pcLoadKeys` like
`PcColumns`, `Test-PcPlugin` notes the names):

```powershell
# A column whose cells arrive after the listing: one call per folder, returns name -> value.
Register-PcColumn Git -Provider FileSystem -Tag git-status -Width 2 -Folder {
    param($Folder, $Names)            # the folder's provider path, the listed names
    Get-GitCells $Folder              # @{ 'a.cs' = ' M'; 'new' = '??' }
}

# #197's script colour rule (batch form): name -> colour string, escape string, or @{Color; Bold; Italic; Dim; Strike}.
Register-PcColor Git -Provider FileSystem -Tag git-status -Folder { param($Folder, $Names) Get-GitStyles $Folder }

# A fact about the folder itself: tags for scoping (at listing time with -Test), a short status text for the panel.
Register-PcFolderInfo GitStatus -Provider FileSystem -Tag git-status -Test {
    param($Folder)
    $r = Get-PcGitRoot -LiteralPath $Folder
    $r -and -not $r.StatusOff
} -Folder {
    param($Folder)
    $s = Get-PcGitStatus -LiteralPath $Folder
    if ($s) { @{ Tags = 'git'; Status = "⎇ $($s.Branch) ↑$($s.Ahead) ↓$($s.Behind)"; Title = $s.Root } }
}
```

- `Register-PcColumn` takes `-Value` (per item, as today, blocking) **or** `-Folder` (deferred). A deferred column
  has its header from the listing (`Listing.columns`, `deferred: true`) and empty cells until the event.
- `Register-PcFolderInfo <Name> -Provider [-Path] [-Test {param($Folder)}] [-Folder {param($Folder)}]` (at least
  one of the two):
  - `-Test` is **synchronous**: it runs during the listing, once per listing, and must be cheap (a native call, no
    process). A true result gives the folder the info's tags (`-Tag`, default: the info's name in lower case) at once,
    in `Listing.tags`. All tests of a listing share a 200 ms budget; one that runs over or throws counts as false
    for that listing, and its first error is reported once like a column error.
  - `-Folder` is deferred and returns `$null` or `@{Tags; Status; Title}`: `Tags` (strings) join the folder's tags;
    `Status` (≤ 60 chars, one line) shows at the right of the panel's status line, `Title` as its tooltip. Several
    infos: tags are united, status texts joined with `·`.
- **Tag-scoped columns and colours:** `Register-PcColumn` and `Register-PcColor` take `-Tag <string[]>` too. Such a
  column or colour rule applies only in folders that have all its tags. Tags from `-Test` are known when the
  listing is built, so the header is in `Listing.columns` from the start and the deferred job runs only there
  (no header in folders outside a repository, no layout shift when entering one). A column scoped by a tag that
  only a deferred `-Folder` gives is added when the event brings the tag (one shift, the first time per path:
  carry-over keeps it on reloads). Plugins should give tags that decide visibility through `-Test`.
- **Scope by tag:** `-Tag <string[]>` on `Set-PcKey`, `Remove-PcKey`, `Add-PcCommand`, `Add-PcPrompt`,
  `Remove-PcCommand`, `Add-PcMenuItem`, `Remove-PcMenuItem` (in `__pcScope`; `PcScope.tag`). `scopeMatches`
  requires every tag of the scope among the context's tags (`KeyContext.tags`: the active panel's folder tags; in
  the list popup, the tags of the panel the list came from). Tags from `-Test` arrive with the listing; tags only a
  deferred `-Folder` gives follow with the event (a reload keeps the previous tags of the same path meanwhile).
- **Flow (bridge, `Decorations.cs`):** `Lister.List` answers as now and adds `decorate: <id>` when any deferred
  column, colour or info matches the folder (`For(provider, path)`, the same matching as `PcColumns`). It then
  queues one pool job per listing that runs the matching `-Folder` scriptblocks (each once, in registration order;
  a budget of 10 s for all, ≤ 2000 names given; values past the listing's names ignored) and sends:

  ```text
  {t:'decorate', id, path,
   columns: {Git: [[i, ' M'], …]},          // index into Listing.items, cell text (PcColumns.Cell)
   palette: [Style…], styles: [[i, k], …],  // #197: a style index per item, so styles are not repeated
   tags: ['git'], status: '⎇ main ↑1', title: 'D:\src\app',
   errors: {Git: 'first error'}}
  ```

  A newer listing of the same panel stops the older one's job (`PowerShell.Stop`); jobs share the pool's leases,
  at most 2 at once so listings never starve. Failures are reported like column errors: the header struck
  through, the first error as tooltip, once per listing (not per refresh tick).
- **Renderer (`lib/decorations.ts`, pure, unit-tested; `store/panels.ts`):** applies the event only when the panel
  still shows listing `id`. **Carry-over:** on a new listing of the same path (prompt reload, focus reload, drive
  refresh), entries keep the previous decorations by name until the new event arrives, so states do not flicker
  after every command; a different path starts empty. Cursor and selection are untouched (nothing is re-listed).
- **Styles** use #197's model (colour values: design-system tag names `→ var(--tag-*)`, ANSI names, hex, escape
  strings; `bold italic dim strike`; contrast guard). Assumptions for #197's open questions, as far as Git needs
  them: the style colours the **name only**; on selected rows the selection colour wins; on the filled cursor the
  style colour is dropped (bold/italic/strike stay). #197 phase 1 (declarative `Set-PcColor`) then reuses this
  style model and stacks with it as #197 describes.

### 2. `Get-PcGitStatus` (`Git.cs`)

```powershell
Get-PcGitStatus [[-LiteralPath] <folder>] [-MaxAge <ms>] [-Refresh] [-NoIgnored]
Get-PcGitRoot   [[-LiteralPath] <folder>]          # native walk, no process: PcGitRoot {Root, GitDir, StatusOff} or nothing
```

- Returns `$null` outside a work tree (and inside `.git`), else `PcGitStatus`: `Root`, `GitDir`, `Branch` (or
  `(detached)`), `Head` (short id), `Upstream`, `Ahead`, `Behind`, `Operation` (None, Merge, Rebase, CherryPick,
  Revert, Bisect: from the files in the git dir), `Items` (`PcGitItem`: `Path` relative, `FullPath`, `Index` and
  `WorkTree` letters as git gives them, `Kind` Modified|Added|Deleted|Renamed|Copied|TypeChanged|Untracked|Ignored|
  Conflict, `OrigPath`, `IsFolder` for `dir/` entries, `Submodule`), `Error`, `Elapsed`, `At`.
- Lookups for decorations, O(1) per name: `StateOf(fullPath)` and `Children(folder)` → name → `PcGitState`
  (`XY`, `Kind`, and for folders the aggregate). Aggregates are built once per status: every changed path adds its
  kind to each folder above it up to the root (conflict > modified > added/untracked > ignored); an untracked or
  ignored `dir/` makes everything inside it untracked or ignored.
- Runs `git.exe` (PATH, resolved once; `PWSHCMD_GIT` overrides) hidden:
  `--no-optional-locks -c core.quotepath=off -c color.status=false status --porcelain=v2 -z --branch
  --untracked-files=normal --ignored=traditional` (without `--ignored` for `-NoIgnored`), with `GIT_OPTIONAL_LOCKS=0`,
  `GIT_TERMINAL_PROMPT=0`. Timeout 10 s (`PWSHCMD_GIT_TIMEOUT`), the process tree killed; stderr kept for `Error`.
  "dubious ownership" becomes "Git refuses this repository (owned by another user). Trust it with: git config
  --global --add safe.directory '<root>'".
- **Cache, static and process-wide** (pool runspaces share it, like `ProcessSnapshot`): per root, the last result
  and one run in flight (callers of the same root wait for it). A result younger than `-MaxAge` (default 1500 ms)
  is reused; `-Refresh` forces a run. Roots of folders are cached 5 s (negative results too), so non-repo folders
  cost a dictionary lookup.
- **Opt-out per repo:** `git config pwshcommander.status false` makes `Get-PcGitStatus` return the repo without
  items and with `StatusOff` set (as `Get-PcGitRoot` does), never running `git status` there: for huge monorepos or slow shares. It reads the
  repo's `config` file itself (no process; `[pwshcommander]` section only, includes not followed), cached with the
  root. No new app setting.
- Porcelain v2 parsing is a pure function (`GitStatusParser.Parse(bytes)`), tested with captured outputs (renames,
  conflicts, submodules, spaces and non-ASCII names, ignored and untracked folders, detached HEAD, no upstream).

### 3. `Show-PcViewer`

```powershell
Show-PcViewer -Text <string> [-Title <string>] [-Language <id>] [-Window]
Show-PcViewer -LiteralPath <file>                  # the F3 viewer on a file, as the view action does
```

- Event `{t:'view', text, title, language, window}` (text ≤ 4 MB, else cut with a note) → the viewer dialog (or a
  viewer window with `-Window`) with a `FileHead`-like content: no path, no refresh, no hex, find works. `-Language`
  is a `lib/languages.ts` id (`diff` for diffs; default by the title's extension, else plain).
- Fire-and-forget like `Show-PcDialog`; typed commands that use it stay visible commands.
- As built: the language may also be a file extension (`ps1`, `md`), `text` gives none; a `.md`/`.csv` name shows
  rendered as F3 does.

### 4. Plugin `resources/plugins/Git`

Script only, tracked source, ApiVersion 1.7, on by default. When `Get-Command git` finds nothing it registers
nothing (a reload after installing git picks it up).

**Tags at listing time.** Two folder infos with `-Test` on `Get-PcGitRoot` (a walk up to `.git`, no process, a 5 s
cache): `git` in every work tree folder (not inside `.git`), and `git-status` where the repo is not opted out
(`StatusOff` false). The column, colours and status text are scoped `-Tag git-status`, the commands `-Tag git`, so
an opted-out repo keeps the actions without the status.

**Column, colours, branch** (FileSystem, `-Tag git-status`: shown only in work tree folders, header from the
first frame, cells and colours a moment later):

- Column `Git`, width 2, deferred: git's own two letters `XY` (index, work tree): `M ` staged, ` M` modified,
  `MM` both, `A ` added, `R ` renamed, `??` untracked, `UU`/`AA`… conflict; ignored items have no letters (only
  the dim name). Folders: ` M` when something under them changed, `??` when all of it is new, `UU` when a conflict
  is under them.
- Colours (`Register-PcColor Git -Folder`), VS Code's convention on design-system tags: conflict `red` bold,
  modified/type-changed `orange` (not VS Code's yellow: that is the default selection colour), added/renamed/copied/untracked `green`, ignored `-Dim`; folders take the strongest
  kind under them. Staged-only changes use the same colour as unstaged ones (the column tells them apart).
- Folder info (`-Folder`): status `⎇ main ↑1 ↓2` (no arrows when even or no upstream;
  `MERGING`/`REBASING` appended during an operation; `Head` when detached), tooltip root and upstream.

**Commands** (all `-Tag git`, palette and item menu, after "Calculate size" behind a separator; each types a
visible command, so history and `$?` work; paths inline up to three, else `$selPaths`; selections across several
repos are grouped per root by the helper functions):

| Command | Title | Types |
|---|---|---|
| `git-stage` | Stage | `Add-GitItem $selPaths` → `git -C <root> add -- <paths>` |
| `git-unstage` | Unstage | `Restore-GitItem -Staged …` → `git restore --staged -- …` |
| `git-discard` | Discard changes… | a `Show-PcDialog`: preview of what is lost (`PcState` error for untracked files, which go to the Recycle Bin), "Also unstage"; OK types `Undo-GitChange …` (`git restore [--staged] --worktree -- …`, untracked through `Remove-ItemToRecycleBin`) |
| `git-diff` | Diff | `Show-GitDiff <path>`: `git diff` (worktree) and `git diff --cached` (staged), both into one `Show-PcViewer -Language diff`; an untracked file shows `git diff --no-index /dev/null <file>`; a folder: its whole diff |
| `git-log` | Log… | `Show-GitLog <path>`: `git log --follow -n 300` as a `Show-PcList -Id git-log` (Date, Author, Hash, Subject); actions Enter/F3 the commit's diff of that file (`git show <hash> -- <path>`), F4 the file at that commit in the viewer (`git show <hash>:<path>`, language by extension), Ctrl+C copy the hash |
| `git-blame` | Blame | `Show-PcViewer (git blame --date=short -- <file>)`, titled `blame <name>` |
| `git-changes` | Changes… (Ctrl+Shift+G) | `Show-GitChanges`: every change of the repo as `Show-PcList -Id git-changes` (Status, Path, Staged), deleted files included (`p` = their path; F3 shows their diff); actions Ctrl+S stage, Ctrl+U unstage, Ctrl+D or F3 diff, Ctrl+Del discard (the dialog), Ctrl+R refresh; refreshed in place after each action (`-Id`) |
| `git-commit` | Commit… | a `Show-PcDialog`: Message (Multiline), "Stage all tracked changes" (`-a`), "Amend"; preview the files the commit will contain (`git diff --cached --name-status`, with `-a` also the work tree's), an empty message or nothing to commit blocks OK; OK types `git -C <root> commit [-a] [--amend] -m '<subject>' [-m '<body>']` (quoted with `Engine.Quote`) |

- Keys: only Ctrl+Shift+G (`git-changes`, as VS Code's Source Control), scoped `-Tag git`. The rest through the
  palette and menu; users bind their own.
- Menu entries filter where the DSL can say it: `git-blame` is `-File` only; the others apply to files and folders
  (git ignores what has nothing to do).
- No push, pull, fetch, branch or stash commands: the terminal is right there; the status text shows ahead/behind.
- As built: the commands type `$selPaths` rather than inlining up to three paths (the dialogs' OK inlines them);
  the Changes list also has Alt+C for the commit dialog; `-Tag`-only scopes needed `isScoped` in the renderer's
  keymap and menu, which had looked at providers and paths only.

**Replacing the sample.** `docs/plugin-sample/GitStatus` stays as the per-item column sample (renamed in its
description: "a simple Git column; the shipped Git plugin does this properly"); docs/plugins.md's sample section
says so.

## Phases (pull requests)

1. **Deferred decorations** (API 1.7): `Register-PcColumn -Folder`, `Register-PcColor -Folder` (+ `-Item`, as #197
   describes), `Register-PcFolderInfo` (`-Test`, `-Folder`), `-Tag` scope on keys, commands, menus, columns and colours, the `decorate` event, carry-over, the style model and CSS
   (name only, selection and cursor precedence). docs/plugins.md, `Test-PcPlugin`, integration tests with a sample
   plugin (`docs/plugin-sample/Decorations`?). Closes #197 phase 3 except its sample plugins.
2. **Git status**: `Git.cs` (`Get-PcGitStatus`, `Get-PcGitRoot`, parser), the plugin's column, colours and folder
   info. Tests: parser unit tests (captured porcelain v2); `describe('Git (shipped)')` with a temp repository
   (git is on CI's windows-latest; the test skips without git).
3. **Viewer and actions**: `Show-PcViewer`, the commands, dialogs and lists above. Integration tests stage,
   unstage, discard, commit in a temp repository and check the typed commands.

## Not in scope

- A `Git:` drive (branches, tags, stashes, commits as folders; checkout, compare), side-by-side diff, a merge tool,
  push/pull/fetch, `git difftool` integration: later issues.
- Status inside zip archives or other providers; WSL repos through `\\wsl.localhost` work only as fast as Windows
  git on that share (the timeout and the per-repo opt-out apply).

## Open questions

- Folder letters: git's `XY` for folders is our invention (` M`, `??`, `UU`); a single symbol (`•`) may read better.
- Should the panel's status text be clickable (opens `git-changes`)? Needs a click target in the status line.
- #197: name-only colouring and "selection wins" are assumed here; #197 decides finally in its phase 1.
