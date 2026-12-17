import { useEffect, useRef, useState } from 'react'
import type { AppInfo } from '@shared/ipc'
import { updateText } from '@shared/update'
import { ZemiresWordmark } from './design-system/ZemiresWordmark'
import { store } from './store'
import { useStore } from './useStore'

const LOGO = new URL('./design-system/assets/zemires_icon.svg', import.meta.url).href
const SITE = 'https://www.zemires.io'

/** Parts both builds ship: the page's packages and the font. */
const PAGE_NOTICES: [string, string][] = [
  ['React', 'MIT'],
  ['xterm.js', 'MIT'],
  ['highlight.js', 'BSD-3-Clause'],
  ['react-markdown, remark-gfm, unified, micromark and their packages', 'MIT'],
  ['@ungap/structured-clone', 'ISC'],
  ['Stack Sans Text font, © 2025 The Stack Sans Project Authors', 'SIL Open Font License 1.1'],
]

/**
 * Open-source parts shipped with the app, and their licenses. The full texts are in THIRD_PARTY_NOTICES.txt
 * (pnpm notices) and Chromium's LICENSES.chromium.html, both opened from the dialog.
 */
const NOTICES: [string, string][] = [
  ['Electron', 'MIT'],
  ['Chromium, in Electron', 'BSD-3-Clause and others; FFmpeg (ffmpeg.dll): LGPL-2.1; parts MPL-2.0'],
  ...PAGE_NOTICES.slice(0, 2),
  ['node-pty', 'MIT'],
  ['winpty, © Ryan Prichard', 'MIT'],
  ...PAGE_NOTICES.slice(2, 5),
  ['electron-updater and its packages', 'MIT, ISC, BlueOak-1.0.0, Python-2.0'],
  ...PAGE_NOTICES.slice(5),
]

/** The Tauri build's (pnpm notices:tauri). WebView2 is part of Windows, so it has no notices of ours. */
const TAURI_NOTICES: [string, string][] = [
  ['Tauri', 'MIT or Apache-2.0'],
  ['Rust crates: tokio, serde, reqwest, windows-rs, webview2-com and others', 'MIT, Apache-2.0 and others'],
  ['Microsoft Edge WebView2, part of Windows', "Microsoft's license"],
  ...PAGE_NOTICES.slice(0, 2),
  ["ConPTY (conpty.dll, OpenConsole.exe), from Microsoft's Windows Terminal", 'MIT'],
  ...PAGE_NOTICES.slice(2, 5),
  ['@tauri-apps/api', 'MIT or Apache-2.0'],
  ...PAGE_NOTICES.slice(5),
]

function openNotices(which: 'app' | 'chromium'): void {
  window.pc.openNotices(which).catch((e: unknown) => store.flash(`Cannot open the notices: ${String(e)}`))
}

export function About({ close }: { close: () => void }): React.JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null)
  const psVersion = useStore((s) => s.psVersion)
  const update = useStore((s) => s.update)
  const ok = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    ok.current?.focus()
    void window.pc.about().then(setInfo)
  }, [])

  return (
    <div
      className="about"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        }
      }}
    >
      <div className="about-head">
        <img className="about-logo" src={LOGO} alt="zemires" width={56} height={56} />
        <div>
          <p className="about-name">pwshCommander</p>
          <p className="about-version">Version {info?.version ?? '…'}</p>
        </div>
      </div>

      <dl className="about-facts">
        <dt>Author</dt>
        <dd>Laurent Christen</dd>
        <dt>Website</dt>
        <dd>
          <a
            href={SITE}
            onClick={(e) => {
              e.preventDefault()
              void window.pc.openUrl(SITE)
            }}
          >
            www.zemires.io
          </a>
        </dd>
        <dt>Runtime</dt>
        <dd>
          PowerShell {psVersion || '…'}
          {info &&
            (info.tauri
              ? ` · Tauri ${info.tauri} · WebView2${info.chrome ? ` ${info.chrome}` : ''}`
              : ` · Electron ${info.electron} · Chromium ${info.chrome} · Node ${info.node}`)}
        </dd>
        <dt>Updates</dt>
        <dd className="about-update">
          {updateText(update)}
          {update.status === 'ready' ? (
            <button className="btn" onClick={() => store.dispatch('installUpdate')}>
              Restart
            </button>
          ) : update.status === 'available' ? (
            <button className="btn" onClick={() => store.openDialog({ kind: 'update', title: 'pwshCommander update' })}>
              Install…
            </button>
          ) : (
            update.status !== 'disabled' && (
              <button
                className="btn"
                disabled={update.status === 'checking' || update.status === 'downloading'}
                onClick={() => void window.pc.checkUpdate()}
              >
                Check now
              </button>
            )
          )}
        </dd>
      </dl>

      <a
        className="about-wordmark"
        href={SITE}
        title="www.zemires.io"
        onClick={(e) => {
          e.preventDefault()
          void window.pc.openUrl(SITE)
        }}
      >
        <ZemiresWordmark height={22} />
      </a>
      <p className="about-copyright">© 2026 zemires GmbH. Free for personal use under the PolyForm Noncommercial License 1.0.0; use at work needs a business licence.</p>
      <details className="about-notices">
        <summary>Third-party notices</summary>
        <ul>
          {(info?.tauri ? TAURI_NOTICES : NOTICES).map(([name, license]) => (
            <li key={name}>
              {name} <span>{license}</span>
            </li>
          ))}
        </ul>
        <p className="about-notice-links">
          <button className="btn" onClick={() => openNotices('app')}>
            Full license texts…
          </button>
          {!info?.tauri && (
            <button className="btn" onClick={() => openNotices('chromium')}>
              Chromium licenses…
            </button>
          )}
        </p>
        <p>
          PowerShell and Windows are trademarks of Microsoft Corporation. Total Commander is a trademark of Christian
          Ghisler; pwshCommander follows its keyboard layout and is not affiliated with it.
        </p>
      </details>

      <div className="dialog-actions">
        <button ref={ok} className="btn btn-primary" onClick={close}>
          Close
        </button>
      </div>
    </div>
  )
}
