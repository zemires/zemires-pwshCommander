# More archive formats: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 7z, RAR, the tar family and single compressed files open, unpack and (where possible) pack like zip does today.

**Architecture:** The bridge gets a format registry and one reader interface; zip becomes its first implementation. Listing, viewing, Find, Describe and unpacking use the readers. Tar and 7z are written through a staged handle that commits by swapping a temporary file. The page gets one extension list, the archive's capabilities, and the action `openArchive`.

**Tech stack:** C# `net8.0-windows` (bridge), `System.IO.Compression`, `System.Formats.Tar`, SharpCompress 0.50.12, TypeScript, vitest integration tests against real pwsh.

**Spec:** [../specs/2026-12-22-archive-formats-design.md](../specs/2026-12-22-archive-formats-design.md). Read it with this plan.

## Global constraints

- SharpCompress is pinned to exactly `0.50.12`, is copied next to the bridge DLL, and loads only when a non-zip, non-plain-tar, non-gzip archive is opened.
- Existing tests in `tests/int/archive.int.test.ts` keep passing; only texts may change.
- Only the tar family (not xz) can be changed. 7z and `.gz`/`.bz2`/`.zst` can only be created. RAR and xz are read-only. So is every archive whose extension is not in the table.
- Every path written to disk from an entry name goes through `ArchivePath.SafeJoin`; every extracted file gets the archive's Mark of the Web.
- Messages: `Password-protected archives are not supported yet`, `Still reading the archive, try again in a moment`, `Not a supported archive: <path>`, `Use .tar.gz to pack several files`.
- Run `pnpm bridge` before integration tests; no running app may hold the DLL.
- The commit steps apply only once the user has asked for commits.

## Verified against SharpCompress 0.50.12

Checked in pwsh 7.7.1 with archives from Windows' `tar.exe` and hand-built ones:

- Reading works for solid and non-solid 7z, stored RAR4 and RAR5, bzip2, xz and zstd. Writing works for 7z (`tar.exe` reads it back), bzip2 and zstd.
- `XZStream` stops after the first stream **without an error**. The base stream is then at the end of that stream, so the reader must continue there (Task 2).
- bzip2 (`decompressConcatenated: true`) and zstd read multi-stream files. A truncated xz throws `IncompleteArchiveException`.
- `IArchive.ExtractAllEntries()` throws for a non-solid RAR: open its entries one by one. Use it for solid RAR and for 7z.
- `System.Formats.Tar` keeps mode, owner and hard links when `TarEntry` objects are copied to a new archive.

## Review focus

1. A multi-stream `.xz` (made by `pixz` or `cat`): all of it is read, not only the first part. (Task 2)
2. A tar made with `tar -C dir .`, whose names start with `./`: it lists like any other, without a `.` folder. (Task 2)
3. Deleting or renaming an archive in Explorer right after viewing something in it: works, no "file in use". (Task 3)
4. A truncated or corrupt archive while unpacking: an error, and no half-written file that looks complete. (Task 5)
5. Packing a folder into an archive inside that same folder: neither the archive nor its `.tmp` ends up in itself. (Task 6)

## Files

| File in `bridge/PwshCommander.Bridge/` | Responsibility |
|---|---|
| `ArchiveFormats.cs` (new) | Extensions, signatures, capabilities |
| `ArchiveReaders.cs` (new) | `ArchiveItem`, `IArchiveReader`, zip reader, opening by signature |
| `TarReaders.cs` (new) | Tar family and single-file readers, decompression streams |
| `SharpReaders.cs` (new) | 7z and RAR; the only reader file with SharpCompress archive types |
| `ArchiveCache.cs` (new) | Cached entry lists and decoded copies |
| `ArchiveHandles.cs` (new) | `IArchiveHandle`: `ZipHandle` (moved), `StagedHandle` |
| `Archive.cs` | `ArchivePath`, listing, `ArchiveOps` |

Page: `src/shared/archives.ts` (new) holds the extension list. Tests: `tests/int/archive-formats.int.test.ts`, `tests/int/archive-write.int.test.ts` and `tests/int/archiveFixtures.ts` (all new).

