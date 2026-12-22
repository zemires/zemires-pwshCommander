// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { dropText, quotePath } from './terminalDrop'

describe('terminal drop', () => {
  it('leaves plain paths as they are', () => {
    expect(quotePath('C:\\dir\\file.txt')).toBe('C:\\dir\\file.txt')
    expect(quotePath('\\\\server\\share\\a-b_c.zip')).toBe('\\\\server\\share\\a-b_c.zip')
  })

  it('quotes paths with spaces, quotes, $, backticks and brackets', () => {
    expect(quotePath('C:\\My Files\\a.txt')).toBe("'C:\\My Files\\a.txt'")
    expect(quotePath("C:\\it's.txt")).toBe("'C:\\it''s.txt'")
    expect(quotePath('C:\\it’s.txt')).toBe("'C:\\it’’s.txt'")
    expect(quotePath('C:\\$x.txt')).toBe("'C:\\$x.txt'")
    expect(quotePath('C:\\a`b')).toBe("'C:\\a`b'")
    expect(quotePath('C:\\[1].txt')).toBe("'C:\\[1].txt'")
    expect(quotePath('C:\\a(1);b&c')).toBe("'C:\\a(1);b&c'")
    expect(quotePath('-dash')).toBe("'-dash'")
  })

  it('joins several paths as an array literal', () => {
    expect(dropText(['C:\\a', 'C:\\b c'], ' ')).toBe("C:\\a, 'C:\\b c'")
  })

  it('puts a space first unless the line ends in one or is empty', () => {
    expect(dropText(['C:\\a'], 'm')).toBe(' C:\\a')
    expect(dropText(['C:\\a'], ' ')).toBe('C:\\a')
    expect(dropText(['C:\\a'], '')).toBe('C:\\a')
    expect(dropText([], 'x')).toBe('')
  })
})
