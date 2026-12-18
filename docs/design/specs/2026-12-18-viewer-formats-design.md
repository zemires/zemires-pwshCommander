# F3 viewer: hex view, camera raw, more formats — design

## Intent

The F3 viewer shows text (highlighted), images, video and audio. Everything else is "Binary file. Use F4 or
Enter…" (`Viewer.tsx`), and camera raw files are not recognised at all. This design adds:

1. a **hex view** for any file, the default for binary content;
2. **camera raw** files (Fujifilm RAF first, then the other common formats): the embedded preview at once, a full
   decode on request, and an EXIF panel;
3. a few **cheap formats**: PDF, JPEG XL, rendered Markdown, CSV as a table, font preview.

It reuses what is there: the `read` op and `FileHead` (`Lister.Read`), the `media` op and its WIC decode with the
`%TEMP%\pwshCommander\decoded` cache (`Media.cs`), the `pcmedia:` protocol (`media.rs`), the viewer's find box
(`useTextFind`) and viewer windows (`ViewerContent`).

## Goals

- Hex view that opens a multi-GB file at once and scrolls through it smoothly, on disk, in zips, in content stores
  (`Azure:`, `S3:`, `Drop:`).
- A raw file shows something in well under a second, with no codec installed.
- PgUp/PgDn through a folder of raws feels like flipping through JPEGs.
- No new third-party code in the user's pwsh: raw containers are parsed by our own small, bounds-checked readers;
  full decoding is Windows' (WIC, the Microsoft Raw Image Extension).

## Non-goals

- Editing bytes (a hex *editor*), patching, saving.
- Our own raw demosaicing (no LibRaw/dcraw in the bridge), white balance or exposure controls, raw rendering
  settings, histograms of the raw data (a histogram of the shown preview is a possible later addition).
- Writing metadata (ratings, XMP sidecars).
- PSD, EXR, SQLite, Office documents: plugins can add viewers later; nothing here precludes it.

## 1. Hex view

### Modes

The viewer gets a mode: `text`, `hex`, or `media` (as today). Keys inside the viewer, as in Total Commander's
Lister:

| Key | Mode |
|---|---|
| `1` | Text (also for a binary file: NULs and control characters shown as `·`) |
| `3` | Hex |
| `Ctrl+Q` cycles | auto → text → hex |

Auto (the default) is what F3 does today, except that a binary `FileHead` opens in **hex** instead of the message.
Media files keep their media view; `3` switches a media file to hex too (useful for a corrupt JPEG), `Esc` back.
The mode is per viewer, not saved; the last explicit choice is kept while stepping with PgUp/PgDn.

### Layout

```
00000000  4D 5A 90 00 03 00 00 00  04 00 00 00 FF FF 00 00  MZ..............
00000010  B8 00 00 00 00 00 00 00  40 00 00 00 00 00 00 00  ........@.......
```

- Offset (8 hex digits, 16 past 4 GB), 16 bytes in two groups of 8, the bytes as Windows-1252 characters (`.` for
  control characters). Monospace: the terminal font (`terminalFontFamily`), the list font size.
- Virtualized fixed-height rows, like `Panel.tsx`: only the visible rows plus a margin are in the DOM.
- A byte cursor (cyan, as everywhere), moved with arrows, PgUp/PgDn (in hex mode they scroll; file stepping moves to
  `Ctrl+PgUp`/`Ctrl+PgDn` there), Home/End (line), Ctrl+Home/Ctrl+End (file). A click sets it.
- Status line: size, cursor offset in hex and decimal, the value at the cursor as u8/i8, u16/i16, u32/i32 (LE and
  BE), and a selection length when Shift extends one. `Ctrl+C` copies the selection as hex text
  (`Ctrl+Shift+C` as the characters).
- `Ctrl+G`: go to offset (`0x1F00`, `7936`, `+100`, `-0x10`, `50%`).

### Reading

A new background-lane op, `readRange`:

```ts
readRange: { args: { path: string; offset: number; length: number }; reply: { path: string; size: number; offset: number; data: string } }
```

- `data` is base64; `length` ≤ 256 KiB (checked in the bridge and in `guard.rs`). It goes in `RENDERER_OPS`
  (`sessions.rs`) with the default 30 s timeout.
- `Lister.ReadRange` resolves like `Read`: disk (`FileStream`, `FileShare.ReadWrite | Delete`, seek), zip entry
  (a stored entry seeks; a deflated one reads forward from the start — acceptable, zips are rarely huge; a cache of
  the last open entry stream lets forward scrolling continue), content store (`OpenRead` + skip, or ranged read when
  the stream can seek: Azure and S3 already read ranges, so their streams get `CanSeek`). Plugin drives (`-Read`)
  have no bytes: hex mode is not offered there.
