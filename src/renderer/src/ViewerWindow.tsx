// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useMemo, useState } from 'react'
import type { ViewerContent } from '@shared/ipc'
import { Viewer } from './Viewer'
import type { OpenDoc } from './DocView'
import { GalleryViewer } from './GalleryViewer'
import { ThumbLoader } from './lib/thumbs'
import { applyAppTheme } from './lib/appTheme'
import { ansiVars, psSyntaxCss } from './lib/ansi'
import { baseName } from './lib/drop'
import { THEME } from './lib/theme'
import type { ViewerRequest } from '@shared/viewer'

/** A viewer window's reads of its own file (the app refuses other paths): the hex view's bytes (#164). */
const windowRequest: ViewerRequest = (op, args) => window.pc.viewerRequest(op, args)

/** Another Markdown file a document links to: the app reads it and opens its window. */
const openDoc: OpenDoc = (path, anchor) => window.pc.viewerOpenLink(path, anchor)

/**
 * An F3 viewer moved into a window of its own (index.html#viewer, opened by main): the path as its header,
 * the viewer's bar (size, language, find box) and the content filling the rest of the window. It shows what
 * main hands it and talks to nothing else: no store, no session.
 */
export function ViewerWindow(): React.JSX.Element {
  const [content, setContent] = useState<ViewerContent | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    window.pc.viewerContent().then(setContent, (err: Error) => setError(err.message))
  }, [])
  useEffect(() => {
    if (!content) return
    document.title = baseName(content.title) || content.title
    // The same theme and syntax colours as the app window (App.tsx).
    const root = document.documentElement
    applyAppTheme(root, content.theme ?? 'system')
    root.dataset.syntax = content.syntax
    for (const [k, v] of Object.entries(ansiVars(THEME))) root.style.setProperty(k, v)
    const style = document.createElement('style')
    style.id = 'ps-syntax'
    style.textContent = content.psColors ? psSyntaxCss(content.psColors) : ''
    document.head.append(style)
    return () => style.remove()
  }, [content])

  // The refresh button (F5): main reads the file again; the old content stays until the new one is there.
  const [reloadError, setReloadError] = useState<string | null>(null)
  const reload = (): void => {
    window.pc.viewerReload().then(
      (c) => {
        setReloadError(null)
        setContent(c)
      },
      (err: Error) => setReloadError(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')),
    )
  }
  const close = (): void => window.close()
  // A detached explanation (#174 §6): Ctrl+Enter or the button hands it to the app window's agent chat.
  const [askError, setAskError] = useState<string | null>(null)
  const askMore = (): void => {
    window.pc.viewerAskMore().then(
      () => setAskError(null),
      (err: Error) => setAskError(err.message),
    )
  }
  useEffect(() => {
    if (!content?.askMore) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Enter' && e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault()
        askMore()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [content])
  // A folder's gallery (#163): its thumbnails and files through the window's own requests (the app allows only those).
  const thumbs = useMemo(() => new ThumbLoader((items, size) => window.pc.viewerRequest('thumbs', { items, size })), [])
  return (
    <div className="viewer-window">
      {content ? (
        <>
          <div className="viewer-window-head">
            <h1 className="viewer-window-title" title={content.title}>
              {content.title}
            </h1>
            {content.askMore && (
              <button type="button" className="viewer-view" title={askError ?? 'Continue in the agent chat of the app window (Ctrl+Enter)'} onClick={askMore}>
                Ask more in agent chat
              </button>
            )}
          </div>
          {content.gallery ? (
            <GalleryViewer
              gallery={content.gallery}
              content={content.content}
              loader={thumbs}
              request={windowRequest}
              close={close}
              openDoc={openDoc}
            />
          ) : (
          <Viewer
            d={{
              kind: 'viewer',
              title: content.title,
              head: content.head,
              error: reloadError,
              media: content.media ?? undefined,
              find: content.find,
              provider: content.provider,
              content: content.content,
              mode: content.mode,
              anchor: content.anchor,
              line: content.line,
            }}
            close={close}
            reload={content.provider ? reload : undefined}
            request={windowRequest}
            openDoc={openDoc}
          />
          )}
        </>
      ) : (
        <p className="dialog-message">{error ?? 'Loading…'}</p>
      )}
    </div>
  )
}
