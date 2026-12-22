// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { ITheme } from '@xterm/xterm'

// zemires palette for ANSI: warm near-black canvas, cyan stays the brightest accent. The terminal's theme, and
// through ansiVars (lib/ansi.ts) the --ansi-N colours of highlighted code in the viewer and the agent pane.
export const THEME: ITheme = {
  background: '#141210',
  foreground: '#c9c7c4',
  cursor: '#00b6f1',
  cursorAccent: '#141210',
  selectionBackground: 'rgba(0, 182, 241, 0.30)',
  black: '#28211f',
  red: '#f07468',
  green: '#5cbf8a',
  yellow: '#e0a548',
  blue: '#7aa2ff',
  magenta: '#b597ff',
  cyan: '#00b6f1',
  white: '#c9c7c4',
  brightBlack: '#89817b',
  brightRed: '#ff7a7a',
  brightGreen: '#6cc77e',
  brightYellow: '#ffd93d',
  brightBlue: '#9bb8ff',
  brightMagenta: '#ff4e9b',
  brightCyan: '#33c6f4',
  brightWhite: '#f1f2f2',
}
