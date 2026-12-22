// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The Mermaid renderer (#189), imported lazily by Mermaid.tsx so mermaid (and each diagram type, which mermaid
// loads on first use) is its own chunk. Diagrams render to SVG text with `securityLevel: 'strict'`: no scripts, no
// click callbacks, no HTML or image labels, nothing fetched. Colours are CSS variables (`--mermaid-<name>`) that
// app.css sets from the design tokens on `.mermaid-diagram`, so a diagram follows the app's theme.
import mermaid from 'mermaid'

let initialized = false

function init(): void {
  if (initialized) return
  initialized = true
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    imageLabels: false,
    theme: 'base',
    logLevel: 'fatal',
  })
}

export interface Diagram {
  svg: string
  width: number
  height: number
}

let next = 0

/**
 * Renders one diagram. `font` is the CSS font family its labels are measured and drawn in (the app's UI font), so
 * boxes fit their text; `dark` picks the dark derivations of colours Mermaid writes as literals.
 */
export async function renderDiagram(text: string, font: string, dark: boolean): Promise<Diagram> {
  init()
  const id = `pc-mermaid-${++next}`
  const r = await mermaid.render(id, text, { config: { darkMode: dark, fontFamily: font, fontSize: 14 } })
  return { svg: r.svg, width: r.width, height: r.height }
}
