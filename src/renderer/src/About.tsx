import { useEffect, useRef, useState } from 'react'
import type { AppInfo } from '@shared/ipc'
import { updateText } from '@shared/update'
import { ZemiresWordmark } from './design-system/ZemiresWordmark'
import { store } from './store'
import { useStore } from './useStore'

const LOGO = new URL('./design-system/assets/zemires_icon.svg', import.meta.url).href
const SITE = 'https://www.zemires.io'

/** Open-source parts shipped with the app, and their licenses. */
const NOTICES: [string, string][] = [
  ['Electron', 'MIT'],
  ['React', 'MIT'],
  ['xterm.js', 'MIT'],
  ['node-pty', 'MIT'],
  ['highlight.js', 'BSD-3-Clause'],
  ['react-markdown, remark-gfm, unified, micromark and their packages', 'MIT'],
  ['@ungap/structured-clone', 'ISC'],
  ['electron-updater', 'MIT'],
  ['Stack Sans Text font', 'SIL Open Font License 1.1'],
]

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
          {info && ` · Electron ${info.electron} · Chromium ${info.chrome} · Node ${info.node}`}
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
          {NOTICES.map(([name, license]) => (
            <li key={name}>
              {name} <span>{license}</span>
            </li>
          ))}
        </ul>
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
