// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { popupOpen, popupSelector, wrapStop } from './focusTrap'

const closed = { contextMenu: null, dialog: null, goto: null, list: null, jobsOpen: false }

describe('popupSelector', () => {
  it('is null while no popup is open', () => {
    expect(popupSelector(closed)).toBeNull()
    expect(popupOpen(closed)).toBe(false)
  })
  it('knows every popup', () => {
    for (const open of [{ contextMenu: {} }, { dialog: {} }, { goto: {} }, { list: {} }, { jobsOpen: true }]) {
      expect(popupOpen({ ...closed, ...open })).toBe(true)
    }
  })
  it('takes the topmost: item menu, dialog, list, jobs', () => {
    const all = { contextMenu: {}, dialog: {}, goto: null, list: {}, jobsOpen: true }
    expect(popupSelector(all)).toBe('.ctx-menu')
    expect(popupSelector({ ...all, contextMenu: null })).toBe('.overlay > .dialog')
    expect(popupSelector({ ...all, contextMenu: null, dialog: null })).toBe('.list-popup')
    expect(popupSelector({ ...closed, jobsOpen: true })).toBe('.jobs-menu')
  })
})

describe('wrapStop', () => {
  const stops = [10, 20, 30]
  const at = (n: number) => (x: number): number => x - n
  it('leaves moves within the popup to the browser', () => {
    expect(wrapStop(stops, false, at(10))).toBeNull()
    expect(wrapStop(stops, true, at(30))).toBeNull()
  })
  it('goes round at the ends', () => {
    expect(wrapStop(stops, false, at(30))).toBe(10)
    expect(wrapStop(stops, true, at(10))).toBe(30)
  })
  it('works from an element that is no stop itself', () => {
    expect(wrapStop(stops, false, at(15))).toBeNull()
    expect(wrapStop(stops, false, at(35))).toBe(10)
    expect(wrapStop(stops, true, at(5))).toBe(30)
  })
  it('enters at an end when the focus is outside', () => {
    expect(wrapStop(stops, false, null)).toBe(10)
    expect(wrapStop(stops, true, null)).toBe(30)
  })
  it('stays on the only stop, and has nowhere to go without one', () => {
    expect(wrapStop([10], false, at(10))).toBe(10)
    expect(wrapStop([], false, null)).toBeNull()
  })
})
