# More archive formats (7z, RAR, tar family): design

Issue: [#181](https://github.com/zemires/zemires-pwshCommander/issues/181). Status: approved 2026-12-22.

## Intent

Archives open like folders today only for `.zip`. Total Commander users expect the same for 7z, RAR and tar. This change puts one archive abstraction in the bridge and adds those formats behind it, so that listing, viewing, searching, packing and unpacking work the same way for each.

Decided by the product owner: the scope (phase 1 and the core of phase 2 of the issue), SharpCompress as the engine, changing existing archives for the tar family only, passwords later, and files opened with `openArchive` read-only. Everything marked *(call)* is the author's proposal.

## Goals

| Format | Extensions | Browse, view, find, unpack | Create | Change (add, delete, rename, new folder) |
|---|---|---|---|---|
| zip | `.zip` | yes | yes | yes (as today) |
| tar | `.tar` | yes | yes | yes |
| tar + gzip | `.tar.gz` `.tgz` | yes | yes | yes |
| tar + bzip2 | `.tar.bz2` `.tbz2` `.tbz` | yes | yes | yes |
| tar + zstd | `.tar.zst` `.tzst` | yes | yes | yes |
| tar + xz | `.tar.xz` `.txz` | yes | no | no |
| 7z | `.7z` | yes | yes, non-solid | no |
| RAR 4 and 5 | `.rar` | yes | no | no |
| single file | `.gz` `.bz2` `.zst` | yes, as one entry | yes, exactly one file | no |
| single file | `.xz` | yes, as one entry | no | no |

- xz cannot be written because SharpCompress has no xz encoder. That also rules out changing a `.tar.xz`.
- **Open as archive**: a new action `openArchive`, by default on Ctrl+PageDown as in TC, opens any file whose content is one of these formats, whatever its extension (docx, jar, nupkg, apk). Enter on such a file still starts its Windows application.

## Non-goals (follow-ups on the issue)

Passwords, multi-volume archives, compression level and other pack options, test archive, smart unpack, F4 inside archives, cab/iso and other formats, a plugin API for formats, solid 7z, Brotli (`.br` has no signature to detect), archives nested in archives.

## Must not happen

- An entry written outside the destination, in any format.
- A tar or 7z damaged or lost because writing it failed or was cancelled.
- A slower listing of ordinary folders, or a slower app start.
- Different behaviour depending on what else is installed on the PC.

## Approaches considered

1. **Ship SharpCompress (chosen).** Managed, MIT, no dependencies on .NET 8. It behaves the same everywhere and gives streams, so progress, overwrite questions and single-entry reads fit the existing code. Cost: one shipped DLL, no xz writing, no solid 7z.
2. **SharpCompress plus an installed 7-Zip.** Adds solid 7z, xz writing and rare formats, but behaviour differs per PC and every write path exists twice.
3. **Windows' `tar.exe` (libarchive).** No dependency, but an external process gives weak progress, overwrite questions and entry reads, and its abilities depend on the Windows build.

## Design

### Engines

- Zip stays on `System.IO.Compression`. Its behaviour does not change.
- Tar containers use .NET's `System.Formats.Tar`, not SharpCompress *(call)*: copying its `TarEntry` objects keeps permissions, owners and links when an archive is rewritten.
- SharpCompress provides 7z, RAR, and the bzip2, xz and zstd streams. Gzip uses .NET.
- Pin SharpCompress **0.50.12** *(call)*. 1.0.0 exists, but its package description no longer lists 7z writing. The first implementation step verifies every read and write claim in the table against the pinned version. If one fails, stop and report it instead of changing the scope.
- SharpCompress is loaded only when a format needs it. The implementation must check that it loads from the bridge's folder in the main session, the Lister pool, thread jobs and the admin helper.

### Format abstraction (bridge)

An internal `IArchiveFormat` per format: its extensions, signature, capabilities, and how to open an archive for reading and, where supported, for writing. Reading exposes an entry list (name, folder or file or link, size, time, packed size and CRC when known, encrypted) and entry content.

Each opened archive says whether entries can be opened in any order (zip, non-solid RAR, plain tar) or only cheaply in archive order (compressed tar, solid 7z and RAR). `ArchiveOps`, `Lister`, `RangeRead`, `Media`, `Find-PcItem` and `Describe` use the abstraction instead of `ZipArchive`. `ContentDescribers` keeps `ZipArchive`, since it reads Office files, which are always zip.

### Recognising paths

`ArchivePath.TrySplit` stays the one place that decides whether a path goes into an archive:

1. The first existing file with a known extension, compound extensions included, is the archive.
2. Otherwise, if the path's parent is not an existing folder, the first existing **file** that the path continues past is the archive. This makes paths inside an opened `app.jar` work, and costs an ordinary path one check.

When an archive is opened, the signature decides the format, so a RAR named `.zip` still opens. A file with a known extension and unknown content gives "Not a supported archive".

`Lister.List` on a path that is itself a file opens it as an archive if its signature matches. `Expand-PcArchive` and `Find-PcItem -SearchArchive` accept only known extensions, as today. `RootItems` keeps refusing other files, so the fix from [#264](https://github.com/zemires/zemires-pwshCommander/pull/264) stands.

### Listing and reading

- The entry list is cached per archive (path, length and write time), for the few archives used last. Without it, each folder step in a `.tar.gz` would decompress the whole file.
- Entries of archives that are read in order, and of single-file archives, are viewed through a decoded copy in the temporary folder *(call)*. It gives the viewer a known size and free jumps without a protocol change. Copies are deleted after a short idle time and when the session ends. When stepping to a later entry, the open reader continues instead of starting over. Zip keeps today's cursor.
- Slow archives *(call)*: the app limits each request (`request_timeout` in `session.rs`: `list` 120 s, `read` 60 s, `readRange` 30 s, `findBytes` 15 s). Shortly before its limit, the bridge answers "Still reading the archive, try again in a moment" and keeps building the entry list or the decoded copy in the background, so trying again succeeds.
- The listing shows an unknown size for a `.gz`, `.bz2`, `.xz` or `.zst` file that does not state it reliably. F3 decodes the content and so knows it.

### Unpacking

- All selected entries of one archive are extracted in a single pass, in archive order. Unpacking a solid 7z must not decode it once per file. A compressed tar has no index, so it may be decoded twice: once for the entry list (unless cached) and once to extract. Checking all names first outranks saving that pass *(call)*.
- Every target goes through `SafeJoin`, and a source with an unsafe entry is refused before any of it is written. Files get the archive's Mark of the Web, and existing files go through `OverwritePolicy`. All of this holds for every format.
- In the new formats, no link or device entry is ever created on disk *(call)*. A hard link stands for a real file, so it is unpacked, viewed and searched as a copy of its target's content; the target is looked up only inside the archive. Symbolic links and devices are skipped with a warning.
- `-Subfolder` names the folder without the whole extension: `backup.tar.gz` → `backup\`.

### Packing and changing

- The typed name's extension chooses the format: `Compress-PcArchive … -DestinationPath D:\x\backup.tar.zst`. No parameter is added. The pack dialog proposes `.zip` as today, and its label lists the other extensions.
- An unknown extension stays a zip, as today. `.rar`, `.xz` and `.tar.xz` fail with a message naming what can be created. A single-file format with several files or a folder fails with "Use .tar.gz to pack several files".
- Packing into an existing tar adds to it, as for zip. Packing into an existing 7z or single-file archive fails with a message; it is never replaced silently.
- Creating or changing a tar or 7z writes `<name>.tmp` next to it and swaps it in at the end. All changes of one command are one rewrite. The archive's own Mark of the Web is kept.
- What counts as failure *(call)*: a source that cannot be read is reported and the rest is still packed, as for zip. A source that fails halfway leaves no partial entry. Ctrl+C, Cancel in the overwrite question, or an error writing the archive discards the whole rewrite: the original stays untouched, or no new archive appears. This differs from zip, where Cancel keeps what was already written.
- Moving into such an archive deletes the sources only after the swap succeeded.
- Zip keeps its present in-place writing, so the swap guarantee covers the new formats only *(call)*. Bringing zip to the same level is a follow-up.
- Files opened with `openArchive` whose extension is not in the table are read-only: rewriting a docx, jar or apk in place can break its signature or structure.
- Unsupported changes fail before anything is written. Moving out of a read-only archive is refused with a hint to copy instead.

### Passwords

An encrypted archive or entry gives "Password-protected archives are not supported yet", also for zip. If only the content is encrypted, the listing still works.

### Page

- The listing keeps provider `"Archive"` and gains `archiveFormat` and `archiveOps` (`write`). The page uses it to refuse F6, F7, F8, rename, paste and drops in read-only archives with a message, before typing a command.
- One shared list of extensions in TypeScript replaces the `.zip` patterns (`ps.isArchivePath`, `entries.ts`, `shortcut.ts`, Enter, unpack). A test keeps it equal to the bridge's list.
- For files opened with `openArchive`, a path is also inside an archive when it lies below the `archive` of either panel.
- Texts that say "zip archive" say "archive" where they apply to all formats. The agent's tool descriptions and instructions name the new formats.

### Shipping and documentation

- The SharpCompress licence goes into `THIRD_PARTY_NOTICES.txt`, both SBOMs and About's `NOTICES`. A test compares the notices' version with the csproj.
- Update `docs/architecture/operations.md`, `keyboard.md`, `build-and-release.md`, `docs/plugins.md` (action id), README and SECURITY.md.

## Tests

- Per format: list, read, range read, find, unpack and, where supported, create and change, in integration tests. Fixtures are generated in the test; RAR and xz, which we cannot create, use small committed files.
- For every format that can hold such names: entries with `..`, rooted, drive-qualified and `:stream` names are refused, and the Mark of the Web is carried over.
- A solid 7z or RAR is decoded once when unpacked, a compressed tar at most twice (counted, not timed). A failed and a cancelled tar rewrite leave the original byte for byte.
- A tar rewrite keeps permissions and links of untouched entries. Encrypted archives give the message.
- The existing zip tests pass unchanged, apart from texts.

## Left to the builder

Class and file layout, cache sizes, how one pass is fed to `Transfer`, and the exact wording of messages.