- Renderer: a block cache of 64 KiB blocks (LRU, 64 blocks = 4 MiB), the visible blocks fetched on scroll, at most
  2 requests in flight, newest first; rows of a block not there yet show as `··`.
- The size comes from the first reply and is refreshed with F5 (the viewer's refresh), which drops the cache.

### Find

The existing find box (`useTextFind`) gets a hex variant in hex mode: the query is a byte pattern when it parses as
hex pairs (`4D 5A`, `4d5a`), else text (case-insensitive, Windows-1252 and UTF-16LE both tried). Search runs in the
bridge, not over the cache:

```ts
findBytes: { args: { path: string; pattern: string /* base64 */; from: number; back?: boolean }; reply: { offset: number | null } }
```

It streams through the file in 1 MiB windows (overlap = pattern length − 1), is stopped after 10 s (reply `null`
plus a flash "Not found in the first …"), and Enter/Shift+Enter, F3/Shift+F3 step as today. Matches are the
highlighted bytes at the cursor; there is no "all matches" count in hex mode.

### Viewer windows

`ViewerContent` gets `mode` and, for hex, no content (the window reads ranges itself through a new viewer-window
command `viewer_read_range`, limited to the window's own path like `viewerReload`; added to `build.rs` and
`capabilities/viewer.json`).

## 2. Camera raw

### Formats

Added to `media.ts` as `kind: 'image'` with a new flag `raw: true`:

| Container | Extensions | Preview location |
|---|---|---|
| Fujifilm RAF | `raf` | Header: big-endian u32 JPEG offset at 84, length at 88 |
| TIFF-based | `dng nef nrw cr2 arw srf sr2 orf rw2 pef srw 3fr iiq erf mos mef` | IFD0 / SubIFDs (tag 330) / EXIF-IFD entries with `JPEGInterchangeFormat` (513/514), or strips with compression 6/7; the largest wins |
| Canon CR3 | `cr3` | ISO BMFF: `uuid` box (Canon's) → `PRVW` (1620 px JPEG), else `THMB` |
| Canon CRW (old) | `crw` | CIFF heap, tag 0x2007 |
| Sigma | `x3f` | not parsed: full decode only |

Panasonic RW2 and Olympus ORF are TIFF-like with their own magic numbers (`IIU\0`, `IIRO`/`IIRS`), accepted by the
TIFF reader. Fujifilm's `.HIF` already works (HEIF via WIC).

### Preview first

The `media` op gets a third mode:

```ts
media: { args: { path: string; decode?: boolean; raw?: 'preview' | 'full' }; reply: { path: string; width?: number; height?: number; full?: boolean; fullAvailable?: boolean } }
```

- `preview`: `RawPreview.Extract(file)` (`RawPreview.cs`, new) finds the largest embedded JPEG, copies those bytes
  into `%TEMP%\pwshCommander\decoded\<hash of path, size, time>-preview.jpg` and returns it; no decoding. When the
  JPEG has no orientation of its own, the raw's EXIF orientation is applied by decoding and rotating it through the
  existing `Oriented` path (a PNG then, cached the same way). `fullAvailable` says whether WIC has a decoder for the
  extension (`BitmapDecoder` creation tried once per extension per process, cached).
- `full`: the existing `Decode` (WIC, longest side ≤ 8192, PNG), with a longer budget; the renderer shows a spinner
  over the preview meanwhile.
- No preview found (X3F, or a broken file): `full` is tried when available, else the error names the Raw Image
  Extension (below).

Renderer: the image shows at once from the preview; the bar shows the preview size ("Preview 1920×1280") and a
button / key `F` "Full resolution" when `fullAvailable`. The choice holds while stepping (PgUp/PgDn), so a user who
wants full decodes gets them for each file.

When WIC has no raw decoder: "Full resolution needs the Raw Image Extension from the Microsoft Store" with a link
(`openUrl` to `ms-windows-store://pdp/?ProductId=9NCTDW2W1BH8`; `openUrl` allows that scheme for this one id only).

### Parsing untrusted files

Raw files come from anywhere (downloads, cards, zips), so the readers are written defensively:

- Every offset and length is checked against the file size before use; IFD chains stop after 64 IFDs, 4096 entries
  each, 8 levels of SubIFDs, and on a loop (visited offsets); BMFF boxes are bounded by their parent.
- A candidate preview must start with `FF D8` and be ≤ 64 MiB; the reader never allocates more than that.
- Unit tests with tiny synthetic files per container (`bridge/PwshCommander.Bridge.Tests` or the integration
  tests: hand-built RAF/TIFF/CR3 headers wrapping a 1×1 JPEG), plus truncated and looping variants that must fail
  cleanly. Real camera samples are not committed (size, licences); a local script can run the reader over a folder.

### Prefetch

While a raw is shown, the store asks the `media` op for the next file's preview (in the panel's or list's order,
the PgDn direction) in the background, so PgDn shows a cached file. At most one prefetch; dropped when the viewer
closes.

### EXIF panel

`I` toggles an info panel on the right of the image (any image, not only raws):

```ts
imageInfo: { args: { path: string }; reply: { fields: { label: string; value: string }[] } }
```

`Media.Info` reads metadata through WIC's metadata query reader (`BitmapMetadata.GetQuery`) on the media thread,
for raws from the raw file itself (TIFF-based raws have EXIF in IFD0; RAF and CR3 through their embedded JPEG's
EXIF when WIC has no decoder). Fields, when present: camera make and model, lens, focal length (35 mm equivalent),
aperture, shutter, ISO, exposure compensation, flash, date taken, dimensions, GPS (as a link to a map opened with
`openUrl`), and for Fujifilm the film simulation from the MakerNote (`FUJIFILM` header, tag 0x1401, mapped to its
names: Provia, Velvia, Astia, Classic Chrome, Classic Neg., Nostalgic Neg., Eterna, Acros…). The panel is text
only and selectable.

## 3. More formats

| Format | How | Notes |
|---|---|---|
| PDF (`pdf`) | `kind: 'document'`: an `<iframe>` on the `pcmedia:` URL; WebView2's built-in PDF viewer | CSP: `frame-src` for `pcmedia` only; the viewer's find box hides (the PDF viewer has its own) |
| JPEG XL (`jxl`) | `decode: true` | Windows 11's JPEG XL Image Extension; same "needs extension" message as raws |
| Markdown (`md`, `markdown`) | `AgentMarkdown` (react-markdown + GFM, no raw HTML, images not loaded, links through `openUrl`) | `R` toggles rendered / source; rendered by default; find works on source only |
| CSV/TSV (`csv`, `tsv`) | A virtualized table; delimiter sniffed (`,` `;` tab), RFC 4180 quoting, first row as header | `R` toggles table / text; files over 1 MB stay text, as highlighting does |
| Fonts (`ttf`, `otf`, `woff`, `woff2`) | `@font-face` on the `pcmedia:` URL (CSP `font-src` for `pcmedia`) and a sample text in sizes 12–72 | Family name, version from the font's `name` table read in the bridge |

## Protocol and guards

- New bridge ops: `readRange`, `findBytes`, `imageInfo`; `media` gets `raw`. All renderer ops, added to
  `RENDERER_OPS`; `findBytes` with a 15 s request timeout.
- `guard.rs`: bounds for `offset`, `length` (≤ 256 KiB) and `pattern` (≤ 256 bytes).
- Viewer-window command `viewer_read_range` (own path only).
- CSP additions: `frame-src` and `font-src` for `pcmedia:`.
- `ViewerContent`: `mode`, and the raw state (preview or full).

## Plan (PRs)

1. **Hex view** (#164): `readRange`, renderer hex mode, keys, go to, status line, viewer windows. Binary files open
   in hex.
2. **Hex find** (#165): `findBytes`, the find box's byte patterns.
3. **Raw preview** (#166): `RawPreview.cs` (RAF, TIFF family, CR3, CRW), the `media` op's `raw`, the extensions,
   prefetch, tests with synthetic files.
4. **Full raw decode and EXIF** (#167): `fullAvailable`, the Full resolution button, the Store link, `imageInfo` and
   the panel, Fujifilm film simulation.
5. **PDF and JPEG XL** (#168).
6. **Markdown and CSV**, then fonts (#169).

CLAUDE.md's viewer sections and `docs/plugins.md` (none of this is plugin API) are updated with each PR.

## Open questions

- Hex mode's PgUp/PgDn scroll; file stepping moves to Ctrl+PgUp/PgDn there. Acceptable, or keep PgUp/PgDn for files
  everywhere and scroll with the wheel and arrows only?
- Should "Full resolution" be remembered across runs (a config value `viewerRawFull`) for users with fast machines?
- Prefetch the *previous* file too (PgUp), at the cost of a second background decode?