---

### Task 1: Format registry, path rules, SharpCompress

**Files:** create `ArchiveFormats.cs`; modify `Archive.cs` (`TrySplit`), the bridge `.csproj`; create `tests/int/archive-formats.int.test.ts`.

**Produces:**

```csharp
internal enum ArchiveKind { Zip, Tar, TarGz, TarBz2, TarXz, TarZst, SevenZip, Rar, Gz, Bz2, Xz, Zst }
internal sealed record ArchiveFormat(ArchiveKind Kind, string[] Extensions, bool CanCreate, bool CanChange, bool SingleFile);
public static class ArchiveFormats {            // public: the tests and Find read Extensions
    public static string[] Extensions { get; }  // every extension, longest first
    internal static ArchiveFormat? ByName(string fileName);    // ".tar.gz" wins over ".gz"
    internal static ArchiveFormat? BySignature(string file);   // reads the content
    internal static string BaseName(string fileName);          // "backup.tar.gz" -> "backup"
}
```

- [ ] **Step 1:** Write failing tests that call the bridge through `s.request('run', …)`: `Extensions` equals the spec's table; a path below a folder named `x.7z` is not an archive path; `C:\…\evil.jar\..` still fails to unpack (the existing #264 test).
- [ ] **Step 2:** Run `pnpm bridge && pnpm exec vitest run --config vitest.int.config.ts tests/int/archive`. Expected: the new tests fail.
- [ ] **Step 3:** Implement the registry. Signatures: zip `PK\3\4` or `PK\5\6`, 7z `37 7A BC AF 27 1C`, RAR `52 61 72 21 1A 07`, gzip `1F 8B`, bzip2 `BZh`, xz `FD 37 7A 58 5A 00`, zstd `28 B5 2F FD`, tar `ustar` at 257. A compressed file is a tar if its decoded start has `ustar` at 257, or if its name says so.
- [ ] **Step 4:** Extend `TrySplit` with the two rules under "Recognising paths" in the spec. Check known extensions first; do the parent check (`Directory.Exists`) only if none matched.
- [ ] **Step 5:** Add the package reference and copy only `SharpCompress.dll` to the output (`CopyLocalLockFileAssemblies` stays off, so that no pwsh assembly is shipped). Test that decoding a small zstd stream works in the main session, a `Start-ThreadJob`, the Lister pool and `Invoke-PcAdmin`, and that SharpCompress is **not** loaded after start.
- [ ] **Step 6:** Tests pass. Commit `feat(archive): recognise more archive formats`.

### Task 2: Readers and listing

**Files:** create `ArchiveReaders.cs`, `TarReaders.cs`, `SharpReaders.cs`, `ArchiveCache.cs` (entry lists), `tests/int/archiveFixtures.ts`; modify `Archive.cs`, `Lister.cs`, `src/shared/protocol.ts`.

**Produces:**

```csharp
internal enum ArchiveItemKind { File, Folder, HardLink, Skipped }   // Skipped: symlink, device
internal sealed record ArchiveItem(int Index, string Name, ArchiveItemKind Kind, long Size, DateTimeOffset Time,
    long Packed, uint? Crc, bool Encrypted, string? LinkTarget);    // Name uses '/'; Size and Packed -1 = unknown
internal interface IArchiveReader : IDisposable {
    ArchiveFormat Format { get; }
    bool Sequential { get; }                                        // entries are cheap only in archive order
    IReadOnlyList<ArchiveItem> ReadItems(CancellationToken ct);
    Stream Open(ArchiveItem item);                                  // HardLink: its target's content
    void ReadInOrder(IReadOnlySet<int> wanted, Action<ArchiveItem, Stream> visit, CancellationToken ct); // one pass
}
internal static class ArchiveReaders { public static IArchiveReader Open(string file); }   // by signature
internal static class ArchiveCache { public static IReadOnlyList<ArchiveItem> Items(string file); }
```

The listing reply gains `archiveFormat: string` and `archiveOps: { write: boolean }`. An unknown size is sent as `s: -1` with `d: false`.

