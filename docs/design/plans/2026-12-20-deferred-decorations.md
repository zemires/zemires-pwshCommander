# Deferred decorations (#41 phase 1, #197 phase 3)

Spec: `docs/design/specs/2026-12-20-git-tool-design.md` §1. Plugin API 1.7.

## Bridge

- `Decorations.cs`:
  - `PcDecorations` (static, `Begin`/`Commit` with `PcColumns` in `$__pcLoadKeys`): folder infos
    (`PcFolderInfoDef`: name, providers, paths, tags, test, folder), deferred columns (`PcColumnDef.Deferred`),
    colour rules (`PcColorDef`: name, providers, paths, tags, item or folder script). Matching as `PcColumns`
    (`Folders`, `Wildcard` shared), plus "all tags present".
  - `Register-PcFolderInfo`, `Register-PcColor` cmdlets; `Register-PcColumn` gets `-Folder` (parameter set) and
    `-Tag`. Pool registrations ignored; `$__pcTestDecorations` notes names for Test-PcPlugin.
  - `TestScript`: the `-Test` blocks in one pool call, 200 ms, stopped past it (false), first errors kept.
  - `DecorateScript` + a queue (`DecorationQueue`, owned by `Lister`): jobs keyed by provider|path, a queued
    job of the same key absorbs a newer one (ids united), ≤ 2 running, 10 s each, partial output kept on stop.
  - Event `{t:'decorate', ids, path, columns:{name:[[i,text]]}, palette:[Style], styles:[[i,k]], tags, status,
    title, errors:{name:msg}}`. Ids are `<pid>-<n>`, unique across sessions.
- `Styles.cs`: `PcStyle {c, b, i, d, s}` (nullable; `c` a colour name, `#rrggbb`, `ansi:N` or `default`);
  `PcStyle.From(object)`: string (name, hex, escape/SGR), hashtable/PSObject (Color, Bold, Italic, Dim, Strike);
  `Merge` per property (later wins).
- `Lister.List`: tags from tests (`Listing.tags`), columns filtered by tags, deferred column headers
  (`deferred: true`, empty cells), `decorate` id, `decorErrors`; the job queued after the listing is built.

## DSL

- `-Tag` on `Set-PcKey`, `Remove-PcKey`, `Add-PcCommand`, `Remove-PcCommand`, `Add-PcPrompt`, `Add-PcMenuItem`,
  `Remove-PcMenuItem` (`__pcScope` → `tag`, `__pcScopeKey` includes it).

## Renderer

- `protocol.ts`: `PcScope.tag?`, `Listing.tags/decorate/decorErrors`, `PluginColumn.deferred`, `Entry.st`
  (renderer-set), `DecorateEvent`, `FileStyle`.
- `lib/decorations.ts` (pure, unit-tested): `applyDecorations(raw, columns, ev)`, `carryOver(prevRaw, nextRaw,
  columns)`, `fileStyleCss(style)` (tag names → `var(--tag-*)`, ANSI names/`ansi:N` → `var(--ansi-N)`, hex).
- `lib/scope.ts`: `KeyContext.tags`, `scopeMatches` requires all scope tags, `contextKey` and `sameScope` include
  them; `keyContextOf` takes the active panel's tags.
- Store: `Panel.tags/status/decor` (id); `load`/`reload` set tags and carry over on the same path; the
  `decorate` event updates `raw`/`entries` in place (cursor and selection by position stay); errors flash once.
- `Panel.tsx`/`GalleryPanel.tsx`: `--fc` and `fs-*` classes on the name (not on selected rows or the focused
  cursor); the status text at the right of the status line.

## Docs and tests

- docs/plugins.md: API reference lines, a "Decorations" section, `-Tag` scope, API 1.7.
- Unit: `lib/decorations.test.ts`, `lib/scope.test.ts` (tags).
- Integration: `describe('decorations')` in `session.int.test.ts` with a temporary plugin (test tags, deferred
  column, colours, status, `-Tag` column hidden outside).
