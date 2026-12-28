// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

let context: CanvasRenderingContext2D | null | undefined

/**
 * The widest text in px in an element's font. tabular: the texts show with tabular digits
 * (font-variant-numeric), which a canvas cannot draw: every digit counts as a 0.
 */
export function textWidth(texts: readonly string[], style: Pick<CSSStyleDeclaration, 'fontStyle' | 'fontWeight' | 'fontSize' | 'fontFamily'>, tabular: boolean): number {
  context ??= document.createElement('canvas').getContext('2d')
  if (!context) return 0
  context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
  let widest = 0
  for (const t of texts) widest = Math.max(widest, context.measureText(tabular ? t.replace(/\d/g, '0') : t).width)
  return Math.ceil(widest)
}
