// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// macOS spike: a program that reads the keyboard, as vim or ssh would. Writes what reached it (hex) to the given file.
import { writeFileSync } from 'node:fs'

const got = []
process.stdin.setRawMode?.(true)
process.stdin.on('data', (d) => got.push(d))
setTimeout(() => {
  writeFileSync(process.argv[2], Buffer.concat(got).toString('hex'))
  process.stdin.setRawMode?.(false)
  process.exit(0)
}, 300)
