// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { addHeader, HEADER_LINES, hasHeader, missingHeaders, sourceFiles } from '../scripts/headers'

const [spdx, copyright] = HEADER_LINES

describe('licence headers', () => {
  it('are in every source file (`pnpm headers` adds them)', () => {
    expect(sourceFiles().length).toBeGreaterThan(300)
    expect(missingHeaders()).toEqual([])
  })

  it('leave the sample plugins and the agent skill alone: authors copy them (MIT-0)', () => {
    expect(sourceFiles().filter((f) => /^(docs|skills)\//.test(f))).toEqual([])
  })

  it('keep the line ends and a BOM, and are added once', () => {
    const text = addHeader('a.ps1', '\uFEFF# Help\r\nparam()\r\n')
    expect(text).toBe(`\uFEFF# ${spdx}\r\n# ${copyright}\r\n\r\n# Help\r\nparam()\r\n`)
    expect(addHeader('a.ps1', text)).toBe(text)
  })

  it('go after an XML declaration, a doctype and a #! line, and before a Rust #![attribute]', () => {
    expect(addHeader('a.ps1xml', '<?xml version="1.0"?>\n<A/>\n')).toBe(`<?xml version="1.0"?>\n<!--\n  ${spdx}\n  ${copyright}\n-->\n<A/>\n`)
    expect(addHeader('a.html', '<!doctype html>\n<html>\n')).toMatch(/^<!doctype html>\n<!--\n/)
    expect(addHeader('a.mjs', '#!/usr/bin/env node\nx\n')).toMatch(/^#!\/usr\/bin\/env node\n\/\/ SPDX/)
    expect(addHeader('a.rs', '#![allow(x)]\n')).toMatch(/^\/\/ SPDX/)
  })

  it('are missed when incomplete', () => {
    expect(hasHeader('a.ts', `// ${spdx}\nx\n`)).toBe(false)
  })
})