Fixtures (`archiveFixtures.ts`): `writeTar(file, entries)` writes raw ustar headers, so any name, link or duplicate is possible; `writeRar4` and `writeRar5(file, entries)` write stored entries (method 0). `.gz` uses `node:zlib`. Small base64 constants, made once with `tar.exe`, hold `tar.xz`, `tar.bz2`, `tar.zst`, a solid 7z and an encrypted 7z. The encrypted one needs a tool with 7z encryption; if there is none, use a RAR4 fixture with the header's password flag set.

- [ ] **Step 1:** Write failing tests over all formats (`it.each`): the root lists `src/`; `src` lists `a.txt` (5 bytes) and `sub/`; `read` of `src\sub\b.txt` gives its text; `dirSize` is right; `archiveOps.write` is as in the table.
- [ ] **Step 2:** Add failing tests for special cases:
  - `./` names list without a `.` folder.
  - The last of two entries with the same name wins.
  - A two-stream `.xz` returns both parts.
  - A RAR named `.zip` opens.
  - A text file named `x.7z` gives `Not a supported archive`.
  - `x.txt.gz` shows one entry `x.txt`.
  - A replaced archive shows its new content.
  - An archive with encrypted content lists, and reading gives the password message.
- [ ] **Step 3:** Implement the readers. xz: after `XZStream` ends, skip zero padding and start another one while data is left. RAR: `Sequential` equals `IsSolid`; non-solid entries are opened individually. Map SharpCompress' `CryptographicException`, and encrypted entries in zip too, to the password message.
- [ ] **Step 4:** `ArchiveCache.Items` is keyed by path, length and write time and keeps the 8 last used archives. `Archive.List/Read/DirSize` use it. `Lister.List` on an existing file opens it by signature.
- [ ] **Step 5:** All archive tests pass, the zip ones included. Commit `feat(archive): browse 7z, RAR and tar archives`.

### Task 3: Viewing

**Files:** modify `ArchiveCache.cs`, `RangeRead.cs`, `Media.cs`, `Lister.cs` (`readRange`, `findBytes`, `read`), `Thumbs.cs`.

**Produces:** `ArchiveCache.Content(string file, ArchiveItem item, TimeSpan wait) : Stream` returns a seekable stream over the decoded copy and throws `ArchiveBusyException` (the "Still reading…" message) when `wait` runs out while decoding goes on.

- [ ] **Step 1:** Write failing tests for `tar.gz` and solid 7z: `readRange` at the end, then at the start, gives the right bytes; `findBytes` finds text; `media` of an image entry works; `media` refuses a `..` entry.
- [ ] **Step 2:** Failing test: right after a `readRange`, renaming and deleting the archive succeeds.
- [ ] **Step 3:** Failing test for slow archives: with `PWSHCMD_ARCHIVE_WAIT_MS=1` the first request gives the "Still reading" message, and repeating it succeeds.
- [ ] **Step 4:** Implement. Copies go to `%TEMP%\pwshCommander\view` and are opened with `DeleteOnClose`, so a crash leaves nothing. Remove them 20 s after the last use. Archives are opened with `FileShare.ReadWrite | FileShare.Delete`. Waits: `list` 110 s, `read` 50 s, `readRange` 25 s, `findBytes` 12 s, `media` 280 s. The next entry of the same archive continues on the open reader. Zip keeps its cursor.
- [ ] **Step 5:** Tests pass. Commit `feat(archive): view files in the new archive formats`.

### Task 4: Find and Explain

**Files:** modify `FindCmdlet.cs`, `Describe.cs`; tests in `find.int.test.ts`, `describe.int.test.ts`.

- [ ] **Step 1:** Write failing tests: `Find-PcItem -SearchArchive` finds a name and a text in `tar.gz`, 7z and RAR; `-Depth` applies; a `.jar` is not searched. `describe` of a 7z gives files, folders, unpacked size and the summary `7z archive`; describing an entry says `in a 7z archive`.
- [ ] **Step 2:** Implement. A text search uses `ReadInOrder` for sequential archives, so each is decoded once. Rows a format does not know (packed size, CRC) are left out.
- [ ] **Step 3:** Tests pass. Commit `feat(archive): search and explain the new archive formats`.

