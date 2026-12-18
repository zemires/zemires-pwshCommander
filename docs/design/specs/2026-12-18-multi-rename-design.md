# Multi-rename (#26)

Total Commander's multi-rename tool (Ctrl+M) for pwshCommander, built the way the plugin-tools design
(`2026-12-13-plugin-tools-design.md`) asks: a **script plugin** on top of **public bridge cmdlets** and the generic
**`Show-PcDialog`**, which gains a few general features for it. Nothing runs hidden: OK types one
`Rename-PcItems …` line in the terminal, which lands in history and can be run again.

## Decisions

- **Generic dialog (option A1).** No dedicated React dialog: `Show-PcDialog` gets row states in the preview, fields
  on one line, an insert menu on text fields and a larger preview. Every plugin can use them.
- **Masks in the command (option B).** The typed line carries the masks and options, not the computed names:
  `Rename-PcItems -LiteralPath $selPaths -NameMask '[N]_[C]' -CounterDigits 3`. The cmdlet computes the plan again
  when it runs and checks it again, so a file that changed since the preview is caught, not overwritten.
- **FileSystem only** in this version. Zip archives, content stores and plugin drives are refused with a message.

## Bridge cmdlets (plugin API 1.5)

All three share one parameter set and one planner (`Rename.cs`):

```
Get-PcRenamePlan -LiteralPath <string[]> [-NameMask '[N]'] [-ExtMask '[E]'] [-Search <s>] [-Replace <s>] [-Regex]
                 [-Case Keep|Lower|Upper|Title|First] [-CounterStart 1] [-CounterStep 1] [-CounterDigits 1]
Rename-PcItems   <the same> [-PassThru] [-WhatIf] [-Confirm]
Undo-PcRename    [-List]
```

- `-LiteralPath` also binds from the pipeline (`FullName`/`PSPath`), so `gci *.jpg | Rename-PcItems -NameMask
  'img_[C]'` works. Its order is the counter's order. A path given twice counts once.
- `Get-PcRenamePlan` writes one `PwshCommander.Bridge.RenamePlanItem` per item: `Path`, `Name`, `NewName`,
  `Status` (`Unchanged`, `Rename`, `Conflict`, `Invalid`), `Message`. The dialog's preview is this, so the preview
  and the rename never disagree.
- `Rename-PcItems` plans, refuses the whole run when any item is `Conflict` or `Invalid` (the error names the first
  ones), then renames. `-PassThru` writes the renamed items (FileInfo/DirectoryInfo). `-WhatIf` lists them.

### Masks

A TC-compatible subset. Text outside `[…]` is literal; `[[]` and `[]]` are the brackets themselves.

| Placeholder | Value |
| --- | --- |
| `[N]` | the name without extension |
| `[N3]` | its 3rd character |
| `[N2-5]` | characters 2 to 5 |
| `[N2,5]` | 5 characters from the 2nd |
| `[N2-]` | from the 2nd to the end |
| `[N-3-]`, `[N-5,2]` | counted from the end: the last 3; 2 characters from the 5th last |
| `[E]`, `[E1-2]` … | the extension (without the dot), with the same ranges |
| `[P]`, `[G]` | the parent and the grandparent folder's name, with the same ranges |
| `[C]` | the counter, with `-CounterStart`, `-CounterStep`, `-CounterDigits` |
| `[C10+5:3]`, `[C+2]`, `[C:4]` | the counter with its own start, step and digits |
| `[Y]` `[y]` `[M]` `[D]` `[h]` `[m]` `[s]` | last write time: year (4 or 2 digits), month, day, hour, minute, second |
| `[YMD]`, `[hms]`, `[YMDhms]` … | several of these letters in one bracket, joined |
| `[U]`, `[L]`, `[F]`, `[n]` | from here on: upper case, lower case, first letter of each word upper, as is |

- Ranges count characters from 1; a range past the end gives what there is (TC does the same).
- An unknown placeholder or a broken range is an error naming the mask and the position: the preview shows it.
- The new name is the name mask's result, then `.` and the extension mask's result when that is not empty.
  Folders split at their last dot like files (TC does the same).

### Order of steps

1. Name and extension masks (with `[U]`/`[L]`/`[F]` applied to the text that follows them).
2. Search and replace on the whole new name: plain text (every occurrence, ignoring case; several terms separated
   by `|`, each replaced by the replace text) or a .NET regular expression (`$1` works; ignoring case).
3. Case of the whole name: Keep, Lower, Upper, Title (first letter of each word of the name upper, the rest and
   the extension lower), First (first letter of the name upper, the rest lower).

### Checks (planning)

- `Invalid`: empty name, `.` or `..`, characters Windows refuses (`<>:"/\|?*` and control characters), a trailing
  dot or space, a reserved device name (`CON`, `NUL`, `COM1` …, also with an extension), longer than 255.
