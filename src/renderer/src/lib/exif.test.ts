import { describe, expect, it } from 'vitest'
import { apertureText, biasText, cameraText, dateText, filmSimulation, gpsField, infoFields, shutterText } from './exif'

describe('exif', () => {
  it('names Fujifilm film simulations, monochrome ones from Saturation', () => {
    expect(filmSimulation(0x0, 0x80)).toBe('Provia / Standard')
    expect(filmSimulation(0x120, 0)).toBe('Astia / Soft')
    expect(filmSimulation(0x200)).toBe('Velvia / Vivid')
    expect(filmSimulation(0x600)).toBe('Classic Chrome')
    expect(filmSimulation(0x800)).toBe('Classic Neg.')
    expect(filmSimulation(0xa00)).toBe('Nostalgic Neg.')
    expect(filmSimulation(0x700)).toBe('Eterna / Cinema')
    expect(filmSimulation(0x0, 0x500)).toBe('Acros')
    expect(filmSimulation(undefined, 0x502)).toBe('Acros + Ye Filter')
    expect(filmSimulation(0x0, 0x310)).toBe('Sepia')
    expect(filmSimulation(0xc00)).toBe('Unknown (0xc00)')
    expect(filmSimulation()).toBeNull()
    // A colour saturation (normal, high…) is no simulation of its own.
    expect(filmSimulation(undefined, 0x100)).toBeNull()
  })

  it('formats exposure values', () => {
    expect(shutterText([10, 2500])).toBe('1/250 s')
    expect(shutterText([1, 8000])).toBe('1/8000 s')
    expect(shutterText([10, 30])).toBe('1/3 s')
    expect(shutterText([5, 10])).toBe('1/2 s')
    expect(shutterText([17, 10])).toBe('1.7 s')
    expect(shutterText([200, 10])).toBe('20 s')
    expect(shutterText([0, 1])).toBe('')
    expect(apertureText(2.8)).toBe('f/2.8')
    expect(apertureText(1.4)).toBe('f/1.4')
    expect(apertureText(11)).toBe('f/11')
    expect(apertureText(4)).toBe('f/4')
    expect(biasText(2 / 3)).toBe('+0.7 EV')
    expect(biasText(-4 / 3)).toBe('−1.3 EV')
    expect(biasText(0)).toBe('0 EV')
  })

  it('formats camera, date and place', () => {
    expect(cameraText('Canon', 'Canon EOS-1Ds Mark III')).toBe('Canon EOS-1Ds Mark III')
    expect(cameraText('FUJIFILM', 'X-Pro3')).toBe('FUJIFILM X-Pro3')
    expect(cameraText('NIKON CORPORATION', 'NIKON Z 8')).toBe('NIKON Z 8')
    expect(cameraText(undefined, 'X')).toBe('X')
    expect(dateText('2026:01:03 14:22:05', '+01:00')).toBe('2026-01-03 14:22:05 +01:00')
    expect(dateText('odd')).toBe('odd')
    const g = gpsField(46.7786, -9.6747)
    expect(g.value).toBe('46.77860° N, 9.67470° W')
    expect(g.href).toMatch(/^https:\/\/www\.openstreetmap\.org\/\?mlat=46\.778600&mlon=-9\.674700/)
  })

  it('lists the fields a file has, in order', () => {
    const f = infoFields({
      make: 'FUJIFILM',
      model: 'X-Pro3',
      lens: 'XF23mmF1.4 R',
      filmMode: 0x600,
      saturation: 0,
      focal: 23,
      focal35: 35,
      fNumber: 5.6,
      exposure: [10, 2500],
      iso: 320,
      bias: 0,
      flash: 0x10,
      date: '2021:09:04 10:56:28',
      lat: 0,
      lon: 0,
    })
    expect(f.map((x) => `${x.label}: ${x.value}`)).toEqual([
      'Camera: FUJIFILM X-Pro3',
      'Lens: XF23mmF1.4 R',
      'Film simulation: Classic Chrome',
      'Focal length: 23 mm (35 mm in 35 mm)',
      'Aperture: f/5.6',
      'Shutter: 1/250 s',
      'ISO: 320',
      'Exposure comp.: 0 EV',
      'Flash: Did not fire',
      'Taken: 2021-09-04 10:56:28',
    ])
    // No flash function, a focal length already in 35 mm, no location at 0/0.
    expect(infoFields({ flash: 0x20, focal: 50, focal35: 50 }).map((x) => x.value)).toEqual(['50 mm'])
    expect(infoFields({})).toEqual([])
  })
})