### Task 5: Unpacking

**Files:** modify `Archive.cs` (`Collect`, `Transfer`, `WriteToFs`, `RootItems`), `ArchiveCmdlets.cs` (`SubfolderName`); tests in `archive-formats.int.test.ts`.

**Consumes:** `ReadItems`, `ReadInOrder`. **Produces:** a decode counter `ArchiveReaders.Decodes` (int, read by tests through reflection).

- [ ] **Step 1:** Write failing tests over all formats: unpack; copy one entry out; `-Subfolder` puts `backup.tar.gz` into `backup\`; `Start-PcJob Unpack`; `Invoke-PcArchiveItem`; existing files are asked about.
- [ ] **Step 2:** Failing safety tests for tar, RAR4 and RAR5: `../x`, `C:/x`, `/x` and `a:s` are refused, no file appears outside, good sources are still unpacked, and the Mark of the Web is carried over.
- [ ] **Step 3:** Failing tests:
  - A hard link is unpacked as a copy, also when only the link is selected.
  - A symbolic link is skipped with a warning.
  - A truncated `tar.gz` fails and leaves no partial last file.
  - Unpacking the solid 7z raises `Decodes` by 1, a `tar.gz` by at most 2.
- [ ] **Step 4:** Implement. `Transfer` groups the items of one sequential archive over all its sources and extracts them in one `ReadInOrder`; errors are still reported per source. A file that fails while being written is deleted. Moving out of an archive that cannot be changed fails first, with a hint to copy.
- [ ] **Step 5:** Tests pass. Commit `feat(archive): unpack 7z, RAR and tar archives`.

### Task 6: Packing and changing

**Files:** create `ArchiveHandles.cs`, `tests/int/archive-write.int.test.ts`; modify `Archive.cs`, `ArchiveCmdlets.cs`.

**Produces:**

```csharp
internal interface IArchiveHandle : IDisposable {      // Dispose without Commit discards (zip: writes, as today)
    ArchiveItem? Find(string name);
    IReadOnlyList<ArchiveItem> Under(string inner);
    bool IsFolder(string inner);
    void Delete(ArchiveItem item);
    void Rename(ArchiveItem item, string newName);
    void Add(string name, DateTimeOffset time, Func<Stream>? open, object source);   // open null: a folder
    void Commit(Action<object, Exception> sourceFailed, CancellationToken ct);
}
```

- [ ] **Step 1:** Write failing tests: create each format marked "Create", list it and unpack it to equal bytes and times (whole seconds; bz2 and zst single files keep no time); `tar.exe` reads the tar.gz and 7z. Refused with the messages above: `.rar`, `.tar.xz`, `.xz`, an existing `.7z`, and two files into `.gz`.
- [ ] **Step 2:** Failing tests for `.tar`, `.tar.gz`, `.tar.bz2` and `.tar.zst`: add, replace (asked, and with `-Force`), move in, move out, rename a folder, new folder, delete. One command writes the archive once. Untouched entries keep mode, owner and links. The archive's Mark of the Web stays.
- [ ] **Step 3:** Failing tests for failures: Cancel in the overwrite question leaves the archive byte for byte, no `.tmp`, and the sources of a move in place; one locked source is reported and the rest is packed; packing a folder into an archive inside it contains neither the archive nor its `.tmp`; changing an opened `.jar` is refused.
- [ ] **Step 4:** Implement `StagedHandle`. It records changes and writes them in `Commit`: to `<name>.tmp`, then `File.Replace` (or `File.Move` for a new file). Tar entries are copied as `TarEntry`. If a source fails halfway or changes its length, report it, drop it and start the temporary file again. A source in a sequential archive is decoded to a temporary file first. Deleting an entry that a remaining hard link points to turns the first such link into the file.
- [ ] **Step 5:** `Transfer` deletes moved sources only after `Commit`. Ctrl+C cancels the token. `ZipHandle` keeps today's behaviour behind the interface.
- [ ] **Step 6:** Tests pass. Commit `feat(archive): pack tar and 7z archives, change tar archives`.

### Task 7: The page

**Files:** create `src/shared/archives.ts` and its test; modify `lib/ps.ts`, `lib/entries.ts`, `lib/shortcut.ts`, `lib/agentChanges.ts`, `store/actions.ts`, `store/operations.ts`, `store/panels.ts`, `store/listPopup.ts`, `store/types.ts`, `src/shared/keysfile.ts`, `src/shared/agentTools.ts`, `resources/keys.ps1`, `resources/agent/instructions.md`, `DEFAULT_KEYS`.

**Produces:**

```ts
export const ARCHIVE_EXTENSIONS: readonly string[]          // same values and order as ArchiveFormats.Extensions
export function isArchiveName(name: string): boolean        // the file itself
export function isArchivePath(path: string): boolean        // the file or below it (moved from ps.ts)
export function isInsideArchive(path: string): boolean      // only below it
export function archiveBaseName(name: string): string       // "backup.tar.gz" -> "backup"
```

- [ ] **Step 1:** Write failing unit tests for these functions, and an integration test that `ARCHIVE_EXTENSIONS` equals the bridge's list.
- [ ] **Step 2:** Failing test for the agent: renaming or deleting `C:\a\b.7z` itself uses the ordinary commands (delete goes to the Recycle Bin); only paths below it use the archive cmdlets. Today this is wrong for `.zip` too.
- [ ] **Step 3:** Failing store tests: in a panel with `archiveOps.write` false, F6, F7, F8, rename, paste and drop flash `<name> is read-only` and send no command, and F5 out of it works. The same for a destination in such a panel.
- [ ] **Step 4:** Implement. Replace every `/\.zip/` test. A destination is also an archive if it lies at or below either panel's `archive`.
- [ ] **Step 5:** Add the action `openArchive` ("Open as archive") on `Ctrl+PageDown`: it loads the item's own path; if the bridge refuses, it flashes the message and the panel stays. Enter on `.docx` or `.jar` is unchanged.
- [ ] **Step 6:** Texts: "zip archive" becomes "archive" where it covers all formats. The pack label is `Into archive (.zip, .7z, .tar, .tar.gz, .tar.bz2, .tar.zst)`.
- [ ] **Step 7:** `pnpm typecheck && pnpm lint && pnpm test` and the keys integration test pass. Commit `feat(archive): open, pack and unpack all formats from the panels`.

### Task 8: Documentation, notices and full checks

**Files:** modify `scripts/notices.ts`, `tests/notices.test.ts`, `tests/sbom.test.ts`, `resources/THIRD_PARTY_NOTICES.txt`, `src/renderer/src/About.tsx`, `docs/architecture/operations.md`, `keyboard.md`, `build-and-release.md`, `docs/plugins.md`, `README.md`, `SECURITY.md`.

- [ ] **Step 1:** Write a failing test: the notices contain SharpCompress in the version the `.csproj` pins.
- [ ] **Step 2:** Add SharpCompress (MIT, purl `pkg:nuget/SharpCompress@0.50.12`) to the notices, both SBOMs and `NOTICES`; read the version from the `.csproj`. Run `pnpm notices`.
- [ ] **Step 3:** Update the documents. `operations.md`'s "Zip archives" section becomes "Archives", with the format table, the staged write and the cache.
- [ ] **Step 4:** Run everything: `pnpm typecheck`, `pnpm lint`, `pnpm lint:ps`, `pnpm test`, `pnpm test:int`, `node scripts/notices.ts --check`, `cargo test` and `cargo clippy` as in CLAUDE.md. All pass.
- [ ] **Step 5:** Start the app and check by hand: open, view, unpack and pack one archive per format; open a `.docx` with Ctrl+PageDown. Back up the user's `%APPDATA%\pwshCommander` configuration first, since a dev run writes the real one.
- [ ] **Step 6:** Commit `docs(archive): document the archive formats`.