- `Conflict`: two items get the same new path (ignoring case), or the new name exists and is not one of the items
  that move away in this run.
- An item that no longer exists is `Invalid` ("not found").

### Applying

- Per parent folder, deepest first: when a folder and items inside it are both renamed, the items go first, so
  their paths are still valid.
- Swaps and chains (`a→b`, `b→a`) and case-only renames (`a.txt→A.txt`) go through a temporary name
  (`<name>.pcren-<8 hex>`): first every such item to its temporary name, then every other item directly, then the
  temporary ones to their new names. No cycle detection is needed.
- A journal records each step. When a step fails (a file in use, access denied), the done steps are undone in
  reverse order and the error says what failed and whether everything went back. Access denied keeps its
  category (`PermissionDenied`), so the app offers "Retry as administrator" (`Invoke-PcAdmin` has the bridge).
- Progress (`Write-Progress`) from 200 items on.

### Undo

- A successful run writes `%LOCALAPPDATA%\pwshCommander\rename-undo\<yyyyMMdd-HHmmss-fff>.json`
  (`PWSHCMD_RENAME_UNDO_DIR` overrides the folder, for tests): the time and each item's old and new full path.
  The 20 newest are kept.
- `Undo-PcRename` renames the newest run back (new → old) with the same planner and engine, so checks, swaps and
  rollback apply; an item that is no longer at its new name is a conflict and nothing is undone. On success the
  log is deleted, so the next `Undo-PcRename` goes one run further back.
- `Undo-PcRename -List` lists the logs (time, count, first item).

## `Show-PcDialog` additions (generic)

- **Row states:** a preview row with a property (or key) `PcState` is coloured by it: `error` (red), `warning`
  (amber), `changed` (green) or `muted` (grey). `PcState` is not shown as a column. The preview's footer counts
  errors and warnings. `DialogPreview.states` carries them (only when some row has one).
- **More rows:** at most 1000 preview rows (was 200).
- **Fields on one line:** `Inline = $true` puts a field on the line of the field before it (counter start, step and
  digits; search and replace). Its label shows before its control.
- **Insert menu:** a Text field with `Insert = @('[N]', @{ Text = '[C]'; Label = 'Counter' }, …)` gets a button
  next to it that lists them; choosing one inserts its text at the caret. Keyboard: the button is a select
  (Alt+Down opens it).

Protocol: `PcDialogField.inline?: boolean`, `PcDialogField.insert?: { text: string; label: string }[]`,
`DialogPreview.states?: (string | null)[]`.

## The plugin: `resources/plugins/MultiRename`

Script only, shipped, on by default, ApiVersion 1.5.

- Command `multirename` "Multi-rename…", key **Ctrl+M** and an item menu entry, all scoped to FileSystem. Inside a
  zip archive the key is not bound (the archive panel's provider is `Archive`).
- Command `multirename-undo` "Undo last rename", which types `Undo-PcRename`.
- The dialog (`Show-PcMultiRename`) renames the selection, or the cursor item, of the active panel or the open
  list popup (find results: items from several folders work). Fields: Name mask and Extension mask (with insert
  menus), Search for / Replace with / Regular expression, Case, Counter start / Step / Digits.
- Preview: Name, New name, Status, with row states (`Rename` changed, `Unchanged` muted, `Conflict`/`Invalid`
  error).
- OK: `-Command` plans again in the pool and throws when nothing changes or a conflict remains (the dialog stays
  open with the message), else returns `Rename-PcItems -LiteralPath <paths> -NameMask … ` with only the options
  that differ from the defaults. Paths: inline (quoted with `Engine.Quote`) up to 3 items, else `$selPaths`.

### Counter order

`$selPaths` was the order items were selected in. It becomes the panel's order (what the user sees, as in TC):
`scheduleSelection` sorts the selection by the entries' order. The list popup already sends its order.

## Tests

- Integration (`describe('multi-rename')` in `session.int.test.ts`): masks and ranges, counter, dates, case
  switches, search/replace (plain, `|`, regex), checks (invalid, conflict, exists), swaps and case-only renames,
  nested folder and child, rollback on a locked file, undo and `-List`, refusing a zip path; the plugin's dialog
  (fields, preview states, OK typing `Rename-PcItems`, conflict keeping the dialog).
- Dialog additions: `inline`, `insert`, `states` in the existing `dialogs` tests; 1000 rows.
- Unit (vitest): `lib/form.ts` (`fieldLines`, `insertText`, `previewCounts`), selection order.
- `Test-PcPlugin` passes on the new plugin (the existing test covers every shipped plugin), and the API reference
  test covers the three new cmdlets.
