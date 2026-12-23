// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Links and images of a Markdown file in the F3 viewer (MarkdownDoc gives the context): `#anchor` links jump in the
// document, links to other Markdown files open those in a viewer window, images of the disk (or the archive or
// content store the file is in) show. Web images are never loaded.
import { createContext, useContext, useEffect, useState } from 'react'
import { mediaUrl, viewerMedia } from '@shared/media'
import { mediaArgs, type ViewerRequest } from '@shared/viewer'
import { docImagePath, docTarget } from './lib/docLinks'

export interface DocContextValue {
  /** The document's path; '' for text with no file behind it (only its anchors work). */
  path: string
  provider: string
  content: boolean
  /** Changes with each read of the file, so its images are read again too. */
  version: string
  /** The bridge's `media` op, for images in an archive or a content store and those Windows decodes. */
  request?: ViewerRequest
  jump: (anchor: string) => void
  /** Opens another Markdown file in a viewer window; none where that is not possible. */
  open?: (path: string, anchor: string) => void
}

export const DocContext = createContext<DocContextValue | null>(null)

/** A link that is not to the web. `id`: a footnote's reference, which its back link jumps to. */
export function DocLink({ href, id, children }: { href?: string; id?: string; children?: React.ReactNode }): React.JSX.Element {
  const doc = useContext(DocContext)
  const target = doc && docTarget(doc.path, href)
  if (!doc || !target || (target.kind === 'file' && !doc.open)) {
    return (
      <span id={id} className="agent-link-text">
        {children}
      </span>
    )
  }
  return (
    <a
      id={id}
      className="agent-link"
      title={target.kind === 'file' ? target.path : `#${target.anchor}`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.preventDefault()
        if (target.kind === 'file') doc.open?.(target.path, target.anchor)
        else doc.jump(target.anchor)
      }}
    >
      {children}
    </a>
  )
}

/** The URL an image file loads from: at once for a plain file, else once the bridge extracted or decoded it. */
function useImageUrl(doc: DocContextValue | null, path: string | null): string | null {
  const media = doc && path ? viewerMedia(path, doc.provider, doc.content) : null
  const type = media?.type.kind === 'image' ? media.type : null
  const direct = media?.direct === true
  const key = `${doc?.version} ${path}`
  const [got, setGot] = useState<{ key: string; url: string } | null>(null)
  const request = doc?.request
  const version = doc?.version
  useEffect(() => {
    if (!type || direct || !path || !request) return
    let live = true
    request('media', mediaArgs(path, type)).then(
      (r) => live && setGot({ key, url: mediaUrl(r.path, version) }),
      () => undefined, // the label stays
    )
    return () => {
      live = false
    }
  }, [type, direct, path, request, version, key])
  if (!type || !path) return null
  if (direct) return mediaUrl(path, version)
  return got?.key === key ? got.url : null
}

/** An image that is not on the web; its label while it loads through the bridge and when it cannot be shown. */
export function DocImage({ src, alt, label }: { src?: string; alt?: string; label: string }): React.JSX.Element {
  const doc = useContext(DocContext)
  const path = doc && docImagePath(doc.path, src)
  const url = useImageUrl(doc, path)
  const [failed, setFailed] = useState<string | null>(null)
  if (!url || failed === url) {
    return (
      <span className="agent-img" title={path ?? undefined}>
        {label}
      </span>
    )
  }
  return <img className="viewer-md-img" src={url} alt={alt ?? ''} title={alt || undefined} loading="lazy" onError={() => setFailed(url)} />
}
