// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { AppTheme } from '@shared/config'

/**
 * Shows the app theme (config.appTheme) on the root element: design-system/tokens.css takes `data-theme` over the
 * Windows app mode, which applies (and is followed live) without it.
 */
export function applyAppTheme(root: { dataset: DOMStringMap }, theme: AppTheme): void {
  if (theme === 'system') delete root.dataset.theme
  else root.dataset.theme = theme
}
