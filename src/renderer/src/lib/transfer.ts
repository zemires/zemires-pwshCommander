// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

/** What copy, move, view and size need to know about a panel's side. */
export interface TransferSide {
  provider: string
  /** A content-store drive (Listing.content): its items go through Copy-PcItem/Move-PcItem like files. */
  content?: boolean
}

/** FileSystem and content-store panels transfer with Copy-PcItem/Move-PcItem. */
export function transferable(p: TransferSide): boolean {
  return p.provider === 'FileSystem' || p.content === true
}

/** The command family for a copy/move between two panels. */
export function storeOps(src: TransferSide, dest: TransferSide): 'fs' | 'archive' | 'store' | 'other' {
  if (src.provider === 'Archive' || dest.provider === 'Archive') return 'archive'
  if (src.provider === 'FileSystem' && dest.provider === 'FileSystem') return 'fs'
  if (transferable(src) && transferable(dest)) return 'store'
  return 'other'
}
