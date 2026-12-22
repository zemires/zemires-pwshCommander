// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Integration test (pnpm test:int): the shipped Media plugin: Get-MediaInfo by Windows (WIC) and ffprobe,
// Get-MediaTool and the hint when ffmpeg is missing (#232); Convert-MediaItem on the bridge's Convert-PcImage (#233).
// The ffprobe and ffmpeg cases need ffmpeg on PATH and are skipped without.
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { crc32 } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir, waitFor } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'
import type { BridgeEvent, DecorateEvent, DialogEvent, DialogPreview, Listing, OverwriteAnswer, PcDialogValues, PcKeysDef, PluginInfo, ProgressBar } from '../../src/shared/protocol'

const hasFfmpeg = ((): boolean => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

/** Waits until check() is true (5 s at most). */
async function waitUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !check(); i++) await new Promise((r) => setTimeout(r, 100))
}

/** The properties of Media.Info the tests compare, as JSON (Duration in seconds). */
const FIELDS =
  'Name, Kind, Format, Width, Height, @{ n = "Seconds"; e = { $_.Duration.TotalSeconds } }, FrameRate, VideoCodec, AudioCodec, AudioChannels, Rotation, HasAlpha, HasExif, HasGps, Orientation, Frames, Engine'

describe('plugins', () => {
  usePluginSession()

  describe('Media (shipped)', () => {
    let copy = ''
    let base = ''
    /** What the first reload gave: the keys and the plugins (for the agent tests, #241). */
    let loaded: { def: PcKeysDef; plugins: PluginInfo[] }
    const none = { dir: root, provider: 'FileSystem', selected: [], cursor: null }
    const info = async (paths: string[]): Promise<Record<string, unknown>[]> =>
      JSON.parse(await evaluate(`Get-MediaInfo ${paths.map(q).join(', ')} | Select-Object ${FIELDS} | ConvertTo-Json -Compress -AsArray`))

    const MEDIA = ['Resolution', 'Duration', 'Codec', 'FPS']

    /** Lists a folder and waits for the decorate event that answers it; the media columns' cells by file name. */
    const mediaCells = async (path: string): Promise<{ l: Listing; cells: Record<string, Record<string, string>> }> => {
      const events: DecorateEvent[] = []
      const on = (e: BridgeEvent): void => void (e.t === 'decorate' && events.push(e))
      s.on('event', on)
      try {
        const l = await s.request('list', { path })
        const cells: Record<string, Record<string, string>> = {}
        if (!l.decorate) return { l, cells }
        const deadline = Date.now() + 20000
        let e: DecorateEvent | undefined
        while (!(e = events.find((x) => x.ids.includes(l.decorate!))) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
        expect(e).toBeTruthy()
        for (const name of MEDIA) {
          if (e!.columns[name]) cells[name] = Object.fromEntries(e!.columns[name].map(([i, t]) => [l.items[i].n, t]))
        }
        return { l, cells }
      } finally {
        s.off('event', on)
      }
    }

    beforeAll(async () => {
      base = join(root, 'media')
      mkdirSync(base, { recursive: true })
      copy = join(userDir, 'Media')
      cpSync(resolve(testsDir, '../resources/plugins/Media'), copy, { recursive: true })
      // Presets of the user's own: a file of the test's, not %APPDATA%'s (#239).
      await evaluate(`Set-Variable -Name MediaPresetFile -Scope Global -Value ${q(join(root, 'media-presets.psd1'))}`)
      loaded = await reload()
      const { def, plugins } = loaded
      expect(plugins.find((p) => p.name === 'Media')).toMatchObject({ status: 'ok', source: 'user' })
      expect(def.errors.filter((e) => e.includes('Media'))).toEqual([])
      expect(def.commands.find((c) => c.name === 'media-info')).toMatchObject({ title: 'Media info', scope: { provider: ['FileSystem'] } })
      expect(def.commands.find((c) => c.name === 'media-install-ffmpeg')).toMatchObject({ title: 'Install ffmpeg (winget)' })

      // A 4×3 PNG with alpha and a JPEG with EXIF orientation 6 (90° clockwise) and a GPS block, written by WIC.
      const script = [
        'Add-Type -AssemblyName PresentationCore, WindowsBase',
        '$px = [byte[]]::new(48); for ($i = 0; $i -lt 48; $i += 4) { $px[$i] = 200; $px[$i + 3] = 128 }',
        '$src = [Windows.Media.Imaging.BitmapSource]::Create(4, 3, 96, 96, [Windows.Media.PixelFormats]::Bgra32, $null, $px, 16)',
        '$png = [Windows.Media.Imaging.PngBitmapEncoder]::new(); $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($src))',
        `$f = [IO.File]::Create(${q(join(base, 'alpha.png'))}); $png.Save($f); $f.Dispose()`,
        "$md = [Windows.Media.Imaging.BitmapMetadata]::new('jpg'); $md.SetQuery('/app1/ifd/{ushort=274}', [uint16]6); $md.SetQuery('/app1/ifd/gps/{ushort=1}', 'N')",
        '$rgb = [Windows.Media.Imaging.FormatConvertedBitmap]::new($src, [Windows.Media.PixelFormats]::Bgr24, $null, 0)',
        '$jpg = [Windows.Media.Imaging.JpegBitmapEncoder]::new(); $jpg.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($rgb, $null, $md, $null))',
        `$f = [IO.File]::Create(${q(join(base, 'photo.jpg'))}); $jpg.Save($f); $f.Dispose()`,
      ].join('; ')
      expect(await evaluate(`try { ${script}; 'ok' } catch { $_.Exception.Message }`)).toBe('ok')
      writeFileSync(join(base, 'notes.txt'), 'not media')
    }, 60000)

    afterAll(async () => {
      rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      await reload()
    }, 30000)

    it('Get-MediaInfo reads images with Windows: size, alpha, EXIF orientation as rotation, GPS', async () => {
      const [png, jpg] = await info([join(base, 'alpha.png'), join(base, 'photo.jpg')])
      expect(png).toMatchObject({ Name: 'alpha.png', Kind: 'image', Format: 'PNG', Width: 4, Height: 3, HasAlpha: true, HasExif: false, HasGps: false, Rotation: 0, Frames: 1, Engine: 'WIC' })
      expect(jpg).toMatchObject({ Name: 'photo.jpg', Kind: 'image', Format: 'JPEG', Width: 4, Height: 3, HasAlpha: false, HasExif: true, HasGps: true, Orientation: 6, Rotation: 90, Engine: 'WIC' })
      // From the pipeline (FileInfo), and a folder gives its media files only.
      expect(await evaluate(`(Get-Item ${q(join(base, 'alpha.png'))} | Get-MediaInfo).Name`)).toBe('alpha.png')
      expect(await evaluate(`(Get-MediaInfo ${q(base)} | Where-Object Kind -eq image).Name -join ','`)).toBe('alpha.png,photo.jpg')
    }, 30000)

    it('Get-MediaInfo: errors per file, the rest go on; without paths, the selection', async () => {
      const out = await evaluate(`$r = Get-MediaInfo ${q(join(base, 'notes.txt'))}, ${q(join(base, 'nope.png'))}, ${q(join(base, 'alpha.png'))} 2>&1; $e = @($r | Where-Object { $_ -is [Management.Automation.ErrorRecord] }); "$(($r | Where-Object Name).Name)|$($e.Count)|$($e[0])|$($e[1])"`)
      const [name, count, first, second] = out.split('|')
      expect(name).toBe('alpha.png')
      expect(count).toBe('2')
      expect(first).toMatch(/^Not a media file: .*notes\.txt$/)
      expect(second).toMatch(/^Not found: .*nope\.png$/)
      expect(await evaluate(`"$(Get-MediaInfo -LiteralPath 'HKCU:\\Software' 2>&1)"`)).toMatch(/files on disk/)

      s.setSelection({ dir: base, provider: 'FileSystem', selected: [join(base, 'photo.jpg'), join(base, 'alpha.png')], cursor: null }, none)
      expect(await evaluate('(Get-MediaInfo).Name -join ","')).toBe('photo.jpg,alpha.png')
      s.setSelection({ dir: base, provider: 'FileSystem', selected: [], cursor: null }, none)
    }, 30000)

    it('without ffmpeg: Get-MediaTool says so, video is an error with the winget line', async () => {
      const empty = join(root, 'no-ffmpeg')
      mkdirSync(empty, { recursive: true })
      writeFileSync(join(base, 'clip.mp4'), 'not really a video')
      // PATH without ffmpeg and a LOCALAPPDATA without winget's folders, for this check only.
      const out = await evaluate(
        [
          '$p = $env:PATH; $l = $env:LOCALAPPDATA',
          `try { $env:PATH = "$env:SystemRoot\\System32"; $env:LOCALAPPDATA = ${q(empty)}`,
          '$t = Get-MediaTool -Refresh',
          `$e = @(Get-MediaInfo ${q(join(base, 'clip.mp4'))} 2>&1)`,
          '"$($t.Available)|$($t.FfmpegPath)|$($t.Install)|$($e[0])"',
          '} finally { $env:PATH = $p; $env:LOCALAPPDATA = $l; $null = Get-MediaTool -Refresh }',
        ].join('; '),
      )
      const [available, path, install, error] = out.split('|')
      expect(available).toBe('False')
      expect(path).toBe('')
      expect(install).toBe('winget install --id Gyan.FFmpeg --exact --source winget')
      expect(error).toMatch(/^clip\.mp4: ffmpeg .* is not installed\. Install it with: winget install --id Gyan\.FFmpeg/)
      rmSync(join(base, 'clip.mp4'))
    }, 30000)

    it.skipIf(!hasFfmpeg)('Get-MediaTool finds ffmpeg, its version and encoders', async () => {
      const tool = JSON.parse(await evaluate('Get-MediaTool -Refresh | Select-Object Available, Version, FfmpegPath, FfprobePath, @{ n = "Aac"; e = { "aac" -in $_.Encoders } } | ConvertTo-Json -Compress'))
      expect(tool).toMatchObject({ Available: true, Aac: true })
      expect(tool.Version).toBeTruthy()
      expect(tool.FfprobePath).toMatch(/ffprobe\.exe$/i)
    }, 30000)

    it.skipIf(!hasFfmpeg)('Get-MediaInfo reads video and audio with ffprobe: codecs, frame rate, duration, rotation', async () => {
      const ff = (...args: string[]): void => void execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: base })
      ff('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', 'clip.mp4')
      // Turned 90° counter-clockwise in its display matrix: 270° clockwise to show it upright.
      ff('-display_rotation', '90', '-i', 'clip.mp4', '-c', 'copy', 'turned.mp4')
      ff('-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:a', 'flac', 'tone.flac')
      const [clip, turned, tone] = await info([join(base, 'clip.mp4'), join(base, 'turned.mp4'), join(base, 'tone.flac')])
      expect(clip).toMatchObject({ Kind: 'video', Format: 'MP4', Width: 320, Height: 240, Seconds: 1, FrameRate: 25, VideoCodec: 'mpeg4', AudioCodec: 'aac', AudioChannels: 1, Rotation: 0, Engine: 'ffprobe' })
      expect(turned).toMatchObject({ Kind: 'video', Rotation: 270 })
      expect(tone).toMatchObject({ Kind: 'audio', Format: 'FLAC', Seconds: 2, AudioCodec: 'flac', VideoCodec: null, Width: null })
    }, 60000)

    describe('online-only files (#268)', () => {
      // FILE_ATTRIBUTE_OFFLINE stands for a placeholder: NTFS keeps it on any file, while the recall attributes come
      // only from a provider (CloudFiles.NeedsDownload covers them below). The files are readable, so a value shown
      // for one means that its content was read.
      const OFFLINE = 0x1000
      let dir = ''
      const setAttributes = async (name: string, attributes: number): Promise<void> =>
        void (await evaluate(`[IO.File]::SetAttributes(${q(join(dir, name))}, [IO.FileAttributes]${attributes})`))
      const cached = (name: string): Promise<string> =>
        evaluate(`@((Get-MediaColumnCache).Keys | Where-Object { $_ -like ${q(join(dir, name) + '|*')} }).Count`)

      beforeAll(async () => {
        dir = join(root, 'online-only')
        mkdirSync(dir, { recursive: true })
        for (const n of ['local.png', 'cloud.png', 'forced.png']) copyFileSync(join(base, 'alpha.png'), join(dir, n))
        for (const n of ['cloud.png', 'forced.png']) await setAttributes(n, OFFLINE)
      }, 30000)

      it('CloudFiles.NeedsDownload: any recall attribute, also on a pinned file not downloaded yet', async () => {
        const needs = (a: number): Promise<string> => evaluate(`[PwshCommander.Bridge.CloudFiles]::NeedsDownload(${a})`)
        for (const a of [0x400020, 0x40020, 0x1020, 0x100020, 0x480020]) expect(await needs(a), a.toString(16)).toBe('True')
        for (const a of [0x20, 0x80020, 0x80]) expect(await needs(a), a.toString(16)).toBe('False')
      }, 30000)

      it('the columns read nothing of them, and show the value once the file is local', async () => {
        expect((await mediaCells(dir)).cells).toEqual({ Resolution: { 'local.png': '4×3' } })
        expect(await cached('cloud.png')).toBe('0')
        await setAttributes('cloud.png', 0x20)
        expect((await mediaCells(dir)).cells).toEqual({ Resolution: { 'local.png': '4×3', 'cloud.png': '4×3' } })
      }, 60000)

      it('Get-MediaInfo skips them with a warning; -Force reads them and fills the column cache', async () => {
        const run = (args: string): Promise<string> =>
          evaluate(`$r = @(Get-MediaInfo ${args} 3>&1); "$(@($r | Where-Object Kind).Name -join ',')|$(@($r | Where-Object { $_ -is [Management.Automation.WarningRecord] }) -join ';')"`)
        const forced = q(join(dir, 'forced.png'))
        expect(await run(`${forced}, ${q(join(dir, 'local.png'))}`)).toBe('local.png|Skipped 1 online-only file (use -Force to download it).')
        expect(await cached('forced.png')).toBe('0')
        expect(await evaluate(`$w = $null; Get-Item ${forced}, ${forced} | Get-MediaInfo -WarningVariable w -WarningAction SilentlyContinue; "$w"`)).toBe('Skipped 2 online-only files (use -Force to download them).')
        expect(await run(`${forced} -Force`)).toBe('forced.png|')
        expect(await cached('forced.png')).toBe('1')
        // Without paths, -Force goes with the selection.
        s.setSelection({ dir, provider: 'FileSystem', selected: [join(dir, 'forced.png')], cursor: null }, none)
        expect(await run('-Force')).toBe('forced.png|')
        s.setSelection({ dir, provider: 'FileSystem', selected: [], cursor: null }, none)
      }, 60000)

      it('gives them their type\'s icon, not the one in the file', async () => {
        // An icon file (one PNG frame) looks like its picture; online-only it looks like any .ico.
        const png = readFileSync(join(base, 'alpha.png'))
        const head = Buffer.alloc(22)
        head.writeUInt16LE(1, 2)
        head.writeUInt16LE(1, 4)
        head.set([4, 3, 0, 0], 6)
        head.writeUInt16LE(1, 10)
        head.writeUInt16LE(32, 12)
        head.writeUInt32LE(png.length, 14)
        head.writeUInt32LE(22, 18)
        writeFileSync(join(dir, 'own.ico'), Buffer.concat([head, png]))
        const path = join(dir, 'own.ico')
        const icons = async (): Promise<Record<string, string>> =>
          (await s.request('icons', { items: [{ key: 'own', path, kind: 'path' }, { key: '.ico', path, kind: 'ext' }] })) as Record<string, string>
        await setAttributes('own.ico', OFFLINE)
        const online = await icons()
        expect(online.own).toBe(online['.ico'])
        await setAttributes('own.ico', 0x20)
        expect((await icons()).own).not.toBe(online['.ico'])
      }, 30000)

      it('Read-MediaImage and Get-MediaProbe refuse them without -Force', async () => {
        const forced = q(join(dir, 'forced.png'))
        expect(await evaluate(`try { Read-MediaImage ${forced} } catch { "$_" }`)).toMatch(/online-only/)
        expect(await evaluate(`try { Get-MediaProbe ${forced} $null } catch { "$_" }`)).toMatch(/online-only/)
        expect(await evaluate(`(Read-MediaImage ${forced} -Force).Width`)).toBe('4')
      }, 30000)

      it.skipIf(!hasFfmpeg)('ffprobe does not run on them for the columns; commands on the file itself read it', async () => {
        // A folder of its own: the kinds a folder holds are remembered for 2 seconds.
        dir = join(root, 'online-only-audio')
        mkdirSync(dir, { recursive: true })
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:a', 'flac', 'tone.flac'], { cwd: dir })
        await setAttributes('tone.flac', OFFLINE)
        expect((await mediaCells(dir)).cells.Duration ?? {}).toEqual({})
        expect(await cached('tone.flac')).toBe('0')
        expect((await s.request('describe', { path: join(dir, 'tone.flac'), maxBytes: 65536 })).facts.summary).toMatch(/^Audio, flac, 0:02/)
        expect(await evaluate(`(Convert-MediaItem ${q(join(dir, 'tone.flac'))} -Format wav -WhatIf).Status`)).toBe('WhatIf')
        await setAttributes('tone.flac', 0x20)
        expect((await mediaCells(dir)).cells.Duration).toEqual({ 'tone.flac': '0:02' })
      }, 60000)
    })

    describe('TypeScript is not video (.ts, .mts)', () => {
      const SOURCE = "import { defineConfig } from 'vitest/config'\n".repeat(60)
      const folder = (name: string): string => {
        const d = join(root, name)
        mkdirSync(d, { recursive: true })
        return d
      }
      /** Transport stream packets: the sync byte 0x47 every `size` bytes, from `lead` on. */
      const packets = (size: number, lead: number): Buffer => {
        const b = Buffer.alloc(size * 8, 0xff)
        for (let i = lead; i < b.length; i += size) b[i] = 0x47
        return b
      }
      const shown = (l: Listing): string[] => (l.columns ?? []).map((c) => c.name).filter((n) => MEDIA.includes(n))

      it('Test-MediaTransportStream: packets of 188 or 192 bytes, also cut mid-packet; not source, short or missing files', async () => {
        const d = folder('ts-check')
        const files: [string, Buffer | string, string][] = [
          ['dvb.ts', packets(188, 0), 'True'],
          ['camera.mts', packets(192, 4), 'True'],
          ['cut.ts', packets(188, 100), 'True'],
          ['source.ts', SOURCE, 'False'],
          ['short.ts', 'G', 'False'],
          ['empty.ts', '', 'False'],
        ]
        for (const [name, content, expected] of files) {
          writeFileSync(join(d, name), content)
          expect(await evaluate(`Test-MediaTransportStream ${q(join(d, name))}`), name).toBe(expected)
        }
        expect(await evaluate(`Test-MediaTransportStream ${q(join(d, 'missing.ts'))}`)).toBe('False')
      }, 30000)

      it('a folder of source files gets no media columns, one with a transport stream does', async () => {
        const code = folder('ts-code')
        for (const n of ['vite.config.ts', 'index.mts']) writeFileSync(join(code, n), SOURCE)
        const l = await s.request('list', { path: code })
        expect(shown(l)).toEqual([])
        expect(l.tags ?? []).not.toContain('media-video')

        const mixed = folder('ts-mixed')
        writeFileSync(join(mixed, 'a.ts'), SOURCE)
        writeFileSync(join(mixed, 'z.ts'), packets(188, 0))
        expect(shown(await s.request('list', { path: mixed }))).toEqual(MEDIA)
      }, 30000)

      it('an online-only .ts is not read, so it brings no columns', async () => {
        const d = folder('ts-cloud')
        const file = join(d, 'cloud.ts')
        writeFileSync(file, packets(188, 0))
        await evaluate(`[IO.File]::SetAttributes(${q(file)}, [IO.FileAttributes]0x1000)`)
        expect(await evaluate(`Test-MediaTransportStream ${q(file)}`)).toBe('False')
        expect(shown(await s.request('list', { path: d }))).toEqual([])
      }, 30000)

      it.skipIf(!hasFfmpeg)('next to a real .ts, which has its values, ffprobe does not run on source files', async () => {
        const d = folder('ts-real')
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-t', '2', '-c:v', 'libx264', 'clip.ts'], { cwd: d })
        writeFileSync(join(d, 'code.ts'), SOURCE)
        expect((await mediaCells(d)).cells.Resolution).toEqual({ 'clip.ts': '320×240' })
        // Files the cache does not know yet, with a stand-in for ffprobe's start that counts.
        writeFileSync(join(d, 'new.ts'), SOURCE)
        writeFileSync(join(d, 'new.mp4'), 'x')
        const started = (name: string): Promise<string> =>
          evaluate(`& { $seen = @{ N = 0 }; function Start-MediaProbe { $seen.N++; throw 'counted' }; try { $null = Get-MediaColumnInfo ${q(d)} ${name} } catch { }; $seen.N }`)
        expect(await started('new.mp4')).toBe('1')
        expect(await started('new.ts')).toBe('0')
      }, 60000)
    })

    /** Answers the app's overwrite questions while run() runs. */
    async function answering<T>(answer: OverwriteAnswer, run: () => Promise<T>): Promise<{ result: T; asked: string[] }> {
      const asked: string[] = []
      const on = (e: BridgeEvent): void => {
        if (e.t !== 'overwrite') return
        asked.push(e.target)
        void s.request('overwrite', { ask: e.ask, answer })
      }
      s.on('event', on)
      try {
        return { result: await run(), asked }
      } finally {
        s.off('event', on)
      }
    }

    describe('Convert-MediaItem and Convert-PcImage (#233)', () => {
      let src = ''
      let k = 0
      /** A fresh, empty output folder. */
      const out = (): string => {
        const d = join(root, `converted-${++k}`)
        mkdirSync(d, { recursive: true })
        return d
      }
      /** Convert-PcImage's or Convert-MediaItem's result rows (-PassThru), as JSON. */
      const rows = async (command: string): Promise<Record<string, unknown>[]> =>
        JSON.parse(await evaluate(`${command} | Select-Object Status, Name, Width, Height, SourceWidth, SourceHeight, Engine, Note | ConvertTo-Json -Compress -AsArray`))

      beforeAll(async () => {
        // A 40×30 photo (EXIF orientation 6, GPS, a camera maker, an old date) and a 40×30 PNG with transparency.
        src = join(root, 'convert-src')
        mkdirSync(src, { recursive: true })
        const script = [
          'Add-Type -AssemblyName PresentationCore, WindowsBase',
          '$px = [byte[]]::new(40 * 30 * 4); for ($i = 0; $i -lt $px.Length; $i += 4) { $px[$i] = 200; $px[$i + 1] = ($i / 4) % 40 * 6; $px[$i + 3] = 100 }',
          '$bmp = [Windows.Media.Imaging.BitmapSource]::Create(40, 30, 96, 96, [Windows.Media.PixelFormats]::Bgra32, $null, $px, 160)',
          '$png = [Windows.Media.Imaging.PngBitmapEncoder]::new(); $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bmp))',
          `$f = [IO.File]::Create(${q(join(src, 'clear.png'))}); $png.Save($f); $f.Dispose()`,
          "$md = [Windows.Media.Imaging.BitmapMetadata]::new('jpg'); $md.SetQuery('/app1/ifd/{ushort=274}', [uint16]6); $md.SetQuery('/app1/ifd/gps/{ushort=1}', 'N'); $md.SetQuery('/app1/ifd/{ushort=271}', 'Maker')",
          '$rgb = [Windows.Media.Imaging.FormatConvertedBitmap]::new($bmp, [Windows.Media.PixelFormats]::Bgr24, $null, 0)',
          '$jpg = [Windows.Media.Imaging.JpegBitmapEncoder]::new(); $jpg.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($rgb, $null, $md, $null))',
          `$f = [IO.File]::Create(${q(join(src, 'photo.jpg'))}); $jpg.Save($f); $f.Dispose()`,
          `(Get-Item ${q(join(src, 'photo.jpg'))}).LastWriteTime = [datetime]'2020-01-02T03:04:05'`,
        ].join('; ')
        expect(await evaluate(`try { ${script}; 'ok' } catch { $_.Exception.Message }`)).toBe('ok')
      }, 30000)

      it('ImageGeometry.Plan: scale, longest side, fit, cover, stretch, no upscale', async () => {
        const plan = async (...a: (number | string | boolean)[]): Promise<string> =>
          evaluate(`$p = [PwshCommander.Bridge.ImageGeometry]::Plan(${a.map((x) => (typeof x === 'string' ? q(x) : typeof x === 'boolean' ? `$${x}` : x)).join(', ')}); "$($p.Item1)x$($p.Item2) $($p.Item3)x$($p.Item4)"`)
        // width, height, scale %, max side, box width, box height, fit, upscale
        expect(await plan(400, 300, 50, 0, 0, 0, 'Contain', false)).toBe('200x150 200x150')
        expect(await plan(400, 300, 0, 100, 0, 0, 'Contain', false)).toBe('100x75 100x75')
        expect(await plan(400, 300, 0, 0, 100, 100, 'Contain', false)).toBe('100x75 100x75')
        expect(await plan(400, 300, 0, 0, 0, 60, 'Contain', false)).toBe('80x60 80x60')
        expect(await plan(400, 300, 0, 0, 100, 100, 'Cover', false)).toBe('133x100 100x100')
        expect(await plan(400, 300, 0, 0, 100, 100, 'Stretch', false)).toBe('100x100 100x100')
        expect(await plan(400, 300, 200, 0, 0, 0, 'Contain', false)).toBe('400x300 400x300')
        expect(await plan(400, 300, 200, 0, 0, 0, 'Contain', true)).toBe('800x600 800x600')
        expect(await plan(400, 300, 0, 0, 800, 800, 'Cover', false)).toBe('400x300 400x300')
      })

      it('converts next to each image by default, not into the other panel: upright, resized, EXIF and GPS kept in JPEG, dates kept; a summary line', async () => {
        const here = out()
        const dst = out()
        cpSync(join(src, 'photo.jpg'), join(here, 'photo.jpg'), { preserveTimestamps: true })
        s.setSelection({ dir: here, provider: 'FileSystem', selected: [join(here, 'photo.jpg')], cursor: null }, { dir: dst, provider: 'FileSystem', selected: [], cursor: null })
        const said = await evaluate("Convert-MediaItem -Format jpg -MaxSide 20 -NamePattern '[N]_20' *>&1")
        expect(said).toMatch(/^Converted 1 image to JPEG \(.* -> .*\)\.$/m)
        expect(readdirSync(dst)).toEqual([])
        // 40×30 turned upright is 30×40; longest side 20: 15×20.
        const [jpg] = await info([join(here, 'photo_20.jpg')])
        expect(jpg).toMatchObject({ Width: 15, Height: 20, Orientation: 1, Rotation: 0, HasExif: true, HasGps: true })
        expect(await evaluate(`(Get-Item ${q(join(here, 'photo_20.jpg'))}).LastWriteTime.ToString('s')`)).toBe('2020-01-02T03:04:05')
        // -StripMetadata: none; PNG: none either, and said so.
        const [stripped] = await rows(`Convert-MediaItem ${q(join(src, 'photo.jpg'))} -Format jpg -Destination ${q(dst)} -NamePattern '[N]_bare' -StripMetadata -PassThru`)
        expect(stripped).toMatchObject({ Status: 'Converted', Name: 'photo_bare.jpg', Width: 30, Height: 40, Note: '' })
        expect((await info([join(dst, 'photo_bare.jpg')]))[0]).toMatchObject({ HasExif: false, HasGps: false })
        const [png] = await rows(`Convert-MediaItem ${q(join(src, 'photo.jpg'))} -Format png -Destination ${q(dst)} -PassThru`)
        expect(png).toMatchObject({ Name: 'photo.png', Width: 30, Height: 40, Note: 'PNG holds no EXIF: metadata left out' })
        s.setSelection(none, none)
      }, 30000)

      it('draws transparency on the background for JPEG; -WhatIf lists in order and writes nothing', async () => {
        const dst = out()
        const [jpg] = await rows(`Convert-MediaItem ${q(join(src, 'clear.png'))} -Format jpeg -Background Black -Destination ${q(dst)} -PassThru`)
        expect(jpg).toMatchObject({ Status: 'Converted', Name: 'clear.jpg', Width: 40, Height: 30, Engine: 'WIC', Note: 'transparency drawn on Black' })
        expect((await info([join(dst, 'clear.jpg')]))[0]).toMatchObject({ HasAlpha: false })

        const plan = await rows(`Convert-MediaItem ${q(join(src, 'photo.jpg'))}, ${q(join(src, 'clear.png'))} -Format tif -Width 20 -Height 20 -Fit Cover -Destination ${q(dst)} -WhatIf`)
        expect(plan).toEqual([
          { Status: 'WhatIf', Name: 'photo.tif', Width: 20, Height: 20, SourceWidth: 30, SourceHeight: 40, Engine: 'WIC', Note: '' },
          { Status: 'WhatIf', Name: 'clear.tif', Width: 20, Height: 20, SourceWidth: 40, SourceHeight: 30, Engine: 'WIC', Note: '' },
        ])
        expect(await evaluate(`Test-Path ${q(join(dst, 'photo.tif'))}`)).toBe('False')
      }, 30000)

      it('asks about an existing target (skip keeps it), -Force overwrites; never the source itself', async () => {
        const dst = out()
        writeFileSync(join(dst, 'photo.png'), 'old')
        const skipped = await answering('skip', () => rows(`Convert-MediaItem ${q(join(src, 'photo.jpg'))} -Format png -Destination ${q(dst)} -PassThru`))
        expect(skipped.asked).toEqual([join(dst, 'photo.png')])
        expect(skipped.result).toMatchObject([{ Status: 'Skipped', Name: 'photo.png' }])
        expect(await evaluate(`Get-Content -Raw ${q(join(dst, 'photo.png'))}`)).toBe('old')
        const forced = await answering('cancel', () => rows(`Convert-MediaItem ${q(join(src, 'photo.jpg'))} -Format png -Destination ${q(dst)} -Force -PassThru`))
        expect(forced.asked).toEqual([])
        expect(forced.result).toMatchObject([{ Status: 'Converted', Name: 'photo.png' }])

        expect(await evaluate(`"$(Convert-MediaItem ${q(join(src, 'photo.jpg'))} -Format jpg -Destination ${q(src)} 2>&1)"`)).toMatch(/^Would replace the image itself: /)
        expect(await evaluate(`try { Convert-PcImage ${q(join(src, 'photo.jpg'))} -Format Png -Scale 50 -MaxSide 10 } catch { $_.Exception.Message }`)).toMatch(/Give one of -Scale, -MaxSide, or -Width\/-Height\./)
        writeFileSync(join(dst, 'clip.mp4'), 'x')
        expect(await evaluate(`"$(Convert-MediaItem ${q(join(dst, 'clip.mp4'))} -Format jpg 2>&1)"`)).toBe('Not an image: clip.mp4 (video and audio go to mp4, mkv, webm, mov, mp3, m4a, opus, flac or wav; video also to an animated gif or webp).')
      }, 30000)

      it('WebP and AVIF need ffmpeg: without it, the winget hint', async () => {
        const empty = join(root, 'no-ffmpeg-2')
        mkdirSync(empty, { recursive: true })
        const said = await evaluate(
          [
            '$p = $env:PATH; $l = $env:LOCALAPPDATA',
            `try { $env:PATH = "$env:SystemRoot\\System32"; $env:LOCALAPPDATA = ${q(empty)}; $null = Get-MediaTool -Refresh`,
            `try { Convert-MediaItem ${q(join(src, 'photo.jpg'))} -Format webp -Destination ${q(out())} } catch { $_.Exception.Message }`,
            '} finally { $env:PATH = $p; $env:LOCALAPPDATA = $l; $null = Get-MediaTool -Refresh }',
          ].join('; '),
        )
        expect(said).toMatch(/^ffmpeg .* is not installed\. Install it with: winget install --id Gyan\.FFmpeg/)
      }, 30000)

      it.skipIf(!hasFfmpeg)('writes WebP and AVIF with ffmpeg, transparency kept', async () => {
        const dst = out()
        const webp = await rows(`Convert-MediaItem ${q(join(src, 'clear.png'))}, ${q(join(src, 'photo.jpg'))} -Format webp -Quality 70 -Scale 50% -Destination ${q(dst)} -PassThru`)
        expect(webp).toMatchObject([
          { Status: 'Converted', Name: 'clear.webp', Width: 20, Height: 15, Engine: 'ffmpeg' },
          { Status: 'Converted', Name: 'photo.webp', Width: 15, Height: 20, Engine: 'ffmpeg', Note: 'metadata not written (ffmpeg)' },
        ])
        const [avif] = await rows(`Convert-MediaItem ${q(join(src, 'clear.png'))} -Format avif -Destination ${q(dst)} -PassThru`)
        expect(avif).toMatchObject({ Status: 'Converted', Name: 'clear.avif', Width: 40, Height: 30, Engine: 'ffmpeg' })
        const probe = (file: string, entries: string): string =>
          execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'csv=p=0', join(dst, file)], { encoding: 'utf8' }).trim()
        expect(probe('clear.webp', 'stream=codec_name,width,height')).toBe('webp,20,15')
        // AVIF keeps transparency as a second (alpha) plane.
        expect(probe('clear.avif', 'stream=codec_name').split(/\r?\n/)).toEqual(['av1', 'av1'])
      }, 60000)
    })

    describe('Resize-MediaItem and Compress-MediaItem (#234)', () => {
      let src = ''
      let k = 0
      const out = (): string => {
        const d = join(root, `reduced-${++k}`)
        mkdirSync(d, { recursive: true })
        return d
      }
      const rows = async (command: string): Promise<Record<string, unknown>[]> =>
        JSON.parse(await evaluate(`${command} | Select-Object Status, Name, Format, Width, Height, SourceLength, Length, Note | ConvertTo-Json -Compress -AsArray`))

      beforeAll(async () => {
        // A noisy 400×300 JPEG at quality 98 (much to gain), a flat 400×300 PNG, and a BMP.
        src = join(root, 'reduce-src')
        mkdirSync(src, { recursive: true })
        const script = [
          'Add-Type -AssemblyName PresentationCore, WindowsBase',
          '$r = [Random]::new(7); $px = [byte[]]::new(400 * 300 * 3); $r.NextBytes($px)',
          '$noisy = [Windows.Media.Imaging.BitmapSource]::Create(400, 300, 96, 96, [Windows.Media.PixelFormats]::Bgr24, $null, $px, 1200)',
          '$jpg = [Windows.Media.Imaging.JpegBitmapEncoder]::new(); $jpg.QualityLevel = 98; $jpg.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($noisy))',
          `$f = [IO.File]::Create(${q(join(src, 'noisy.jpg'))}); $jpg.Save($f); $f.Dispose()`,
          '$flat = [byte[]]::new(400 * 300 * 3); for ($i = 0; $i -lt $flat.Length; $i++) { $flat[$i] = [byte]([Math]::Floor($i / 3600) % 2 * 200) }',
          '$bmp = [Windows.Media.Imaging.BitmapSource]::Create(400, 300, 96, 96, [Windows.Media.PixelFormats]::Bgr24, $null, $flat, 1200)',
          '$png = [Windows.Media.Imaging.PngBitmapEncoder]::new(); $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bmp))',
          `$f = [IO.File]::Create(${q(join(src, 'flat.png'))}); $png.Save($f); $f.Dispose()`,
          '$b = [Windows.Media.Imaging.BmpBitmapEncoder]::new(); $b.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bmp))',
          `$f = [IO.File]::Create(${q(join(src, 'plain.bmp'))}); $b.Save($f); $f.Dispose()`,
        ].join('; ')
        expect(await evaluate(`try { ${script}; 'ok' } catch { $_.Exception.Message }`)).toBe('ok')
      }, 30000)

      it('puts Resize ▸ and Reduce size ▸ in the item menu, for images, and the same in the palette', async () => {
        const { def } = await reload()
        const sub = (menu: string): unknown[] =>
          def.menu.filter((m) => m.menu === menu).map((m) => ({ title: m.title, action: m.action }))
        expect(sub('Resize')).toEqual([
          { title: '50 %', action: 'media-resize-50' },
          { title: '25 %', action: 'media-resize-25' },
          { title: 'Max 1920', action: 'media-resize-1920' },
          { title: 'Max 1280', action: 'media-resize-1280' },
          { title: '1080p', action: 'media-resize-1080p' },
          { title: '720p', action: 'media-resize-720p' },
          { title: 'Custom…', action: 'media-resize-custom' },
        ])
        expect(sub('Reduce size').map((m) => (m as { title: string }).title)).toEqual(['Light (q85)', 'Medium (q75)', 'Strong (q60)', 'Custom…'])
        const first = def.menu.find((m) => m.menu === 'Resize')
        expect(first).toMatchObject({ scope: { provider: ['FileSystem'] } })
        expect(first?.ext).toEqual(expect.arrayContaining(['jpg', 'png', 'webp', 'heic']))
        expect(first?.ext).not.toContain('mp4')
        // One block after Delete, from its own separator: Convert… (#236), then Resize, then Reduce size, then Rotate (#242).
        const titles = def.menu.map((m) => `${m.menu ?? ''}:${m.title ?? '-'}`)
        expect(titles.slice(titles.indexOf(':Delete'), titles.indexOf(':Convert…') + 1)).toEqual([':Delete', ':-', ':Convert…'])
        expect(titles.indexOf('Resize:50 %')).toBe(titles.indexOf(':Convert…') + 1)
        expect(titles.indexOf('Reduce size:Light (q85)')).toBe(titles.indexOf('Resize:Custom…') + 1)
        expect(titles.indexOf('Reduce size:Custom…') + 1).toBe(titles.indexOf('Rotate:90° right'))
        expect(def.commands.find((c) => c.name === 'media-resize-1920')).toMatchObject({ title: 'Resize: longest side 1920', script: 'Resize-MediaItem $selPaths -MaxSide 1920' })
        expect(def.commands.find((c) => c.name === 'media-reduce-medium')).toMatchObject({ script: 'Compress-MediaItem $selPaths -Quality 75' })
      }, 30000)

      it('Resize-MediaItem keeps each format and names by size; next to each image; errors for what it cannot', async () => {
        const here = out()
        const dst = out()
        for (const n of ['noisy.jpg', 'flat.png']) cpSync(join(src, n), join(here, n))
        s.setSelection({ dir: here, provider: 'FileSystem', selected: [join(here, 'noisy.jpg'), join(here, 'flat.png')], cursor: null }, { dir: dst, provider: 'FileSystem', selected: [], cursor: null })
        const said = await evaluate('Resize-MediaItem -MaxSide 200 *>&1')
        expect(said).toMatch(/^Resized 2 images \(.* -> .*\)\.$/m)
        expect(readdirSync(here).sort()).toEqual(['flat.png', 'flat_200.png', 'noisy.jpg', 'noisy_200.jpg'])
        expect(readdirSync(dst)).toEqual([])
        s.setSelection(none, none)
        const scaled = await rows(`Resize-MediaItem ${q(join(src, 'noisy.jpg'))}, ${q(join(src, 'flat.png'))} -Scale 25% -Destination ${q(dst)} -PassThru`)
        expect(scaled).toMatchObject([
          { Status: 'Converted', Name: 'noisy_25pct.jpg', Format: 'Jpeg', Width: 100, Height: 75 },
          { Status: 'Converted', Name: 'flat_25pct.png', Format: 'Png', Width: 100, Height: 75 },
        ])
        // 1080p: inside 1920×1080, never larger.
        const [p] = await rows(`Resize-MediaItem ${q(join(src, 'noisy.jpg'))} -Width 1920 -Height 1080 -NamePattern '[N]_1080p' -Destination ${q(dst)} -PassThru`)
        expect(p).toMatchObject({ Name: 'noisy_1080p.jpg', Width: 400, Height: 300 })
        const [box] = await rows(`Resize-MediaItem ${q(join(src, 'noisy.jpg'))} -Width 100 -Height 100 -Destination ${q(dst)} -WhatIf`)
        expect(box).toMatchObject({ Status: 'WhatIf', Name: 'noisy_100x100.jpg', Width: 100, Height: 75 })

        expect(await evaluate(`try { Resize-MediaItem ${q(join(src, 'noisy.jpg'))} -Destination ${q(dst)} } catch { $_.Exception.Message }`)).toBe(
          'Give the new size: one of -Scale, -MaxSide, or -Width/-Height.',
        )
        expect(await evaluate(`try { Resize-MediaItem ${q(join(src, 'noisy.jpg'))} -Scale half } catch { $_.Exception.Message }`)).toBe('Not a scale: half (a percent such as 50 or 50%).')
        // Audio is not resized (video is, #238).
        writeFileSync(join(dst, 'song.mp3'), 'x')
        expect(await evaluate(`"$(Resize-MediaItem ${q(join(dst, 'song.mp3'))} -Scale 50 -Destination ${q(dst)} 2>&1)"`)).toBe('Not an image or a video: song.mp3.')
      }, 60000)

      it('Compress-MediaItem: JPEG at a quality, BMP and GIF are errors with a way out', async () => {
        const dst = out()
        const [jpg] = await rows(`Compress-MediaItem ${q(join(src, 'noisy.jpg'))} -Destination ${q(dst)} -PassThru`)
        expect(jpg).toMatchObject({ Status: 'Converted', Name: 'noisy_q75.jpg', Width: 400, Height: 300 })
        expect(jpg.Length as number).toBeLessThan(jpg.SourceLength as number)
        // Not smaller: not written, and the summary says so.
        const said = await evaluate(`Compress-MediaItem ${q(join(dst, 'noisy_q75.jpg'))} -Quality 100 -Destination ${q(dst)} *>&1`)
        expect(said).toBe('Not written: 1 (not smaller than the original: noisy_q75_q100.jpg).')
        expect(readdirSync(dst)).toEqual(['noisy_q75.jpg'])
        expect(await evaluate(`"$(Compress-MediaItem ${q(join(src, 'plain.bmp'))} -Destination ${q(dst)} 2>&1)"`)).toBe(
          'plain.bmp: BMP is uncompressed: Convert-MediaItem -Format png makes it far smaller, losslessly.',
        )
        expect(await evaluate(`try { Compress-MediaItem ${q(join(src, 'noisy.jpg'))} -Quality 50 -TargetSize 1MB } catch { $_.Exception.Message }`)).toBe('Give one of -Quality, -TargetSize or -Crf.')
        expect(await evaluate(`try { Convert-PcImage ${q(join(src, 'flat.png'))} -Format Png -TargetSize 1000 } catch { $_.Exception.Message }`)).toBe('-TargetSize works for JPEG, WebP and AVIF.')
      }, 60000)

      it.skipIf(!hasFfmpeg)('Compress-MediaItem: -TargetSize, PNG optimised losslessly or to a palette', async () => {
        const dst = out()
        const [fit] = await rows(`Compress-MediaItem ${q(join(src, 'noisy.jpg'))} -TargetSize 40KB -Destination ${q(dst)} -PassThru`)
        expect(fit).toMatchObject({ Status: 'Converted', Name: 'noisy_40KB.jpg' })
        expect(fit.Length as number).toBeLessThanOrEqual(40 * 1024)
        expect(fit.Note).toMatch(/^quality \d+ for 40 KB$/)
        const [opt] = await rows(`Compress-MediaItem ${q(join(src, 'flat.png'))} -Destination ${q(dst)} -PassThru`)
        expect(opt).toMatchObject({ Name: 'flat_opt.png', Format: 'Png', Width: 400, Height: 300 })
        expect(['Converted', 'Larger']).toContain(opt.Status)
        // A truecolour noisy PNG: 16 colours, dithered, is far smaller.
        await rows(`Convert-MediaItem ${q(join(src, 'noisy.jpg'))} -Format png -Destination ${q(dst)} -PassThru`)
        const [pal] = await rows(`Compress-MediaItem ${q(join(dst, 'noisy.png'))} -Palette 16 -Destination ${q(dst)} -PassThru`)
        expect(pal).toMatchObject({ Status: 'Converted', Name: 'noisy_16c.png', Format: 'Png', Width: 400, Height: 300 })
        expect(pal.Length as number).toBeLessThan((pal.SourceLength as number) / 2)
        const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', join(dst, 'noisy_16c.png')], { encoding: 'utf8' }).trim()
        expect(probe).toBe('png,pal8')
      }, 60000)
    })

    describe.skipIf(!hasFfmpeg)('Convert-MediaItem for video and audio, Invoke-PcFfmpeg (#237)', () => {
      let src = ''
      let k = 0
      const out = (): string => {
        const d = join(root, `av-${++k}`)
        mkdirSync(d, { recursive: true })
        return d
      }
      const rows = async (command: string): Promise<Record<string, unknown>[]> =>
        JSON.parse(await evaluate(`${command} | Select-Object Status, Name, Note, Command, @{ n = 'Seconds'; e = { $_.Duration.TotalSeconds } } | ConvertTo-Json -Compress -AsArray`))
      const probe = (file: string, entries: string): string =>
        execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim()
      const pctmp = (dir: string): string[] => readdirSync(dir).filter((n) => n.includes('.pctmp'))

      beforeAll(() => {
        src = join(root, 'av-src')
        mkdirSync(src, { recursive: true })
        const ff = (...args: string[]): void => void execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: src })
        ff('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-metadata', 'title=Clip', 'clip.mp4')
        ff('-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '3', '-c:a', 'flac', 'tone.flac')
        // Long enough to see progress and to stop: 30 s of 640×360, re-encoded below with a slow preset.
        ff('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-t', '30', '-c:v', 'mpeg4', '-q:v', '5', 'long.mp4')
        utimesSync(join(src, 'clip.mp4'), new Date('2021-03-04T05:06:07Z'), new Date('2021-03-04T05:06:07Z'))
      }, 60000)

      it('ConvertTo-MediaTime reads seconds, m:ss and h:mm:ss', async () => {
        expect(await evaluate("(ConvertTo-MediaTime '90' x).TotalSeconds, (ConvertTo-MediaTime '1:30' x).TotalSeconds, (ConvertTo-MediaTime '1:02:03.5' x).TotalSeconds -join ' '")).toBe('90 90 3723.5')
        expect(await evaluate("try { ConvertTo-MediaTime 'soon' Start } catch { $_.Exception.Message }")).toBe('Not a time for -Start: soon (seconds, m:ss or h:mm:ss).')
      })

      it('-WhatIf plans: remux when the container takes the streams, else encode; the ffmpeg command', async () => {
        const dst = out()
        const [mkv, webm, mp3] = await rows(
          `@(${q(join(src, 'clip.mp4'))} | Convert-MediaItem -Format mkv -Destination ${q(dst)} -WhatIf; Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format webm -Destination ${q(dst)} -WhatIf; Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format mp3 -Destination ${q(dst)} -WhatIf)`,
        )
        expect(mkv).toMatchObject({ Status: 'WhatIf', Name: 'clip.mkv', Note: 'remux, no re-encode', Seconds: 4 })
        expect(mkv.Command).toMatch(/-map 0:0 -c:v copy -map 0:1 -c:a:0 copy .*-map_metadata 0 -map_chapters 0 .*clip\.mkv'?$/)
        expect(webm).toMatchObject({ Name: 'clip.webm', Note: 'video vp9 (libvpx-vp9 crf 32), audio opus 128k' })
        expect(mp3).toMatchObject({ Name: 'clip.mp3', Note: 'audio mp3 VBR ~190k' })
        expect(readdirSync(dst)).toEqual([])
      }, 30000)

      it('remuxes, encodes resized at another frame rate and cut, extracts audio; dates kept', async () => {
        const dst = out()
        const [mkv] = await rows(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format mkv -Destination ${q(dst)} -PassThru`)
        expect(mkv).toMatchObject({ Status: 'Converted', Note: 'remux, no re-encode' })
        expect(probe(join(dst, 'clip.mkv'), 'stream=codec_name').split(/\r?\n/)).toEqual(['h264', 'aac'])
        expect(probe(join(dst, 'clip.mkv'), 'format_tags=title')).toBe('Clip')
        expect(statSync(join(dst, 'clip.mkv')).mtime.toISOString()).toBe('2021-03-04T05:06:07.000Z')

        // 30 → 24 fps is uneven: a warning.
        const said = await evaluate(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format webm -MaxSide 160 -Fps 24 -Start 1 -End 3 -Destination ${q(dst)} -PassThru 3>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.WarningRecord]) { "warn: $_" } else { "note: $($_.Note)" } }`)
        expect(said).toMatch(/^warn: clip\.mp4: 30 to 24 fps is not an even ratio; frames are dropped unevenly/m)
        expect(said).toMatch(/^note: video vp9 \(libvpx-vp9 crf 32\), 160x120, 24 fps, audio opus 128k$/m)
        const [webm] = await info([join(dst, 'clip.webm')])
        expect(webm).toMatchObject({ Width: 160, Height: 120, FrameRate: 24, VideoCodec: 'vp9', AudioCodec: 'opus' })
        expect(Math.abs((webm.Seconds as number) - 2)).toBeLessThan(0.1)

        const [mp3] = await rows(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format mp3 -AudioBitrate 96k -Destination ${q(dst)} -PassThru`)
        expect(mp3).toMatchObject({ Status: 'Converted', Note: 'audio mp3 96k' })
        expect(probe(join(dst, 'clip.mp3'), 'stream=codec_name')).toBe('mp3')
        const [wav] = await rows(`Convert-MediaItem ${q(join(src, 'tone.flac'))} -Format wav -Destination ${q(dst)} -PassThru`)
        expect(wav).toMatchObject({ Status: 'Converted', Note: 'audio pcm_s16le' })
        expect(pctmp(dst)).toEqual([])
      }, 60000)

      it('asks about an existing target, -Force overwrites; errors for what cannot be done', async () => {
        const dst = out()
        writeFileSync(join(dst, 'clip.mkv'), 'old')
        const skipped = await answering('skip', () => rows(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format mkv -Destination ${q(dst)} -PassThru`))
        expect(skipped.asked).toEqual([join(dst, 'clip.mkv')])
        expect(skipped.result).toMatchObject([{ Status: 'Skipped' }])
        expect(await evaluate(`Get-Content -Raw ${q(join(dst, 'clip.mkv'))}`)).toBe('old')
        const forced = await rows(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format mkv -Destination ${q(dst)} -Force -PassThru`)
        expect(forced).toMatchObject([{ Status: 'Converted' }])

        const error = async (command: string): Promise<string> => evaluate(`"$(${command} 2>&1)"`)
        expect(await error(`Convert-MediaItem ${q(join(src, 'tone.flac'))} -Format mp4 -Destination ${q(dst)}`)).toBe('tone.flac: No video (an audio format takes it: mp3, m4a, opus, flac, wav).')
        expect(await error(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format webm -VideoCodec h264 -Destination ${q(dst)}`)).toBe('clip.mp4: h264 video does not go into webm (mkv takes any).')
        expect(await error(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format mp4 -VideoCodec copy -MaxSide 100 -Destination ${q(dst)}`)).toBe('clip.mp4: -VideoCodec copy cannot resize or change the frame rate.')
        expect(await error(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format mkv -Start 9 -Destination ${q(dst)}`)).toMatch(/^clip\.mp4: It is only 00:00:04.* long \(-Start 9\)\.$/)
        expect(await error(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format jpg -Destination ${q(dst)}`)).toMatch(/^Not an image: clip\.mp4 /)
        expect(await evaluate(`try { Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format mp4 -Quality 50 } catch { $_.Exception.Message }`)).toBe('-Quality is for images (video: -Crf).')
        expect(await evaluate(`try { Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Format png -Crf 20 } catch { $_.Exception.Message }`)).toBe('-Crf is for video and audio formats.')
      }, 60000)

      it('shows progress (percent, speed, time left) and a summary line', async () => {
        const dst = out()
        const bars: ProgressBar[] = []
        const on = (e: BridgeEvent): void => {
          if (e.t === 'progress') bars.push(...e.bars.filter((b) => b.activity === 'Converting to MP4'))
        }
        s.on('event', on)
        let said = ''
        try {
          said = await evaluate(`Convert-MediaItem ${q(join(src, 'long.mp4'))} -Format mp4 -VideoCodec h264 -Speed slow -MaxSide 480 -Destination ${q(dst)} 6>&1`)
        } finally {
          s.off('event', on)
        }
        expect(said).toMatch(/^Converted 1 file to MP4 in .*av-\d+ \(.* -> .*\) in \d+:\d\d\.$/m)
        expect(said).toMatch(/^ {2}long\.mp4: video h264 \(libx264 crf 23\), 480x270$/m)
        const running = bars.filter((b) => b.percent > 0 && b.percent < 100)
        expect(running.length).toBeGreaterThan(0)
        expect(running.at(-1)?.status).toMatch(/^long\.mp4: \d+%, [\d.]+× speed, \d+:\d\d left$/)
      }, 120000)

      it('Ctrl+C stops ffmpeg and leaves no partial file', async () => {
        const dst = out()
        const started = new Promise<void>((res) => {
          const on = (e: BridgeEvent): void => {
            if (e.t !== 'progress' || !e.bars.some((b) => b.activity === 'Converting to MKV' && b.percent > 0)) return
            s.off('event', on)
            res()
          }
          s.on('event', on)
        })
        const run = s.request('run', { kind: 'typed', script: `Convert-MediaItem ${q(join(src, 'long.mp4'))} -Format mkv -VideoCodec av1 -Speed slow -Destination ${q(dst)}` })
        await started
        s.write('\x03')
        expect((await run)?.success).toBe(false)
        await waitUntil(() => pctmp(dst).length === 0)
        expect(readdirSync(dst)).toEqual([])
        expect(await evaluate("@(Get-Process ffmpeg -ErrorAction Ignore | Where-Object { $_.Parent.Id -eq $PID }).Count")).toBe('0')
      }, 120000)
    })

    // The originals these tests replace go to the machine's Recycle Bin (small test images and a short clip).
    describe('-ReplaceOriginal (#235)', () => {
      let k = 0
      /** A fresh folder with a noisy 400×300 JPEG at quality 98 (as photo.jpeg, read-only, an old date) and a flat PNG. */
      const fresh = async (): Promise<string> => {
        const d = join(root, `replace-${++k}`)
        mkdirSync(d, { recursive: true })
        const script = [
          'Add-Type -AssemblyName PresentationCore, WindowsBase',
          '$r = [Random]::new(9); $px = [byte[]]::new(400 * 300 * 3); $r.NextBytes($px)',
          '$noisy = [Windows.Media.Imaging.BitmapSource]::Create(400, 300, 96, 96, [Windows.Media.PixelFormats]::Bgr24, $null, $px, 1200)',
          '$jpg = [Windows.Media.Imaging.JpegBitmapEncoder]::new(); $jpg.QualityLevel = 98; $jpg.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($noisy))',
          `$f = [IO.File]::Create(${q(join(d, 'photo.jpeg'))}); $jpg.Save($f); $f.Dispose()`,
          '$flat = [Windows.Media.Imaging.BitmapSource]::Create(200, 200, 96, 96, [Windows.Media.PixelFormats]::Bgr24, $null, [byte[]]::new(120000), 600)',
          '$png = [Windows.Media.Imaging.PngBitmapEncoder]::new(); $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($flat))',
          `$f = [IO.File]::Create(${q(join(d, 'tiny.png'))}); $png.Save($f); $f.Dispose()`,
          `$i = Get-Item ${q(join(d, 'photo.jpeg'))}; $i.LastWriteTime = [datetime]'2020-01-02T03:04:05'; $i.Attributes = 'ReadOnly, Archive'`,
        ].join('; ')
        expect(await evaluate(`try { ${script}; 'ok' } catch { $_.Exception.Message }`)).toBe('ok')
        return d
      }
      const rows = async (command: string): Promise<Record<string, unknown>[]> =>
        JSON.parse(await evaluate(`${command} | Select-Object Status, Name, Width, Height, SourceLength, Length, Note | ConvertTo-Json -Compress -AsArray`))
      const pctmp = (dir: string): string[] => readdirSync(dir).filter((n) => n.includes('.pctmp'))

      it('NoRecycleBin refuses network shares and drives without one', async () => {
        expect(await evaluate("[PwshCommander.Bridge.MediaReplace]::NoRecycleBin('\\\\server\\share\\a.jpg')")).toMatch(/^a\.jpg is on a network share, which has no Recycle Bin: not replaced/)
        expect(await evaluate(`[string]::IsNullOrEmpty([PwshCommander.Bridge.MediaReplace]::NoRecycleBin(${q(join(root, 'x.jpg'))}))`)).toBe('True')
        expect(await evaluate('[PwshCommander.Bridge.MediaReplace]::DurationMatches(60, 60.9), [PwshCommander.Bridge.MediaReplace]::DurationMatches(60, 62), [PwshCommander.Bridge.MediaReplace]::DurationMatches(600, 611)')).toBe('True\r\nFalse\r\nTrue')
      })

      it('Resize-MediaItem replaces in place: same name and extension, dates and attributes kept, a summary', async () => {
        const d = await fresh()
        const plan = await rows(`Resize-MediaItem ${q(join(d, 'photo.jpeg'))} -MaxSide 100 -ReplaceOriginal -WhatIf`)
        expect(plan).toMatchObject([{ Status: 'WhatIf', Name: 'photo.jpeg', Width: 100, Height: 75 }])
        const said = await evaluate(`Resize-MediaItem ${q(join(d, 'photo.jpeg'))} -MaxSide 100 -ReplaceOriginal *>&1`)
        expect(said).toMatch(/^Replaced 1 image \(.* -> .*\); originals in the Recycle Bin\.$/)
        expect(readdirSync(d).sort()).toEqual(['photo.jpeg', 'tiny.png'])
        const [info] = JSON.parse(await evaluate(`Get-MediaInfo ${q(join(d, 'photo.jpeg'))} | Select-Object Width, Height | ConvertTo-Json -Compress -AsArray`))
        expect(info).toEqual({ Width: 100, Height: 75 })
        expect(await evaluate(`$i = Get-Item ${q(join(d, 'photo.jpeg'))}; $i.LastWriteTime.ToString('s'); "$($i.Attributes)"`)).toBe('2020-01-02T03:04:05\r\nReadOnly, Archive')
      }, 60000)

      it('a result that is not smaller is not written; a new format keeps its own extension; -Destination is refused', async () => {
        const d = await fresh()
        const [kept] = await rows(`Convert-MediaItem ${q(join(d, 'tiny.png'))} -Format bmp -ReplaceOriginal -PassThru`)
        expect(kept).toMatchObject({ Status: 'Larger', Name: 'tiny.bmp' })
        expect(await evaluate(`Convert-MediaItem ${q(join(d, 'tiny.png'))} -Format bmp -ReplaceOriginal *>&1`)).toBe('Skipped 1 (would be bigger, original kept): tiny.png.')
        expect(readdirSync(d).sort()).toEqual(['photo.jpeg', 'tiny.png'])
        const [png] = await rows(`Convert-MediaItem ${q(join(d, 'photo.jpeg'))} -Format jpg -Quality 50 -ReplaceOriginal -PassThru`)
        // Same format (JPEG): photo.jpeg stays .jpeg.
        expect(png).toMatchObject({ Status: 'Replaced', Name: 'photo.jpeg' })
        const [gif] = await rows(`Convert-MediaItem ${q(join(d, 'photo.jpeg'))} -Format gif -MaxSide 40 -ReplaceOriginal -PassThru`)
        expect(gif).toMatchObject({ Status: 'Replaced', Name: 'photo.gif', Width: 40, Height: 30 })
        expect(readdirSync(d).sort()).toEqual(['photo.gif', 'tiny.png'])
        expect(pctmp(d)).toEqual([])
        expect(await evaluate(`try { Compress-MediaItem ${q(join(d, 'photo.gif'))} -Palette 8 -ReplaceOriginal -Destination ${q(root)} } catch { $_.Exception.Message }`)).toBe(
          '-ReplaceOriginal writes next to each file: give no -Destination.',
        )
        expect(await evaluate(`try { Convert-PcImage ${q(join(d, 'tiny.png'))} -Format Bmp -ReplaceOriginal -Destination ${q(root)} } catch { $_.Exception.Message }`)).toBe(
          '-ReplaceOriginal writes each result next to its image: give no -Destination.',
        )
      }, 60000)

      it.skipIf(!hasFfmpeg)('video: replaced when it probes with the expected length; else the original is kept', async () => {
        const d = join(root, 'replace-av')
        mkdirSync(d, { recursive: true })
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-t', '3', '-c:v', 'libx264', '-crf', '5', 'clip.mp4'], { cwd: d })
        const before = statSync(join(d, 'clip.mp4')).size
        // A wrong expected length: the result is checked and the original kept.
        const ff = await evaluate('(Get-MediaTool).FfmpegPath')
        const wrong = await evaluate(
          `"$(Invoke-PcFfmpeg ${q(join(d, 'clip.mp4'))} ${q(join(d, 'clip.mp4'))} -Arguments '-c:v','libx264','-crf','40' -Duration 00:01:00 -FfmpegPath ${q(ff)} -ReplaceOriginal 2>&1)"`,
        )
        expect(wrong).toBe('The result for clip.mp4 is 0:03 long, not 1:00, so the original is kept.')
        expect(statSync(join(d, 'clip.mp4')).size).toBe(before)
        expect(pctmp(d)).toEqual([])
        const said = await evaluate(`Convert-MediaItem ${q(join(d, 'clip.mp4'))} -Format mp4 -Crf 40 -ReplaceOriginal *>&1`)
        expect(said).toMatch(/^Replaced 1 file with MP4 \(.* -> .*\) in \d+:\d\d; originals in the Recycle Bin\.$/m)
        expect(statSync(join(d, 'clip.mp4')).size).toBeLessThan(before)
        expect(readdirSync(d)).toEqual(['clip.mp4'])
      }, 60000)
    })

    describe('dialogs and -AsJob (#236)', () => {
      let k = 0
      /** A fresh folder with a noisy 400×300 JPEG at quality 98 and a flat 200×200 PNG, and an empty other panel folder. */
      const fresh = async (): Promise<{ d: string; dst: string }> => {
        const d = join(root, `dialog-${++k}`)
        const dst = join(root, `dialog-${k}-out`)
        mkdirSync(d, { recursive: true })
        mkdirSync(dst, { recursive: true })
        const script = [
          'Add-Type -AssemblyName PresentationCore, WindowsBase',
          '$r = [Random]::new(11); $px = [byte[]]::new(400 * 300 * 3); $r.NextBytes($px)',
          '$noisy = [Windows.Media.Imaging.BitmapSource]::Create(400, 300, 96, 96, [Windows.Media.PixelFormats]::Bgr24, $null, $px, 1200)',
          '$jpg = [Windows.Media.Imaging.JpegBitmapEncoder]::new(); $jpg.QualityLevel = 98; $jpg.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($noisy))',
          `$f = [IO.File]::Create(${q(join(d, 'photo.jpg'))}); $jpg.Save($f); $f.Dispose()`,
          '$flat = [Windows.Media.Imaging.BitmapSource]::Create(200, 200, 96, 96, [Windows.Media.PixelFormats]::Bgr24, $null, [byte[]]::new(120000), 600)',
          '$png = [Windows.Media.Imaging.PngBitmapEncoder]::new(); $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($flat))',
          `$f = [IO.File]::Create(${q(join(d, 'flat.png'))}); $png.Save($f); $f.Dispose()`,
        ].join('; ')
        expect(await evaluate(`try { ${script}; 'ok' } catch { $_.Exception.Message }`)).toBe('ok')
        return { d, dst }
      }
      const select = (d: string, dst: string, names: string[]): void =>
        s.setSelection({ dir: d, provider: 'FileSystem', selected: names.map((n) => join(d, n)), cursor: null }, { dir: dst, provider: 'FileSystem', selected: [], cursor: null })
      const show = async (dialog: string): Promise<DialogEvent> => {
        const ev = waitFor(s, 'dialog')
        await s.request('run', { kind: 'silent', script: `Show-MediaDialog ${dialog}` })
        return ev
      }
      /** The preview, once the listing pool has loaded the plugin. */
      const preview = async (dlg: DialogEvent, values: PcDialogValues): Promise<DialogPreview> => {
        for (let i = 0; i < 100; i++) {
          const p = await s.request('dialogPreview', { dialog: dlg.id, values }).catch((e: Error) => (/not recognized/.test(e.message) ? null : Promise.reject(e)))
          if (p) return p
          await new Promise((r) => setTimeout(r, 100))
        }
        throw new Error('no preview')
      }
      const typed = async (): Promise<string> => evaluate('(Get-History -Count 1).CommandLine')

      it('puts Convert… and Custom… in the menu and the palette; Ctrl+Shift+M opens Convert…', async () => {
        const { def } = await reload()
        const convert = def.menu.find((m) => m.title === 'Convert…')
        expect(convert).toMatchObject({ action: 'media-convert', scope: { provider: ['FileSystem'] } })
        expect(convert?.ext).toEqual(expect.arrayContaining(['jpg', 'mp4', 'mp3']))
        expect(def.commands.find((c) => c.name === 'media-convert')).toMatchObject({ title: 'Convert…', script: 'Show-MediaDialog Convert', silent: true })
        expect(def.keys.filter((k) => k.chord === 'Ctrl+Shift+M')).toMatchObject([{ action: 'media-convert', scope: { provider: ['FileSystem'] } }])
        expect(def.commands.find((c) => c.name === 'media-resize-custom')).toMatchObject({ title: 'Resize…', silent: true })
        expect(def.commands.find((c) => c.name === 'media-reduce-custom')).toMatchObject({ title: 'Reduce size…', script: 'Show-MediaDialog Reduce' })
      }, 30000)

      it('Convert…: fields for the selection, a preview with the real size of the first image, OK types the line', async () => {
        const { d, dst } = await fresh()
        select(d, dst, ['photo.jpg', 'flat.png'])
        // No folder chosen yet this session.
        await evaluate("[AppDomain]::CurrentDomain.SetData('pwshCommander.Media.Where', $null)")
        const dlg = await show('Convert')
        expect(dlg).toMatchObject({ title: 'Convert (2 images)', ok: 'Convert', preview: true, job: true })
        expect(dlg.fields.map((f) => f.name)).toEqual(['Preset', 'Format', 'Size', 'Fit', 'Upscale', 'Quality', 'StripMetadata', 'Where', 'Subfolder', 'NamePattern', 'Replace', 'SaveAs'])
        expect(dlg.fields[0].options).toEqual(['(none)', 'Web image'])
        expect(dlg.fields[1].options).toEqual(['jpg', 'png', 'webp', 'avif', 'tif', 'gif', 'bmp', 'heic'])
        expect(dlg.fields.find((f) => f.name === 'Where')).toMatchObject({ options: ['Same folder', 'Subfolder', 'Other panel'], default: 'Same folder' })
        const values = { Format: 'jpg', Size: '50%', Fit: 'Contain', Upscale: false, Quality: 80, StripMetadata: false, Where: 'Other panel', Subfolder: 'converted', NamePattern: '[N]', Replace: false }
        const p = await preview(dlg, values)
        expect(p.columns).toEqual(['File', 'New name', 'Size', 'Bytes', 'Note'])
        expect(p.rows.map((r) => r.slice(0, 3))).toEqual([
          ['photo.jpg', 'photo.jpg', '400×300 → 200×150'],
          ['flat.png', 'flat.jpg', '200×200 → 100×100'],
        ])
        // The first really written (an actual size), the second estimated from it.
        expect(p.rows[0][3]).toMatch(/^[\d.]+ KB → [\d.]+ KB$/)
        expect(p.rows[1][3]).toMatch(/^[\d.]+ (B|KB) → ~[\d.]+ (B|KB)$/)
        expect(p.states).toEqual(['changed', 'changed'])
        expect(readdirSync(dst)).toEqual([])
        // Nothing left of the preview's encoding.
        expect(readdirSync(d).sort()).toEqual(['flat.png', 'photo.jpg'])

        // Errors show as rows; a bad size is an error of the whole preview.
        await expect(s.request('dialogPreview', { dialog: dlg.id, values: { ...values, Size: 'big' } })).rejects.toThrow(/Not a size: big/)

        expect((await s.request('dialogOk', { dialog: dlg.id, values }))?.success).toBe(true)
        expect(await typed()).toBe(`Convert-MediaItem ${q(join(d, 'photo.jpg'))}, ${q(join(d, 'flat.png'))} -Format jpg -Scale 50 -Quality 80 -Destination ${q(dst)}`)
        expect(readdirSync(dst).sort()).toEqual(['flat.jpg', 'photo.jpg'])
        // The next dialog of the session starts with the folder chosen.
        const again = await show('Resize')
        expect(again.fields.find((f) => f.name === 'Where')?.default).toBe('Other panel')
        await s.request('dialogClose', { dialog: again.id })
      }, 90000)

      it('Convert…: video and audio get their own fields; images and video together are refused', async () => {
        const { d, dst } = await fresh()
        writeFileSync(join(d, 'clip.mp4'), '')
        writeFileSync(join(d, 'song.mp3'), '')
        select(d, dst, ['clip.mp4'])
        let dlg = await show('Convert')
        expect(dlg.title).toBe('Convert (1 file)')
        expect(dlg.fields.map((f) => f.name)).toEqual(['Preset', 'Format', 'Size', 'Fit', 'Upscale', 'VideoCodec', 'Crf', 'Speed', 'Fps', 'Hardware', 'AudioCodec', 'AudioBitrate', 'StripMetadata', 'Where', 'Subfolder', 'NamePattern', 'Replace', 'SaveAs'])
        expect(dlg.fields[0].options).toEqual(['(none)', 'Messenger < 25 MB', 'Archive (HEVC CRF 22)', 'Plays everywhere (H.264/AAC MP4)', 'GIF from clip', 'WebP from clip'])
        expect(dlg.fields[1].options).toEqual(['mp4', 'mkv', 'webm', 'mov', 'gif', 'webp', 'mp3', 'm4a', 'opus', 'flac', 'wav'])
        await s.request('dialogClose', { dialog: dlg.id })
        // The line OK would type (built as the dialog does; this clip is empty, so not run).
        const values = "@{ Format = 'mkv'; Size = '1280x720'; Fit = 'Cover'; VideoCodec = 'hevc'; Crf = 0; Speed = 'slow'; Fps = 29.97; Hardware = 'none'; AudioCodec = 'auto'; AudioBitrate = '160k'; Where = 'Subfolder'; Subfolder = 'small'; NamePattern = '[N]_small'; Replace = $false }"
        expect(await evaluate(`Get-MediaDialogCommand Convert ${values} (Get-Item ${q(join(d, 'clip.mp4'))}) $true ''`)).toBe(
          `Convert-MediaItem ${q(join(d, 'clip.mp4'))} -Format mkv -Width 1280 -Height 720 -Fit Cover -VideoCodec hevc -Speed slow -Fps 29.97 -AudioBitrate '160k' -NamePattern '[N]_small' -Destination ${q(join(d, 'small'))} -AsJob`,
        )
        expect(await evaluate(`$v = ${values}; $v.AudioBitrate = 'loud'; try { Get-MediaDialogCommand Convert $v (Get-Item ${q(join(d, 'clip.mp4'))}) $false '' } catch { $_.Exception.Message }`)).toBe('Not a bitrate: loud (160k).')
        expect(await evaluate(`$v = ${values}; $v.Where = 'Other panel'; try { Get-MediaDialogCommand Convert $v (Get-Item ${q(join(d, 'clip.mp4'))}) $false '' } catch { $_.Exception.Message }`)).toBe(
          'The other panel is not a folder on disk: write to the same folder or a subfolder.',
        )

        select(d, dst, ['song.mp3'])
        dlg = await show('Convert')
        expect(dlg.fields.map((f) => f.name)).toEqual(['Format', 'AudioCodec', 'AudioBitrate', 'StripMetadata', 'Where', 'Subfolder', 'NamePattern', 'Replace', 'SaveAs'])
        expect(dlg.fields[0].options).toEqual(['mp3', 'm4a', 'opus', 'flac', 'wav'])
        await s.request('dialogClose', { dialog: dlg.id })

        select(d, dst, ['photo.jpg', 'clip.mp4'])
        expect(await evaluate('try { Show-MediaDialog Convert } catch { $_.Exception.Message }')).toBe('Convert: select images, or video and audio, not both.')
      }, 60000)

      it('Resize…: a subfolder, the size required, Shift+Enter types -AsJob and the job does the work', async () => {
        const { d, dst } = await fresh()
        select(d, dst, ['photo.jpg'])
        const dlg = await show('Resize')
        expect(dlg).toMatchObject({ title: 'Resize (1 image)', ok: 'Resize' })
        expect(dlg.fields.find((f) => f.name === 'Size')?.default).toBe('1920')
        const values = { Size: '', Fit: 'Contain', Upscale: false, Quality: 0, StripMetadata: false, Where: 'Subfolder', Subfolder: 'small', NamePattern: '', Replace: false }
        await expect(s.request('dialogOk', { dialog: dlg.id, values })).rejects.toThrow(/Give the new size/)
        await expect(s.request('dialogOk', { dialog: dlg.id, values: { ...values, Size: '100x', Subfolder: 'a|b' } })).rejects.toThrow(/Not a folder name/)
        const p = await preview(dlg, { ...values, Size: '1000', Upscale: true })
        expect(p.rows[0].slice(1, 3)).toEqual(['photo_1000.jpg', '400×300 → 1000×750'])
        expect(p.rows[0][4]).toContain('upscaled')
        expect(p.states).toEqual(['warning'])

        expect((await s.request('dialogOk', { dialog: dlg.id, values: { ...values, Size: '100x' }, asJob: true }))?.success).toBe(true)
        expect(await typed()).toBe(`Resize-MediaItem ${q(join(d, 'photo.jpg'))} -Width 100 -Destination ${q(join(d, 'small'))} -AsJob`)
        const done = await evaluate("$j = Get-Job -Name 'Resize photo.jpg' | Select-Object -Last 1; $null = $j | Wait-Job -Timeout 60; $j.State; $j | Receive-Job *>&1")
        expect(done).toMatch(/^Completed\r\nResized 1 image in .*small \(.* -> .*\)\.$/)
        expect(readdirSync(join(d, 'small'))).toEqual(['photo_w100.jpg'])
      }, 120000)

      it('Reduce size…: a target size; replacing is a warning in the preview and -ReplaceOriginal in the line', async () => {
        const { d, dst } = await fresh()
        select(d, dst, ['photo.jpg'])
        const dlg = await show('Reduce')
        expect(dlg.fields.map((f) => f.name)).toEqual(['Mode', 'Quality', 'TargetSize', 'Palette', 'StripMetadata', 'Where', 'Subfolder', 'NamePattern', 'Replace', 'SaveAs'])
        const values = { Mode: 'Target size', Quality: 75, TargetSize: '100 kb', Palette: 0, StripMetadata: true, Where: 'Other panel', Subfolder: 'smaller', NamePattern: '', Replace: true }
        const p = await preview(dlg, { ...values, Mode: 'Quality', Quality: 60 })
        expect(p.rows[0].slice(0, 2)).toEqual(['photo.jpg', 'photo.jpg'])
        expect(p.rows[0][4]).toContain('replaces the original (to the Recycle Bin)')
        expect(p.states?.[0]).toBe('warning')
        expect((await s.request('dialogOk', { dialog: dlg.id, values }))?.success).toBe(true)
        expect(await typed()).toBe(`Compress-MediaItem ${q(join(d, 'photo.jpg'))} -TargetSize 100KB -StripMetadata -ReplaceOriginal`)
        expect(readdirSync(d).sort()).toEqual(['flat.png', 'photo.jpg'])
        expect(statSync(join(d, 'photo.jpg')).size).toBeLessThanOrEqual(100 * 1024)
      }, 90000)

      it('more than three items are $selPaths; the preview shows the first files and says how many more', async () => {
        const { d, dst } = await fresh()
        // 13 images: the preview shows 12.
        const names = 'abcdefghijklm'.split('').map((n) => `${n}.png`)
        for (const n of names) cpSync(join(d, 'flat.png'), join(d, n))
        select(d, dst, names)
        const dlg = await show('Resize')
        expect(dlg.title).toBe('Resize (13 images)')
        const values = { Size: '50%', Fit: 'Contain', Upscale: false, Quality: 0, StripMetadata: false, Where: 'Same folder', Subfolder: 'resized', NamePattern: '[N]-half', Replace: false }
        const p = await preview(dlg, values)
        expect(p.rows).toHaveLength(13)
        expect(p.rows[12][0]).toBe('… 1 more')
        expect(p.states?.[12]).toBe('muted')
        expect((await s.request('dialogOk', { dialog: dlg.id, values }))?.success).toBe(true)
        expect(await typed()).toBe(`Resize-MediaItem $selPaths -Scale 50 -NamePattern '[N]-half'`)
        expect(readdirSync(d).filter((n) => n.includes('-half'))).toHaveLength(13)
      }, 90000)
    })

    describe.skipIf(!hasFfmpeg)('video: Resize-MediaItem and Compress-MediaItem (#238)', () => {
      let src = ''
      let k = 0
      const out = (): string => {
        const d = join(root, `video-${++k}`)
        mkdirSync(d, { recursive: true })
        return d
      }
      const ff = (...args: string[]): void => void execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: src })
      const probe = (file: string, entries: string): string =>
        execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' }).trim().replace(/\r/g, '')
      const rows = async (command: string): Promise<Record<string, unknown>[]> =>
        JSON.parse(await evaluate(`${command} | Select-Object Status, Name, SourceLength, Length, Note, Command | ConvertTo-Json -Compress -AsArray`))
      const passLogs = (): string[] => readdirSync(process.env.TEMP ?? '').filter((n) => n.startsWith('pc-ffmpeg-'))

      beforeAll(() => {
        src = join(root, 'video-src')
        mkdirSync(src, { recursive: true })
        // 4 s of 320×240 at 25 fps, nearly lossless (big): with AAC audio, without audio, as VP9 in WebM; a tiny one at
        // the worst quality (anything else is bigger).
        ff('-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4', '-c:v', 'libx264', '-crf', '5', '-c:a', 'aac', '-b:a', '96k', 'clip.mp4')
        ff('-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-t', '4', '-c:v', 'libx264', '-crf', '5', 'silent.mp4')
        ff('-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-t', '2', '-c:v', 'libvpx-vp9', '-crf', '10', '-b:v', '0', '-deadline', 'realtime', '-cpu-used', '8', 'clip.webm')
        ff('-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-t', '2', '-c:v', 'libx264', '-crf', '51', 'tiny.mp4')
        writeFileSync(join(src, 'old.avi'), '')
      }, 60000)

      it('puts 1080p, 720p and the Reduce size levels in the menu of videos', async () => {
        const { def } = await reload()
        const ext = (action: string): string[] => def.menu.find((m) => m.action === action)?.ext ?? []
        for (const action of ['media-resize-1080p', 'media-resize-720p', 'media-reduce-light', 'media-reduce-medium', 'media-reduce-strong']) {
          expect(ext(action)).toEqual(expect.arrayContaining(['mp4', 'm4v', 'mov', 'mkv', 'webm', 'jpg']))
        }
        expect(ext('media-resize-50')).not.toContain('mp4')
        expect(ext('media-resize-custom')).not.toContain('mp4')
        expect(ext('media-resize-720p')).not.toContain('avi')
      }, 30000)

      it('Resize-MediaItem: the same container and codec, the new size, audio copied; other containers refused', async () => {
        const dst = out()
        const said = await evaluate(`Resize-MediaItem ${q(join(src, 'clip.mp4'))}, ${q(join(src, 'clip.webm'))} -Width 160 -Destination ${q(dst)} *>&1`)
        expect(said).toMatch(/^Resized 2 videos in .*video-\d+ \(.* -> .*\) in \d+:\d\d\.$/m)
        expect(said).toMatch(/^ {2}clip_w160\.mp4: video h264 \(libx264 crf 23\), 160x120, audio copied$/m)
        expect(said).toMatch(/^ {2}clip_w160\.webm: video vp9 \(libvpx-vp9 crf 32\), 160x120$/m)
        expect(probe(join(dst, 'clip_w160.mp4'), 'stream=codec_name,width,height')).toBe('h264\n160\n120\naac')
        expect(probe(join(dst, 'clip_w160.webm'), 'stream=codec_name')).toBe('vp9')
        expect(await evaluate(`"$(Resize-MediaItem ${q(join(src, 'old.avi'))} -MaxSide 100 -Destination ${q(dst)} 2>&1)"`)).toBe(
          'old.avi: AVI is not written here (Convert-MediaItem -Format mp4 or mkv first).',
        )
        // 720p of a 320×240 clip: no upscaling, so the size stays and nothing needs encoding: the streams are copied.
        const [same] = await rows(`Resize-MediaItem ${q(join(src, 'silent.mp4'))} -Width 1280 -Height 720 -Destination ${q(dst)} -WhatIf`)
        expect(same).toMatchObject({ Status: 'WhatIf', Name: 'silent_1280x720.mp4', Note: 'remux, no re-encode' })
      }, 120000)

      it('Compress-MediaItem: a CRF level per codec, -Fps and -MaxBitrate; a result that is not smaller is not written', async () => {
        const dst = out()
        const [medium] = await rows(`Compress-MediaItem ${q(join(src, 'clip.mp4'))} -Destination ${q(dst)} -PassThru`)
        expect(medium).toMatchObject({ Status: 'Converted', Name: 'clip_q75.mp4', Note: 'video h264 (libx264 crf 27), audio copied' })
        expect(medium.Length as number).toBeLessThan(medium.SourceLength as number)
        const [strong] = await rows(`Compress-MediaItem ${q(join(src, 'clip.webm'))} -Quality 60 -Destination ${q(dst)} -WhatIf`)
        expect(strong).toMatchObject({ Name: 'clip_q60.webm', Note: 'video vp9 (libvpx-vp9 crf 41)' })
        const [capped] = await rows(`Compress-MediaItem ${q(join(src, 'clip.mp4'))} -Quality 90 -Fps 10 -MaxBitrate 200k -Destination ${q(dst)} -WhatIf`)
        expect(capped.Note).toBe('video h264 (libx264 crf 24, max 200k), 10 fps, audio copied')
        expect(capped.Command).toMatch(/-crf 24 -preset medium -maxrate 200k -bufsize 400k .*-vf fps=10 /)
        const said = await evaluate(`Compress-MediaItem ${q(join(src, 'tiny.mp4'))} -Quality 90 -Destination ${q(dst)} *>&1`)
        expect(said).toBe('Not written: 1 (not smaller than the original: tiny.mp4).')
        expect(readdirSync(dst).sort()).toEqual(['clip_q75.mp4'])
        expect(await evaluate(`try { Compress-MediaItem ${q(join(src, 'clip.mp4'))} -Quality 60 -Crf 30 } catch { $_.Exception.Message }`)).toBe('Give one of -Quality, -TargetSize or -Crf.')
      }, 120000)

      it('-TargetSize: two passes for h264 (progress counts both), near the size, no logs left; a warning when the picture gets too few bits', async () => {
        const dst = out()
        const before = passLogs()
        const bars: ProgressBar[] = []
        const on = (e: BridgeEvent): void => {
          if (e.t === 'progress') bars.push(...e.bars.filter((b) => b.activity === 'Reducing video'))
        }
        s.on('event', on)
        let said = ''
        try {
          said = await evaluate(`Compress-MediaItem ${q(join(src, 'silent.mp4'))} -TargetSize 100KB -Destination ${q(dst)} *>&1`)
        } finally {
          s.off('event', on)
        }
        expect(said).toMatch(/^Reduced 1 video in .*\(.* -> .*\) in \d+:\d\d\.$/m)
        expect(said).toMatch(/^ {2}silent_100KB\.mp4: video h264 \(libx264 \d+k, two-pass\)$/m)
        const size = statSync(join(dst, 'silent_100KB.mp4')).size
        expect(size).toBeGreaterThan(70 * 1024)
        expect(size).toBeLessThan(125 * 1024)
        // The clip is short, so few progress events arrive; pass 2 starts at half the file's progress.
        expect(bars.length).toBeGreaterThan(0)
        expect(bars.every((b) => /^silent\.mp4 \(pass [12] of 2\)/.test(b.status))).toBe(true)
        expect(bars.filter((b) => b.status.includes('pass 2 of 2')).every((b) => b.percent >= 50)).toBe(true)
        // The pass logs are gone.
        expect(passLogs()).toEqual(before)

        // Too few bits per pixel: a warning, done anyway; too small for the audio alone: an error.
        const warned = await evaluate(`Compress-MediaItem ${q(join(src, 'silent.mp4'))} -TargetSize 28KB -Destination ${q(dst)} -WhatIf 3>&1 | ForEach-Object { "$_" }`)
        expect(warned).toMatch(/^silent\.mp4: 28 KB for 0:04 leaves 56 kb\/s for the picture, too little for its size: expect blocks\. A smaller size \(-MaxSide 1280, or 720p\) looks better\.$/m)
        expect(await evaluate(`"$(Compress-MediaItem ${q(join(src, 'clip.mp4'))} -TargetSize 20KB -Destination ${q(dst)} 2>&1)"`)).toMatch(
          /^clip\.mp4: 20 KB is too small for 0:04 \(the audio alone needs \d+ kb\/s\): give a larger -TargetSize\.$/,
        )
      }, 180000)

      it('Invoke-PcFfmpeg -SkipLarger and -FirstPass directly', async () => {
        const dst = out()
        const ffmpeg = await evaluate('(Get-MediaTool).FfmpegPath')
        const [larger] = await rows(`Invoke-PcFfmpeg ${q(join(src, 'tiny.mp4'))} ${q(join(dst, 'big.mp4'))} -Arguments '-c:v','libx264','-crf','5' -FfmpegPath ${q(ffmpeg)} -SkipLarger`)
        expect(larger).toMatchObject({ Status: 'Larger', Name: 'big.mp4' })
        expect(String(larger.Note)).toMatch(/^not written: .*, not smaller than the original$/)
        expect(readdirSync(dst)).toEqual([])
        // A first pass that fails is reported as pass 1; nothing is written.
        expect(await evaluate(`"$(Invoke-PcFfmpeg ${q(join(src, 'tiny.mp4'))} ${q(join(dst, 'x.mp4'))} -FirstPass '-c:v','nope','-f','null' -FfmpegPath ${q(ffmpeg)} 2>&1)"`)).toMatch(
          /^ffmpeg failed \(-?\d+\) on tiny\.mp4 \(pass 1 of 2\): /,
        )
        expect(readdirSync(dst)).toEqual([])
      }, 60000)
    })

    describe.skipIf(!hasFfmpeg)('presets and animations (#239)', () => {
      let src = ''
      let k = 0
      const presetFile = (): string => join(root, 'media-presets.psd1')
      const out = (): string => {
        const d = join(root, `preset-${++k}`)
        mkdirSync(d, { recursive: true })
        return d
      }
      const ff = (...args: string[]): void => void execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: src })
      const probe = (file: string, entries: string): string =>
        execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' }).trim().replace(/\r/g, '')
      const rows = async (command: string): Promise<Record<string, unknown>[]> =>
        JSON.parse(await evaluate(`${command} | Select-Object Status, Name, Width, Height, Note | ConvertTo-Json -Compress -AsArray`))
      /** The errors a command writes, as text. */
      const errors = async (command: string): Promise<string> => evaluate(`"$(${command} 2>&1)"`)
      const userPresets = (text: string): void => writeFileSync(presetFile(), text)

      beforeAll(() => {
        src = join(root, 'preset-src')
        mkdirSync(src, { recursive: true })
        ff('-f', 'lavfi', '-i', 'testsrc2=size=400x300', '-frames:v', '1', 'photo.jpg')
        ff('-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac', 'clip.mp4')
        // Long enough for the warning about long animations (not encoded: -WhatIf).
        ff('-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=5', '-t', '31', '-c:v', 'libx264', '-preset', 'ultrafast', 'long.mp4')
      }, 60000)

      it('Get-MediaPreset: the shipped presets, the commands that take them, their parameters as typed', async () => {
        rmSync(presetFile(), { force: true })
        const list = JSON.parse(await evaluate('Get-MediaPreset | Select-Object Name, Source, For, Commands, Settings | ConvertTo-Json -Compress -AsArray'))
        expect(list.map((p: { Name: string }) => p.Name)).toEqual(['Web image', 'Messenger < 25 MB', 'Archive (HEVC CRF 22)', 'Plays everywhere (H.264/AAC MP4)', 'GIF from clip', 'WebP from clip'])
        expect(list[0]).toEqual({ Name: 'Web image', Source: 'shipped', For: ['image'], Commands: ['Convert-MediaItem'], Settings: '-Format webp -Quality 80 -MaxSide 1920 -StripMetadata' })
        expect(list[1].Settings).toBe("-Format mp4 -VideoCodec h264 -TargetSize 24MB -AudioCodec aac -AudioBitrate '128k' -MaxSide 1280")
        expect(list[2].Settings).toBe('-Format mkv -VideoCodec hevc -Crf 22 -Speed slow')
        expect(await evaluate("Get-MediaPreset 'GIF*' | ForEach-Object Name")).toBe('GIF from clip')
        expect(await errors("Get-MediaPreset 'Nope'")).toBe("No preset 'Nope'. Get-MediaPreset lists them.")
      }, 30000)

      it('user presets: one with a shipped name replaces it; given parameters win; what a preset cannot be is an error', async () => {
        userPresets(
          [
            '@{',
            "  'Web image' = @{ For = 'image'; Format = 'jpg'; Quality = 70 }",
            "  'Thumb' = @{ For = 'image'; MaxSide = 64 }",
            "  'Bad' = @{ Format = 'jpg'; Quality = 500 }",
            "  'Sneaky' = @{ Format = 'jpg'; ReplaceOriginal = $true }",
            "  'Odd' = @{ Format = 'jpg'; Palette = 16 }",
            '}',
          ].join('\r\n'),
        )
        const list = JSON.parse(await evaluate('Get-MediaPreset | Select-Object Name, Source | ConvertTo-Json -Compress -AsArray'))
        expect(list[0]).toEqual({ Name: 'Web image', Source: 'user' })
        expect(list.slice(6).map((p: { Name: string }) => p.Name)).toEqual(['Bad', 'Odd', 'Sneaky', 'Thumb'])
        expect(await evaluate("(Get-MediaPreset Thumb).Commands -join ','")).toBe('Convert-MediaItem,Resize-MediaItem')

        const dst = out()
        const photo = q(join(src, 'photo.jpg'))
        const [web] = await rows(`Convert-MediaItem ${photo} -Preset 'Web image' -Destination ${q(dst)} -WhatIf`)
        expect(web).toMatchObject({ Status: 'WhatIf', Name: 'photo.jpg', Width: 400 })
        // Given parameters win over the preset's.
        const [own] = await rows(`Convert-MediaItem ${photo} -Preset 'Web image' -Format png -MaxSide 100 -Destination ${q(dst)} -WhatIf`)
        expect(own).toMatchObject({ Name: 'photo.png', Width: 100, Height: 75 })
        const [thumb] = await rows(`Resize-MediaItem ${photo} -Preset Thumb -Destination ${q(dst)} -PassThru`)
        expect(thumb).toMatchObject({ Status: 'Converted', Name: 'photo_64.jpg', Width: 64, Height: 48 })

        expect(await evaluate(`try { Convert-MediaItem ${photo} -Preset Bad -WhatIf } catch { $_.Exception.Message }`)).toBe(
          "Preset 'Bad': -Quality 500: The variable cannot be validated because the value 500 is not a valid value for the Quality variable.",
        )
        expect(await evaluate(`try { Convert-MediaItem ${photo} -Preset Sneaky -WhatIf } catch { $_.Exception.Message }`)).toBe("Preset 'Sneaky': a preset cannot set -ReplaceOriginal.")
        expect(await evaluate(`try { Convert-MediaItem ${photo} -Preset Odd -WhatIf } catch { $_.Exception.Message }`)).toBe("Preset 'Odd' sets -Palette, which Convert-MediaItem does not take.")
        expect(await evaluate(`try { Resize-MediaItem ${photo} -Preset 'GIF from clip' } catch { $_.Exception.Message }`)).toBe(
          "Preset 'GIF from clip' sets -Format, -Fps, which Resize-MediaItem does not take (it is for Convert-MediaItem).",
        )
        expect(await evaluate(`try { Convert-MediaItem ${photo} -Preset Nope } catch { $_.Exception.Message }`)).toMatch(/^No preset 'Nope'\. Get-MediaPreset lists them: Web image, Messenger < 25 MB, .*, Thumb\.$/)
        // A preset for images refuses a video, and the reverse.
        expect(await errors(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Preset Thumb -Format png`)).toBe("clip.mp4: the preset 'Thumb' is for images.")
        expect(await errors(`Convert-MediaItem ${photo} -Preset 'GIF from clip'`)).toBe("photo.jpg: the preset 'GIF from clip' is for video.")
        // A file that is not data: a warning, the shipped presets still there.
        userPresets("@{ 'X' = (Get-Date) }")
        expect(await evaluate('Get-MediaPreset 3>&1 | Select-Object -First 1 | ForEach-Object { "$_" }')).toMatch(/media-presets\.psd1: /)
        rmSync(presetFile(), { force: true })
      }, 60000)

      it('Save-MediaPreset writes media-presets.psd1 as data; Remove-MediaPreset removes one of yours, not a shipped one', async () => {
        rmSync(presetFile(), { force: true })
        expect(await evaluate("Save-MediaPreset 'Small web' @{ format = 'webp'; Quality = 60; MaxSide = 1280; TargetSize = 500KB } -For image -Description 'For the blog' 6>&1")).toBe(
          `Saved the preset 'Small web' in ${presetFile()}.`,
        )
        const text = execFileSync('pwsh', ['-NoProfile', '-Command', `Get-Content -Raw ${q(presetFile())}`], { encoding: 'utf8' })
        expect(text).toContain("'Small web' = @{ Description = 'For the blog'; For = @('image'); Format = 'webp'; TargetSize = 500KB; Quality = 60; MaxSide = 1280 }")
        expect(await evaluate("(Get-MediaPreset 'Small web').Settings")).toBe('-Format webp -TargetSize 500KB -Quality 60 -MaxSide 1280')
        expect(await evaluate("try { Save-MediaPreset 'X' @{ Format = 'jpg'; Destination = 'C:\\' } } catch { $_.Exception.Message }")).toBe('A preset cannot set -Destination.')
        expect(await evaluate("try { Save-MediaPreset 'X' @{ Nope = 1 } } catch { $_.Exception.Message }")).toBe('No media command takes -Nope.')
        expect(await evaluate("try { Save-MediaPreset 'X' @{ Format = 'jpg'; Palette = 16 } } catch { $_.Exception.Message }")).toBe(
          'No single media command takes all of these parameters (Convert-MediaItem, Resize-MediaItem or Compress-MediaItem).',
        )
        expect(await errors("Remove-MediaPreset 'Web image'")).toBe("'Web image' is shipped: it cannot be removed (a preset of yours with its name replaces it).")
        expect(await evaluate("Remove-MediaPreset 'small WEB' 6>&1")).toBe(`Removed the preset 'Small web' from ${presetFile()}.`)
        expect(await evaluate("@(Get-MediaPreset | Where-Object Source -eq 'user').Count")).toBe('0')
      }, 30000)

      it('Messenger < 25 MB: H.264/AAC in two passes to a target size', async () => {
        rmSync(presetFile(), { force: true })
        const [plan] = await rows(`Convert-MediaItem ${q(join(src, 'clip.mp4'))} -Preset 'Messenger < 25 MB' -Destination ${q(out())} -WhatIf`)
        expect(plan).toMatchObject({ Status: 'WhatIf', Name: 'clip.mp4' })
        expect(plan.Note).toMatch(/^video h264 \(libx264 \d+k, two-pass\), audio aac 128k$/)
      }, 60000)

      it('a video to gif or webp is an animation: 12 fps, at most 480, no sound; what is not for animations is refused', async () => {
        const dst = out()
        const clip = q(join(src, 'clip.mp4'))
        const said = await evaluate(`Convert-MediaItem ${clip} -Format gif -Destination ${q(dst)} *>&1`)
        expect(said).toMatch(/^Converted 1 file to GIF in .*\(.* -> .*\) in \d+:\d\d\.$/m)
        expect(said).toMatch(/^ {2}clip\.gif: animated GIF, 320x240, 12 fps; no sound$/m)
        expect(probe(join(dst, 'clip.gif'), 'stream=codec_name,width,height')).toBe('gif\n320\n240')

        const [small] = await rows(`Convert-MediaItem ${clip} -Format gif -MaxSide 160 -Fps 8 -Start 1 -Destination ${q(dst)} -NamePattern '[N]_small' -PassThru`)
        expect(small).toMatchObject({ Status: 'Converted', Name: 'clip_small.gif', Note: 'animated GIF, 160x120, 8 fps; no sound' })
        expect(probe(join(dst, 'clip_small.gif'), 'stream=width,height')).toBe('160\n120')

        const [webp] = await rows(`Convert-MediaItem ${clip} -Preset 'WebP from clip' -Quality 50 -Destination ${q(dst)} -PassThru`)
        expect(webp).toMatchObject({ Status: 'Converted', Name: 'clip.webp', Note: 'animated WebP q50, 320x240, 15 fps; no sound' })
        const head = execFileSync('pwsh', ['-NoProfile', '-Command', `$b = [IO.File]::ReadAllBytes(${q(join(dst, 'clip.webp'))}); [Text.Encoding]::ASCII.GetString($b, 0, 64)`], { encoding: 'utf8' })
        expect(head.slice(0, 4)).toBe('RIFF')
        expect(head.slice(8, 12)).toBe('WEBP')
        expect(head).toContain('ANIM')

        expect(await errors(`Convert-MediaItem ${clip} -Format gif -ReplaceOriginal`)).toBe('clip.mp4: an animation does not replace its video (write it to a folder: no -ReplaceOriginal).')
        expect(await evaluate(`try { Convert-MediaItem ${clip} -Format webp -Crf 20 -Destination ${q(dst)} } catch { $_.Exception.Message }`)).toBe(
          '-Crf is not for animations (they take -Fps, -Quality for WebP, a size, -Start and -End).',
        )
        // Images go on to images in the same command; long clips get a warning.
        const both = await rows(`Convert-MediaItem ${q(join(src, 'photo.jpg'))}, ${clip} -Format gif -Destination ${q(out())} -WhatIf`)
        expect(both.map((r) => r.Name).sort()).toEqual(['clip.gif', 'photo.gif'])
        expect(await evaluate(`Convert-MediaItem ${q(join(src, 'long.mp4'))} -Format gif -Destination ${q(dst)} -WhatIf 3>&1 | Where-Object { $_ -is [Management.Automation.WarningRecord] } | ForEach-Object { "$_" }`)).toBe(
          'long.mp4: an animation of 0:31 is a large file; -Start and -End cut a clip.',
        )
      }, 120000)

      it('dialogs: a preset first, the format left to it, "Save as preset" saves the values before the command', async () => {
        rmSync(presetFile(), { force: true })
        const dst = out()
        const clip = q(join(src, 'clip.mp4'))
        const values =
          "@{ Preset = 'GIF from clip'; Format = 'mp4'; Size = ''; Fit = 'Contain'; Upscale = $false; VideoCodec = 'auto'; Crf = 0; Speed = 'default'; Fps = 0; Hardware = 'none'; AudioCodec = 'auto'; AudioBitrate = ''; StripMetadata = $false; Where = 'Other panel'; Subfolder = 'converted'; NamePattern = '[N]'; Replace = $false; SaveAs = '' }"
        const line = (extra: string): Promise<string> => evaluate(`$v = ${values}; ${extra}; Get-MediaDialogCommand Convert $v (Get-Item ${clip}) $false ${q(dst)}`)
        expect(await line('')).toBe(`Convert-MediaItem ${clip} -Preset 'GIF from clip' -Destination ${q(dst)}`)
        expect(await line("$v.Format = 'webp'; $v.Fps = 6")).toBe(`Convert-MediaItem ${clip} -Preset 'GIF from clip' -Format webp -Fps 6 -Destination ${q(dst)}`)
        expect(await line("$v.SaveAs = 'Tiny GIF'; $v.Size = '200'")).toBe(
          `Save-MediaPreset 'Tiny GIF' @{ Format = 'gif'; Fps = 12; MaxSide = 200 } -For video; Convert-MediaItem ${clip} -Preset 'GIF from clip' -MaxSide 200 -Destination ${q(dst)}`,
        )
        const preview = JSON.parse(
          await evaluate(`$v = ${values}; $v.SaveAs = 'Tiny GIF'; Get-MediaDialogPreview Convert $v (Get-Item ${clip}) ${q(dst)} | Select-Object File, 'New name', Note, PcState | ConvertTo-Json -Compress -AsArray`),
        )
        expect(preview).toEqual([
          { File: 'clip.mp4', 'New name': 'clip.gif', Note: 'animated GIF, 320x240, 12 fps; no sound', PcState: 'changed' },
          { File: '', 'New name': '', Note: "Saves the preset 'Tiny GIF' (media-presets.psd1)", PcState: 'muted' },
        ])
        expect(readdirSync(dst)).toEqual([])
      }, 60000)
    })

    describe.skipIf(!hasFfmpeg)('columns and explain (#240)', () => {
      let av = ''
      const ff = (cwd: string, ...args: string[]): void => void execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd })
      const folder = (name: string): string => {
        const d = join(root, name)
        mkdirSync(d, { recursive: true })
        return d
      }
      const shown = (l: Listing): string[] => (l.columns ?? []).map((c) => c.name).filter((n) => MEDIA.includes(n))

      beforeAll(() => {
        av = folder('cols-av')
        ff(av, '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac', '-metadata', 'location=+46.9480+007.4474/', 'clip.mp4')
        ff(av, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '3', '-c:a', 'libmp3lame', 'tone.mp3')
        ff(av, '-f', 'lavfi', '-i', 'testsrc2=size=64x48', '-frames:v', '1', 'photo.png')
        writeFileSync(join(av, 'notes.txt'), 'x')
        ff(folder('cols-img'), '-f', 'lavfi', '-i', 'testsrc2=size=64x48', '-frames:v', '1', 'only.png')
        ff(folder('cols-music'), '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '2', '-c:a', 'libmp3lame', 'song.mp3')
        writeFileSync(join(folder('cols-none'), 'readme.txt'), 'x')
      }, 60000)

      it('shows Resolution, Duration, Codec and FPS where the folder holds such media, filled after the listing', async () => {
        const { l, cells } = await mediaCells(av)
        expect(l.tags).toEqual(expect.arrayContaining(['media-visual', 'media-av', 'media-video']))
        expect((l.columns ?? []).filter((c) => MEDIA.includes(c.name))).toEqual([
          { name: 'Resolution', width: 9, align: 'left', deferred: true },
          { name: 'Duration', width: 7, align: 'right', deferred: true },
          { name: 'Codec', width: 9, align: 'left', deferred: true },
          { name: 'FPS', width: 6, align: 'right', deferred: true },
        ])
        expect(cells).toEqual({
          Resolution: { 'clip.mp4': '320×240', 'photo.png': '64×48' },
          Duration: { 'clip.mp4': '0:03', 'tone.mp3': '0:03' },
          Codec: { 'clip.mp4': 'h264/aac', 'tone.mp3': 'mp3' },
          FPS: { 'clip.mp4': '25' },
        })

        // Only the columns a folder's media need; none in a folder without media.
        expect(shown((await mediaCells(join(root, 'cols-img'))).l)).toEqual(['Resolution'])
        const music = await mediaCells(join(root, 'cols-music'))
        expect(shown(music.l)).toEqual(['Duration', 'Codec'])
        expect(music.cells).toEqual({ Duration: { 'song.mp3': '0:02' }, Codec: { 'song.mp3': 'mp3' } })
        const none = await s.request('list', { path: join(root, 'cols-none') })
        expect(shown(none)).toEqual([])
        expect(none.tags ?? []).not.toContain('media-av')
      }, 60000)

      it('keeps the facts by path, size and time: a changed file is read again', async () => {
        await mediaCells(av)
        expect(await evaluate(`[bool]((Get-MediaColumnCache).Keys | Where-Object { $_ -like ${q(join(av, 'tone.mp3') + '|*')} })`)).toBe('True')
        ff(av, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '5', '-c:a', 'libmp3lame', 'tone.mp3')
        const { cells } = await mediaCells(av)
        expect(cells.Duration['tone.mp3']).toBe('0:05')
        expect(cells.Duration['clip.mp4']).toBe('0:03')
      }, 60000)

      it('Format-MediaCell: upright sizes, clock, codecs and frame rates', async () => {
        const cell = (info: string, column: string): Promise<string> => evaluate(`"$(Format-MediaCell ([pscustomobject]@{ ${info} }) ${column})"`)
        expect(await cell("Kind = 'video'; Width = 1920; Height = 1080; Rotation = 90", 'Resolution')).toBe('1080×1920')
        expect(await cell("Kind = 'video'; Duration = [TimeSpan]::new(1, 2, 3)", 'Duration')).toBe('1:02:03')
        expect(await cell("Kind = 'audio'; Duration = [TimeSpan]::FromSeconds(754.9)", 'Duration')).toBe('12:34')
        expect(await cell("Kind = 'image'; Duration = [TimeSpan]::FromSeconds(3)", 'Duration')).toBe('')
        expect(await cell("Kind = 'video'; VideoCodec = 'hevc'; AudioCodec = $null", 'Codec')).toBe('hevc')
        expect(await cell("Kind = 'video'; FrameRate = 29.97", 'FPS')).toBe('29.97')
      }, 30000)

      it('explains video and audio with ffprobe facts and its own instructions (Ctrl+Shift+F3)', async () => {
        const clip = join(av, 'clip.mp4')
        const d = await s.request('describe', { path: clip, maxBytes: 65536 })
        expect(d.describer).toBe('media-ffprobe')
        expect(d.instructions).toMatch(/^This is a video or audio file/)
        expect(d.instructions).toContain('Where it plays')
        expect(d.facts.summary).toMatch(/^Video, 320×240, h264\/aac, 0:03, /)
        const row = (label: string): string | undefined => d.facts.rows.find((r) => r.label === label)?.value
        expect(row('Video')).toMatch(/^h264 \(.+\), 320×240, 25 fps, yuv420p/)
        expect(row('Audio')).toMatch(/^aac \(LC\), mono, 48 kHz/)
        expect(row('Duration')).toBe('0:03')
        expect(Number(row('Bits per pixel'))).toBeGreaterThan(0)
        expect(row('Location')).toBe('in the metadata (left out here)')
        expect(d.facts.markdown).toContain('| 0 | video | h264')
        // The model's material is ffprobe's JSON, without the location.
        expect(d.text).toContain('"codec_name": "h264"')
        expect(d.text).not.toContain('46.9480')

        const tone = await s.request('describe', { path: join(av, 'tone.mp3'), maxBytes: 65536 })
        expect(tone.describer).toBe('media-ffprobe')
        expect(tone.facts.summary).toMatch(/^Audio, mp3, 0:0\d, /)
        // Images keep the app's own describer.
        expect((await s.request('describe', { path: join(av, 'photo.png'), maxBytes: 65536 })).describer).toBe('image')
      }, 60000)
    })

    describe('extras (#242)', () => {
      let src = ''
      let k = 0
      /** A fresh, empty output folder. */
      const out = (): string => {
        const d = join(root, `extras-${++k}`)
        mkdirSync(d, { recursive: true })
        return d
      }
      const rows = async (command: string): Promise<Record<string, unknown>[]> =>
        JSON.parse(await evaluate(`${command} | Select-Object Status, Name, Format, Engine, Note | ConvertTo-Json -Compress -AsArray`))
      /** An image's decoded pixels (as stored, not turned) as a hash, its size, and its EXIF orientation, GPS and software. */
      const look = async (file: string): Promise<{ pixels: string; size: string; orientation: number | null; gps: boolean; software: string | null }> =>
        JSON.parse(
          await evaluate(
            [
              `$s = [IO.File]::OpenRead(${q(file)})`,
              "try { $dec = [Windows.Media.Imaging.BitmapDecoder]::Create($s, [Windows.Media.Imaging.BitmapCreateOptions]'PreservePixelFormat, IgnoreColorProfile', [Windows.Media.Imaging.BitmapCacheOption]::OnLoad); $f = $dec.Frames[0]",
              '$c = [Windows.Media.Imaging.FormatConvertedBitmap]::new($f, [Windows.Media.PixelFormats]::Bgra32, $null, 0); $b = [byte[]]::new($f.PixelWidth * $f.PixelHeight * 4); $c.CopyPixels($b, $f.PixelWidth * 4, 0)',
              '$m = $f.Metadata; $get = { param($k) try { $m.GetQuery($k) } catch { $null } }',
              "[pscustomobject]@{ pixels = [Convert]::ToHexString([Security.Cryptography.SHA1]::HashData($b)); size = \"$($f.PixelWidth)x$($f.PixelHeight)\"; orientation = & $get '/app1/ifd/{ushort=274}'; gps = $null -ne (& $get '/app1/ifd/gps'); software = & $get '/app1/ifd/{ushort=305}' } | ConvertTo-Json -Compress",
              '} finally { $s.Dispose() }',
            ].join('; '),
          ),
        )
      const probe = (file: string, entries: string): string =>
        execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim()
      const pctmp = (dir: string): string[] => readdirSync(dir).filter((n) => n.includes('.pctmp'))

      beforeAll(async () => {
        // JPEGs of noise: gps.jpg (EXIF orientation 6 and GPS), soft.jpg (EXIF without an orientation: a software
        // tag), plain.jpg (none); a PNG with a text chunk (author) added by hand.
        src = join(root, 'extras-src')
        mkdirSync(src, { recursive: true })
        const script = [
          'Add-Type -AssemblyName PresentationCore, WindowsBase',
          '$r = [Random]::new(5); $px = [byte[]]::new(64 * 48 * 3); $r.NextBytes($px)',
          '$bmp = [Windows.Media.Imaging.BitmapSource]::Create(64, 48, 96, 96, [Windows.Media.PixelFormats]::Bgr24, $null, $px, 192)',
          'function Save-Jpeg($path, $md) { $e = [Windows.Media.Imaging.JpegBitmapEncoder]::new(); $e.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bmp, $null, $md, $null)); $f = [IO.File]::Create($path); $e.Save($f); $f.Dispose() }',
          "$md = [Windows.Media.Imaging.BitmapMetadata]::new('jpg'); $md.SetQuery('/app1/ifd/{ushort=274}', [uint16]6); $md.SetQuery('/app1/ifd/gps/{ushort=1}', 'N')",
          `Save-Jpeg ${q(join(src, 'gps.jpg'))} $md`,
          "$md = [Windows.Media.Imaging.BitmapMetadata]::new('jpg'); $md.SetQuery('/app1/ifd/{ushort=305}', 'MyApp')",
          `Save-Jpeg ${q(join(src, 'soft.jpg'))} $md`,
          `Save-Jpeg ${q(join(src, 'plain.jpg'))} $null`,
          '$png = [Windows.Media.Imaging.PngBitmapEncoder]::new(); $png.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bmp))',
          `$f = [IO.File]::Create(${q(join(src, 'text.png'))}); $png.Save($f); $f.Dispose()`,
        ].join('; ')
        expect(await evaluate(`try { ${script}; 'ok' } catch { $_.Exception.Message }`)).toBe('ok')
        // A tEXt chunk before IEND (the last 12 bytes).
        const png = readFileSync(join(src, 'text.png'))
        const body = Buffer.concat([Buffer.from('tEXt'), Buffer.from('Author\0Someone', 'latin1')])
        const chunk = Buffer.alloc(12 + body.length - 4)
        chunk.writeUInt32BE(body.length - 4, 0)
        body.copy(chunk, 4)
        chunk.writeUInt32BE(crc32(body), 4 + body.length)
        writeFileSync(join(src, 'text.png'), Buffer.concat([png.subarray(0, png.length - 12), chunk, png.subarray(png.length - 12)]))
      }, 30000)

      it('ImageOrientation.Compose: a mirror and a clockwise turn of the picture as shown, as EXIF orientations', async () => {
        const compose = (o: number, flip: string | null, rotate: number): Promise<string> =>
          evaluate(`[PwshCommander.Bridge.ImageOrientation]::Compose(${o}, ${flip ? q(flip) : '$null'}, ${rotate})`)
        expect(await compose(1, null, 90)).toBe('6')
        expect(await compose(6, null, 90)).toBe('3')
        expect(await compose(6, null, 270)).toBe('1')
        expect(await compose(8, null, -90)).toBe('3')
        expect(await compose(1, 'Horizontal', 0)).toBe('2')
        expect(await compose(1, 'Vertical', 0)).toBe('4')
        expect(await compose(6, 'Horizontal', 90)).toBe('2')
        expect(await compose(2, 'Horizontal', 0)).toBe('1')
      })

      it('Edit-PcImageMetadata -Strip: EXIF and GPS out of a JPEG, the picture untouched, its orientation kept; dates kept', async () => {
        const dst = out()
        await evaluate(`(Get-Item ${q(join(src, 'gps.jpg'))}).LastWriteTime = [datetime]'2020-01-02T03:04:05'`)
        const result = await rows(`Edit-PcImageMetadata ${q(join(src, 'gps.jpg'))}, ${q(join(src, 'soft.jpg'))}, ${q(join(src, 'plain.jpg'))} -Strip -Destination ${q(dst)}`)
        expect(result).toEqual([
          { Status: 'Converted', Name: 'gps.jpg', Format: 'Jpeg', Engine: 'lossless', Note: 'removed EXIF; orientation kept' },
          { Status: 'Converted', Name: 'soft.jpg', Format: 'Jpeg', Engine: 'lossless', Note: 'removed EXIF' },
          { Status: 'Converted', Name: 'plain.jpg', Format: 'Jpeg', Engine: 'lossless', Note: 'nothing to change' },
        ])
        const [before, after] = [await look(join(src, 'gps.jpg')), await look(join(dst, 'gps.jpg'))]
        expect(after).toMatchObject({ pixels: before.pixels, orientation: 6, gps: false })
        expect(before).toMatchObject({ orientation: 6, gps: true })
        expect((await look(join(dst, 'soft.jpg'))).software).toBeNull()
        expect(await evaluate(`(Get-Item ${q(join(dst, 'gps.jpg'))}).LastWriteTime.ToString('s')`)).toBe('2020-01-02T03:04:05')
        expect(pctmp(dst)).toEqual([])
      })

      it('Edit-PcImageMetadata -Rotate/-Flip turns a JPEG by its flag: the value changed, added to EXIF, or a new EXIF block', async () => {
        const dst = out()
        const result = await rows(`Edit-PcImageMetadata ${q(join(src, 'gps.jpg'))}, ${q(join(src, 'soft.jpg'))}, ${q(join(src, 'plain.jpg'))} -Rotate 90 -Destination ${q(dst)}`)
        expect(result.map((r) => r.Note)).toEqual(['orientation 6 → 3', 'orientation 1 → 6', 'orientation 1 → 6'])
        for (const name of ['gps.jpg', 'soft.jpg', 'plain.jpg']) expect((await look(join(dst, name))).pixels).toBe((await look(join(src, name))).pixels)
        expect(await look(join(dst, 'gps.jpg'))).toMatchObject({ orientation: 3, gps: true })
        expect(await look(join(dst, 'soft.jpg'))).toMatchObject({ orientation: 6, software: 'MyApp' })
        expect(await look(join(dst, 'plain.jpg'))).toMatchObject({ orientation: 6 })
        const [mirrored] = await rows(`Edit-PcImageMetadata ${q(join(src, 'gps.jpg'))} -Flip Horizontal -Rotate 90 -Strip -Destination ${q(dst)} -NamePattern '[N]_m'`)
        expect(mirrored).toMatchObject({ Name: 'gps_m.jpg', Note: 'removed EXIF; orientation 6 → 2' })
        expect(await look(join(dst, 'gps_m.jpg'))).toMatchObject({ orientation: 2, gps: false })
      })

      it('Edit-PcImageMetadata: PNG text chunks out; only JPEG turns; what it cannot do is an error per file', async () => {
        const dst = out()
        const [png] = await rows(`Edit-PcImageMetadata ${q(join(src, 'text.png'))} -Strip -Destination ${q(dst)}`)
        expect(png).toMatchObject({ Status: 'Converted', Format: 'Png', Note: 'removed text' })
        expect(readFileSync(join(dst, 'text.png')).includes('Someone')).toBe(false)
        expect((await look(join(dst, 'text.png'))).pixels).toBe((await look(join(src, 'text.png'))).pixels)
        const error = async (command: string): Promise<string> => evaluate(`"$(${command} 2>&1)"`)
        expect(await error(`Edit-PcImageMetadata ${q(join(src, 'text.png'))} -Rotate 90 -Destination ${q(dst)}`)).toBe(
          'text.png: Only JPEG turns without re-encoding (by its orientation flag); PNG is re-encoded (Convert-PcImage -Rotate -Flip).',
        )
        expect(await error(`Edit-PcImageMetadata ${q(join(base, 'notes.txt'))} -Strip -Destination ${q(dst)}`)).toBe('notes.txt: Only JPEG, PNG and WebP are edited without re-encoding.')
        expect(await error(`Edit-PcImageMetadata ${q(join(src, 'plain.jpg'))} -Strip`)).toMatch(/^Would replace the image itself: .*plain\.jpg \(choose another folder or name, or -ReplaceOriginal\)\.$/)
        expect(await evaluate(`try { Edit-PcImageMetadata ${q(join(src, 'plain.jpg'))} -Rotate 45 } catch { $_.Exception.Message }`)).toBe('-Rotate turns by 90, 180 or 270 degrees, not 45.')
        expect(await evaluate(`try { Edit-PcImageMetadata ${q(join(src, 'plain.jpg'))} } catch { $_.Exception.Message }`)).toBe('Give -Strip, -Rotate or -Flip.')
      })

      it.skipIf(!hasFfmpeg)('Edit-PcImageMetadata: WebP loses its EXIF chunk and flag, and still decodes', async () => {
        const dst = out()
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x48', '-frames:v', '1', join(dst, 'simple.webp')])
        // An extended WebP: VP8X (EXIF flag, canvas 64×48), the picture, an EXIF chunk.
        const simple = readFileSync(join(dst, 'simple.webp'))
        const vp8x = Buffer.alloc(18)
        vp8x.write('VP8X', 0, 'latin1')
        vp8x.writeUInt32LE(10, 4)
        vp8x.writeUInt8(0x08, 8)
        vp8x.writeUIntLE(63, 12, 3)
        vp8x.writeUIntLE(47, 15, 3)
        const exif = Buffer.concat([Buffer.from('EXIF', 'latin1'), Buffer.from([14, 0, 0, 0]), Buffer.from('MM\0*\0\0\0\x08\0\0\0\0\0\0', 'latin1')])
        const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), vp8x, simple.subarray(12), exif])
        const riff = Buffer.alloc(8)
        riff.write('RIFF', 0, 'latin1')
        riff.writeUInt32LE(body.length, 4)
        writeFileSync(join(dst, 'tagged.webp'), Buffer.concat([riff, body]))
        const [webp] = await rows(`Edit-PcImageMetadata ${q(join(dst, 'tagged.webp'))} -Strip -NamePattern '[N]_clean'`)
        expect(webp).toMatchObject({ Status: 'Converted', Format: 'Webp', Note: 'removed EXIF' })
        const clean = readFileSync(join(dst, 'tagged_clean.webp'))
        expect(clean.includes('EXIF')).toBe(false)
        expect(clean.readUInt8(20) & 0x08).toBe(0)
        expect(clean.readUInt32LE(4)).toBe(clean.length - 8)
        expect(probe(join(dst, 'tagged_clean.webp'), 'stream=width,height')).toBe('64,48')
      }, 30000)

      it('Convert-PcImage -Rotate -Flip: the upright picture turned and mirrored; -AllowLarger with -SkipLarger is refused', async () => {
        const dst = out()
        const [turned] = JSON.parse(
          await evaluate(`Convert-PcImage ${q(join(base, 'alpha.png'))} -Format Png -Rotate 90 -Flip Horizontal -Destination ${q(dst)} | Select-Object Width, Height | ConvertTo-Json -Compress -AsArray`),
        )
        expect(turned).toEqual({ Width: 3, Height: 4 })
        // photo.jpg is shown turned 90° (orientation 6): 3×4 upright, 4×3 after another 90°.
        const [photo] = JSON.parse(await evaluate(`Convert-PcImage ${q(join(base, 'photo.jpg'))} -Format Png -Rotate 90 -Destination ${q(dst)} | Select-Object Width, Height | ConvertTo-Json -Compress -AsArray`))
        expect(photo).toEqual({ Width: 4, Height: 3 })
        expect(await evaluate(`try { Convert-PcImage ${q(join(base, 'alpha.png'))} -Format Png -Rotate 30 } catch { $_.Exception.Message }`)).toBe('-Rotate turns by 90, 180 or 270 degrees, not 30.')
        expect(await evaluate(`try { Convert-PcImage ${q(join(base, 'alpha.png'))} -Format Png -SkipLarger -AllowLarger } catch { $_.Exception.Message }`)).toBe('Give -SkipLarger or -AllowLarger, not both.')
      })

      it('Set-MediaOrientation: JPEG by its flag, PNG written again turned, named by the turn; audio is an error', async () => {
        const dst = out()
        cpSync(join(base, 'alpha.png'), join(dst, 'alpha.png'))
        const said = await evaluate(`Set-MediaOrientation ${q(join(src, 'gps.jpg'))}, ${q(join(dst, 'alpha.png'))} -Rotate 90 -Destination ${q(dst)} *>&1`)
        expect(said).toBe(`Turned 2 files in ${dst}.\r\n  gps_r90.jpg: orientation 6 → 3`)
        expect(await info([join(dst, 'gps_r90.jpg'), join(dst, 'alpha_r90.png')])).toMatchObject([
          { Width: 64, Height: 48, Orientation: 3, Rotation: 180 },
          { Width: 3, Height: 4 },
        ])
        const [flipped] = await rows(`Set-MediaOrientation ${q(join(src, 'plain.jpg'))} -Flip Vertical -Destination ${q(dst)} -PassThru`)
        expect(flipped).toMatchObject({ Name: 'plain_flipV.jpg', Engine: 'lossless', Note: 'orientation 1 → 4' })
        expect(await evaluate(`try { Set-MediaOrientation ${q(join(src, 'plain.jpg'))} } catch { $_.Exception.Message }`)).toBe('Give -Rotate 90|180|270 and/or -Flip Horizontal|Vertical.')
      })

      it('-ReplaceOriginal: a JPEG turned in place (the original to the Recycle Bin), a clean file left alone', async () => {
        const dst = out()
        cpSync(join(src, 'gps.jpg'), join(dst, 'photo.jpg'))
        const pixels = (await look(join(dst, 'photo.jpg'))).pixels
        expect(await evaluate(`Set-MediaOrientation ${q(join(dst, 'photo.jpg'))} -Rotate 270 -ReplaceOriginal *>&1`)).toBe(
          'Turned 1 file in place; originals in the Recycle Bin.\r\n  photo.jpg: orientation 6 → 1',
        )
        expect(await look(join(dst, 'photo.jpg'))).toMatchObject({ pixels, orientation: 1, gps: true })
        expect(await evaluate(`Remove-MediaMetadata ${q(join(dst, 'photo.jpg'))} -ReplaceOriginal *>&1`)).toBe('Removed metadata from 1 file in place; originals in the Recycle Bin.\r\n  photo.jpg: removed EXIF')
        expect(await evaluate(`Remove-MediaMetadata ${q(join(dst, 'photo.jpg'))} -ReplaceOriginal *>&1`)).toBe('Left alone: 1 (nothing to change): photo.jpg.')
        expect(readdirSync(dst)).toEqual(['photo.jpg'])
      }, 30000)

      it('Remove-MediaMetadata: clean copies named _clean; GIF is an error with a way out', async () => {
        const dst = out()
        const said = await evaluate(`Remove-MediaMetadata ${q(join(src, 'gps.jpg'))}, ${q(join(src, 'text.png'))} -Destination ${q(dst)} *>&1`)
        expect(said).toBe(`Removed metadata from 2 files in ${dst}.\r\n  gps_clean.jpg: removed EXIF; orientation kept\r\n  text_clean.png: removed text`)
        writeFileSync(join(dst, 'anim.gif'), 'GIF89a')
        expect(await evaluate(`"$(Remove-MediaMetadata ${q(join(dst, 'anim.gif'))} 2>&1)"`)).toBe(
          'GIF is not cleaned here: anim.gif (Convert-MediaItem -Format png -StripMetadata writes a copy without metadata).',
        )
      })

      describe.skipIf(!hasFfmpeg)('video and audio', () => {
        let av = ''
        beforeAll(() => {
          av = join(root, 'extras-av')
          mkdirSync(av, { recursive: true })
          const ff = (...args: string[]): void => void execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: av })
          ff(
            '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '2',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-metadata', 'title=Secret', '-metadata', 'location=+46.9+007.4/', '-metadata:s:a:0', 'language=fre', 'clip.mp4',
          )
          ff('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', 'mute.mp4')
          ff('-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '2', '-c:a', 'libmp3lame', '-metadata', 'artist=Someone', 'tone.mp3')
        }, 60000)

        it('Remove-MediaMetadata copies the streams without tags; the language stays', async () => {
          const dst = out()
          const said = await evaluate(`Remove-MediaMetadata ${q(join(av, 'clip.mp4'))}, ${q(join(av, 'tone.mp3'))} -Destination ${q(dst)} *>&1`)
          expect(said).toMatch(/^Removed metadata from 2 files in .*extras-\d+\.$/m)
          expect(said).toMatch(/^ {2}clip_clean\.mp4: removed location, .*title; streams copied$/m)
          expect(said).toMatch(/^ {2}tone_clean\.mp3: removed artist; streams copied$/m)
          expect(probe(join(dst, 'clip_clean.mp4'), 'format_tags=title,location')).toBe('')
          expect(probe(join(dst, 'clip_clean.mp4'), 'stream=codec_name:stream_tags=language').split(/\r?\n/)).toEqual(['h264,und', 'aac,fre'])
          expect(probe(join(dst, 'tone_clean.mp3'), 'format_tags=artist')).toBe('')
        }, 60000)

        it('Set-MediaOrientation turns a video by its rotation flag (added to the one it has); a mirror is encoded again', async () => {
          const dst = out()
          const [turned] = await rows(`Set-MediaOrientation ${q(join(av, 'clip.mp4'))} -Rotate 90 -Destination ${q(dst)} -PassThru`)
          expect(turned).toMatchObject({ Status: 'Converted', Name: 'clip_r90.mp4', Note: 'shown turned 90° (rotation flag, no re-encode)' })
          expect(probe(join(dst, 'clip_r90.mp4'), 'stream_side_data=rotation')).toBe('-90')
          expect(await evaluate(`Set-MediaOrientation ${q(join(dst, 'clip_r90.mp4'))} -Rotate 90 -ReplaceOriginal *>&1`)).toMatch(/^Turned 1 file in place; originals in the Recycle Bin\.\r\n {2}clip_r90\.mp4: shown turned 180°/)
          expect(probe(join(dst, 'clip_r90.mp4'), 'stream_side_data=rotation')).toBe('-180')
          const [mirrored] = await rows(`Set-MediaOrientation ${q(join(av, 'clip.mp4'))} -Flip Horizontal -Destination ${q(dst)} -PassThru`)
          expect(mirrored).toMatchObject({ Name: 'clip_flipH.mp4', Note: 'video h264 (libx264 crf 24), audio copied; encoded again to turn or mirror it' })
          expect(await evaluate(`"$(Set-MediaOrientation ${q(join(av, 'tone.mp3'))} -Rotate 90 -Destination ${q(dst)} 2>&1)"`)).toBe('Audio has no picture to turn: tone.mp3.')
          expect(pctmp(dst)).toEqual([])
        }, 90000)

        it('Export-MediaAudio: the track copied into the format that takes it, or encoded; errors for audio and silent video', async () => {
          const dst = out()
          const said = await evaluate(`Export-MediaAudio ${q(join(av, 'clip.mp4'))} -Destination ${q(dst)} *>&1`)
          expect(said).toBe(`Extracted the audio of 1 file in ${dst}.\r\n  clip.m4a: remux, no re-encode`)
          expect(probe(join(dst, 'clip.m4a'), 'stream=codec_name')).toBe('aac')
          const [mp3] = await rows(`Export-MediaAudio ${q(join(av, 'clip.mp4'))} -Format mp3 -AudioBitrate 96k -Destination ${q(dst)} -PassThru`)
          expect(mp3).toMatchObject({ Status: 'Converted', Name: 'clip.mp3', Note: 'audio mp3 96k' })
          const errors = await evaluate(`Export-MediaAudio ${q(join(av, 'tone.mp3'))}, ${q(join(av, 'mute.mp4'))} -Destination ${q(dst)} 2>&1 | ForEach-Object { "$_" }`)
          expect(errors.split(/\r?\n/)).toEqual(['Already audio: tone.mp3 (Convert-MediaItem -Format mp3 changes its format).', 'mute.mp4: No audio.'])
        }, 60000)

        it('New-MediaContactSheet: a grid of frames per video, the plan with -WhatIf; audio is an error', async () => {
          const dst = out()
          const sheet = async (command: string): Promise<Record<string, unknown>[]> =>
            JSON.parse(await evaluate(`${command} | Select-Object Status, Name, Width, Height, Note | ConvertTo-Json -Compress -AsArray`))
          expect(await sheet(`New-MediaContactSheet ${q(join(av, 'clip.mp4'))} -Destination ${q(dst)} -WhatIf`)).toEqual([
            { Status: 'WhatIf', Name: 'clip_sheet.jpg', Width: null, Height: null, Note: '16 frames, 4 across' },
          ])
          expect(readdirSync(dst)).toEqual([])
          // 6 frames, 3 across, 160 wide (gap 4): 3 × 164 + 4 wide; each frame 160 × 120.
          const [row] = await sheet(`New-MediaContactSheet ${q(join(av, 'clip.mp4'))}, ${q(join(av, 'mute.mp4'))} -Count 6 -Columns 3 -TileWidth 160 -Destination ${q(dst)} -PassThru`)
          expect(row).toMatchObject({ Status: 'Converted', Name: 'clip_sheet.jpg', Width: 496, Note: '6 frames, 3 across' })
          expect(row.Height as number).toBeGreaterThan(2 * 120 + 12)
          expect(probe(join(dst, 'clip_sheet.jpg'), 'stream=width,height')).toBe(`496,${row.Height}`)
          expect(readdirSync(dst).sort()).toEqual(['clip_sheet.jpg', 'mute_sheet.jpg'])
          const said = await evaluate(`New-MediaContactSheet ${q(join(av, 'clip.mp4'))} -Count 4 -NoCaption -Format png -Destination ${q(dst)} *>&1`)
          expect(said).toMatch(/^Contact sheet: .*clip_sheet\.png \(4 frames, 4 across, 1320 × \d+\)\.$/)
          expect(await evaluate(`"$(New-MediaContactSheet ${q(join(av, 'tone.mp3'))} -Destination ${q(dst)} 2>&1)"`)).toBe('Audio has no pictures for a contact sheet: tone.mp3.')
          expect(readdirSync(tmpdir()).filter((n) => n.startsWith('pc-media-sheet-'))).toEqual([])
        }, 90000)
      })

      it('New-MediaContactSheet: the selected images on one sheet named after their folder, upright, next to them', async () => {
        const dir = out()
        for (const n of ['plain.jpg', 'gps.jpg', 'text.png']) copyFileSync(join(src, n), join(dir, n))
        const name = `${basename(dir)}_sheet.jpg`
        const [row] = JSON.parse(
          await evaluate(
            `New-MediaContactSheet ${['plain.jpg', 'gps.jpg', 'text.png'].map((n) => q(join(dir, n))).join(', ')} -TileWidth 64 -Columns 2 -PassThru | Select-Object Status, Name, Width, Height, Note | ConvertTo-Json -Compress -AsArray`,
          ),
        )
        // 2 × (64 + 4) + 4 wide; two rows of 48-high cells.
        expect(row).toMatchObject({ Status: 'Converted', Name: name, Width: 140, Note: '3 images, 2 across' })
        expect((await look(join(dir, name))).size).toBe(`140x${row.Height}`)
        expect(readdirSync(dir).sort()).toEqual([name, 'gps.jpg', 'plain.jpg', 'text.png'])
        // Again with -Force: written over without a question.
        expect(await evaluate(`(New-MediaContactSheet ${q(join(dir, 'plain.jpg'))} -Force -PassThru).Status`)).toBe('Converted')
        // One new file in the active panel's folder: the cursor goes to it (Select-PcItem -Cursor).
        s.setSelection({ dir, provider: 'FileSystem', selected: [], cursor: null }, { dir: root, provider: 'FileSystem', selected: [], cursor: null })
        const moved = waitFor(s, 'select')
        await evaluate(`New-MediaContactSheet ${q(join(dir, 'plain.jpg'))} -Force *>&1`)
        expect(await moved).toMatchObject({ side: 'active', names: [name], dir: null, cursor: true })
      }, 60000)

      it('puts Rotate ▸, Remove metadata and Extract audio in the item menu, after Reduce size, and in the palette', async () => {
        const { def } = loaded
        expect(def.menu.filter((m) => m.menu === 'Rotate').map((m) => [m.title, m.action])).toEqual([
          ['90° right', 'media-rotate-right'],
          ['90° left', 'media-rotate-left'],
          ['180°', 'media-rotate-180'],
          ['Flip horizontal', 'media-flip-horizontal'],
          ['Flip vertical', 'media-flip-vertical'],
        ])
        expect(def.commands.find((c) => c.name === 'media-rotate-right')).toMatchObject({ title: 'Rotate: 90° clockwise', script: 'Set-MediaOrientation $selPaths -Rotate 90 -ReplaceOriginal' })
        expect(def.commands.find((c) => c.name === 'media-strip')).toMatchObject({ title: 'Remove metadata', script: 'Remove-MediaMetadata $selPaths' })
        expect(def.commands.find((c) => c.name === 'media-extract-audio')).toMatchObject({ title: 'Extract audio', script: 'Export-MediaAudio $selPaths' })
        const rotate = def.menu.find((m) => m.menu === 'Rotate')
        expect(rotate?.ext).toEqual(expect.arrayContaining(['jpg', 'png', 'mp4', 'webm']))
        expect(rotate?.ext).not.toContain('mp3')
        expect(def.menu.find((m) => m.title === 'Remove metadata')?.ext).toEqual(expect.arrayContaining(['jpg', 'png', 'webp', 'mp4', 'mp3']))
        expect(def.menu.find((m) => m.title === 'Remove metadata')?.ext).not.toContain('gif')
        expect(def.menu.find((m) => m.title === 'Extract audio')?.ext).toEqual(expect.arrayContaining(['mp4', 'mkv']))
        expect(def.menu.find((m) => m.title === 'Extract audio')?.ext).not.toContain('jpg')
        const titles = def.menu.map((m) => `${m.menu ?? ''}:${m.title ?? '-'}`)
        expect(titles.indexOf('Rotate:90° right')).toBe(titles.indexOf('Reduce size:Custom…') + 1)
        expect(titles.indexOf(':Remove metadata')).toBe(titles.indexOf('Rotate:Flip vertical') + 1)
        expect(titles.indexOf(':Extract audio')).toBe(titles.indexOf(':Remove metadata') + 1)
        expect(titles.indexOf(':Contact sheet')).toBe(titles.indexOf(':Extract audio') + 1)
        expect(def.commands.find((c) => c.name === 'media-contact-sheet')).toMatchObject({ title: 'Contact sheet', script: 'New-MediaContactSheet $selPaths' })
        expect(def.menu.find((m) => m.title === 'Contact sheet')?.ext).toEqual(expect.arrayContaining(['jpg', 'png', 'mp4', 'mkv']))
        expect(def.menu.find((m) => m.title === 'Contact sheet')?.ext).not.toContain('mp3')
        // The menu's own separator closes the block.
        expect(titles[titles.indexOf(':Contact sheet') + 1]).toBe(':-')
      })
    })

    describe('agent (#241)', () => {
      const agentMd = (): string => readFileSync(join(copy, 'agent.md'), 'utf8').replace(/\r\n/g, '\n').trim()

      it("sends its agent.md with the plugins, for the agent's list of commands", () => {
        const media = loaded.plugins.find((p) => p.name === 'Media')
        expect(media?.agent).toBe(agentMd())
        expect(media?.agent?.length).toBeLessThanOrEqual(8000)
        for (const s of ['Get-MediaInfo', 'Convert-MediaItem', 'Resize-MediaItem', 'Compress-MediaItem', '-ReplaceOriginal', '-WhatIf', '-TargetSize', 'Messenger < 25 MB']) {
          expect(media?.agent, s).toContain(s)
        }
      })

      it('names only commands, parameters and presets that exist', async () => {
        // Each -Param in a bullet belongs to the nearest command named before it there; before any, to all three.
        const all = ['Convert-MediaItem', 'Resize-MediaItem', 'Compress-MediaItem']
        const wanted = new Map<string, Set<string>>()
        const want = (c: string, p: string): void => void wanted.set(c, (wanted.get(c) ?? new Set<string>()).add(p))
        for (const bullet of agentMd().split(/\n(?=- )/)) {
          let cmd: string | null = null
          for (const [, span] of bullet.matchAll(/`([^`]+)`/g)) {
            const named = /^((?:Get|Convert|Resize|Compress|Remove|Set|Export|New)-Media\w+)/.exec(span)
            if (named) {
              cmd = named[1]
              wanted.set(cmd, wanted.get(cmd) ?? new Set<string>())
            }
            for (const [, p] of span.matchAll(/(?:^|[\s|/[])-([A-Za-z]\w*)/g)) for (const c of cmd ? [cmd] : all) want(c, p)
          }
        }
        expect([...wanted.keys()]).toEqual(expect.arrayContaining(['Get-MediaInfo', ...all, 'Remove-MediaMetadata', 'Set-MediaOrientation', 'Export-MediaAudio', 'New-MediaContactSheet']))
        const missing = JSON.parse(
          await evaluate(
            `$w = ConvertFrom-Json ${q(JSON.stringify(Object.fromEntries([...wanted].map(([c, p]) => [c, [...p]]))))} -AsHashtable; ` +
              '$out = @(foreach ($c in $w.Keys) { $cmd = Get-Command $c -ErrorAction Ignore; if (-not $cmd) { $c; continue }; foreach ($p in $w[$c]) { if (-not $cmd.Parameters.ContainsKey($p)) { "$c -$p" } } }); ConvertTo-Json -Compress -InputObject $out',
          ),
        )
        expect(missing).toEqual([])
        // Preset names: quoted on one line, after a space or a bracket (not an apostrophe), starting with a capital.
        const presets = [...agentMd().matchAll(/(?:^|[\s(])'([A-Z][^'\n]*)'/g)].map(([, n]) => n)
        expect(presets).toEqual(expect.arrayContaining(['Web image', 'Messenger < 25 MB']))
        const shipped: string[] = JSON.parse(await evaluate('ConvertTo-Json -Compress -InputObject @(Get-MediaPreset | ForEach-Object Name)'))
        expect(presets.filter((p) => !shipped.includes(p))).toEqual([])
      }, 30000)

      it('has no agent entry of its own: the item menu\'s "Ask the agent…" sends the selection', () => {
        expect(loaded.def.commands.find((c) => c.name === 'media-ask-agent')).toBeUndefined()
        expect(loaded.def.menu.find((m) => m.title === 'Ask the agent to convert…')).toBeUndefined()
        expect(loaded.def.menu.find((m) => m.title === 'Ask the agent…')).toMatchObject({ prompt: 'About the selected items: ', edit: true })
      })
    })
  })
})
