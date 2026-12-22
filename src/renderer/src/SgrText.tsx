// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// A PowerShell format view cell with its $PSStyle escape sequences (#197): runs of text in their styles, the
// colours resolved like file colours (terminal palette, design tags, hex). Selected rows keep the selection colour.
import { sgrRuns } from './lib/ansi'
import { fileStyleProps } from './lib/decorations'

export function SgrText({ text }: { text: string }): React.JSX.Element {
  return (
    <>
      {sgrRuns(text).map((r, i) => {
        if (!r.st) return r.text
        const fs = fileStyleProps(r.st)
        return (
          <span key={i} className={`sgr-run ${fs.className}`} style={fs.style as React.CSSProperties | undefined}>
            {r.text}
          </span>
        )
      })}
    </>
  )
}
