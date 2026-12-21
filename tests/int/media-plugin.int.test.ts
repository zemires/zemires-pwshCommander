// Integration test (pnpm test:int): the shipped Media plugin (#232): Get-MediaInfo by Windows (WIC) and ffprobe,
// Get-MediaTool, and the hint when ffmpeg is missing. The ffprobe cases need ffmpeg on PATH and are skipped without.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { q } from '../../src/renderer/src/lib/ps'
import { testsDir } from './helpers'
import { evaluate, reload, root, s, userDir, usePluginSession } from './pluginSession'

const hasFfmpeg = ((): boolean => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

/** The properties of Media.Info the tests compare, as JSON (Duration in seconds). */
const FIELDS =
  'Name, Kind, Format, Width, Height, @{ n = "Seconds"; e = { $_.Duration.TotalSeconds } }, FrameRate, VideoCodec, AudioCodec, AudioChannels, Rotation, HasAlpha, HasExif, HasGps, Orientation, Frames, Engine'

describe('plugins', () => {
  usePluginSession()

  describe('Media (shipped)', () => {
    let copy = ''
    let base = ''
    const none = { dir: root, provider: 'FileSystem', selected: [], cursor: null }
    const info = async (paths: string[]): Promise<Record<string, unknown>[]> =>
      JSON.parse(await evaluate(`Get-MediaInfo ${paths.map(q).join(', ')} | Select-Object ${FIELDS} | ConvertTo-Json -Compress -AsArray`))

    beforeAll(async () => {
      base = join(root, 'media')
      mkdirSync(base, { recursive: true })
      copy = join(userDir, 'Media')
      cpSync(resolve(testsDir, '../resources/plugins/Media'), copy, { recursive: true })
      const { def, plugins } = await reload()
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
  })
})
