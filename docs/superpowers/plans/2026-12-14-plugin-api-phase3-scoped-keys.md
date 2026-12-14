# Plugin API phase 3: scoped keys, menu entries and commands (#20) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `Set-PcKey`, `Add-PcMenuItem`, `Add-PcCommand` (and `Add-PcPrompt`, the `Remove-` functions) take `-Provider <name[]>` and `-Path <wildcard[]>`; such entries apply only where the active panel (or list popup) matches, and win over unscoped ones.

**Architecture:** The DSL adds a `scope` object (`provider`, `path`) to scoped entries; replacing and removing compare name/title/chord *and* scope. The renderer keeps the whole definition and resolves it per context with pure functions in `lib/scope.ts`, `lib/keys.ts` and `lib/menu.ts`; the store's `keymap` and `keyTitles` become views for the current context (active panel, or the list popup).

**Tech Stack:** PowerShell DSL (`dsl.ps1`), TypeScript renderer, vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-plugin-tools-design.md`, "Scoped actions — `-Provider` on the keys DSL"; issue #20.

## Global Constraints

- Scoped entries apply only in matching panels (and list popups) and win over unscoped ones.
- Actions still run typed in the session with `$sel`/`$selPaths`.
- Done when: keymap and menu resolution respect scope (unit tests in `lib/keys.ts` / `lib/menu.ts`); the F-key bar shows scoped titles.

## Decisions

- **Matching:** `-Provider` names the panel's provider (`FileSystem`, `Registry`, `Archive`, `PcScript`, `Network`, `Environment`…), case-insensitive. `-Path` is a wildcard (`*`, `?`, case-insensitive, `/` = `\`) matched against the folder **or any folder above it**, so `-Path 'C:\Users\me\OneDrive'` covers the whole tree and `-Path 'Bookmarks:\'` a drive. With both, both must match.
- **Context:** the active panel's provider and folder; while the list popup has the focus, the list's provider and the folder of its cursor item.
- **Precedence:** keys: unscoped keymap, then every matching scoped key in definition order on top (later wins). Commands: the last matching scoped command of that name, else the unscoped one. Menu: matching entries; an unscoped entry is hidden where a matching scoped entry has its title.
- **Identity:** a later definition replaces an earlier one only with the same chord/name/title **and** the same scope (provider and path lists compared case-insensitively, order-free). `Remove-PcKey/-Command/-MenuItem` take `-Provider`/`-Path` and remove only the entry with that scope.
- Toolbar items are not scoped (not in #20).

## Review Focus

1. A scoped key on a chord the user never bound unscoped (no fallback): it must not leak into other panels.
2. Context while the terminal or the agent pane has the focus: the active panel's context.
3. Path patterns with a trailing `\`, a drive root (`C:\`), UNC paths, and `[` in folder names (not a wildcard here).
4. `Remove-PcKey F8` (unscoped) must not remove a plugin's scoped F8, and vice versa.
5. The command palette and the F-key bar change when the active panel changes folder or provider.

---

### Task 1: DSL scope

**Files:** `bridge/PwshCommander.Bridge/dsl.ps1`, `src/shared/protocol.ts` (`PcScope`, `scope?` on `PcKey`, `PcCommand`, `PcMenuItem`), test `src/main/session.int.test.ts` (`describe('scoped keys')` in the plugins block).

- [ ] Test: a user plugin defines `Set-PcKey F4 'view' -Provider Registry -Title Look`, `Set-PcKey F4 'edit' -Path 'C:\x\*'`, `Add-PcCommand demo-cmd {1} -Provider PcScript` plus an unscoped `demo-cmd`, `Add-PcMenuItem 'Open' 'view' -Provider Registry` plus the default Open; then `Remove-PcKey F4 -Path 'C:\x\*'`. Expect `def.keys` to carry `scope: {provider:['Registry'], path:[]}` and the remove entry with its scope; two `demo-cmd` commands; two `Open` entries; no errors.
- [ ] Implement `ConvertTo-PcScope`/`Test-PcSameScope` and the parameters; commit `feat(plugins): -Provider and -Path on keys, commands and menu entries`.

### Task 2: resolution in lib

**Files:** `src/renderer/src/lib/scope.ts` (new: `scopeMatches(scope, ctx)`, `KeyContext`), `lib/keys.ts` (`Keymap.scoped`, `keymapFor(km, ctx)`), `lib/commands.ts` or `lib/keys.ts` (`commandFor`, `commandsFor`), `lib/menu.ts` (`menuFor(defs, targets, ctx)`), tests in `lib.test.ts`.

- [ ] Tests for each Decision above (precedence, identity of removes, ancestor matching, `[` literal, no leak).
- [ ] Implement; commit `feat(plugins): resolve scoped keys, commands and menu entries`.

### Task 3: store and UI

**Files:** `store/core.ts` (`keymap`/`keyTitles` getters over the base keymap and `keyContext()`), `store/sessions.ts` (`onKeys`), `store/actions.ts` (palette, `runCommand`, `isPromptAction`), `store/panels.ts` (context menu), `App.tsx` (F-key bar follows the context), `lib/scope.ts` `keyContextOf(state)` (pure, tested).

- [ ] Tests for `keyContextOf` (panel, list popup with and without items).
- [ ] Implement; full unit suite and typecheck; commit `feat(plugins): scoped keys in panels, list popup, palette and F-key bar`.

### Task 4: docs and sample

**Files:** `docs/plugins.md` (Scope section, function signatures), Bookmarks sample (`Set-PcKey F4 bookmarks-open -Path 'Bookmarks:\' -Title Open`, a scoped menu entry), its integration test, `CLAUDE.md`, `resources/keys.ps1` header if it documents parameters.

- [ ] Full suite; commit `docs(plugins): scoped keys`.
